// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/extends-native-error, effecttsgo/global-timers -- a long-lived HTTP proxy that streams responses and owns a child process tree outlives any single Effect scope.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import type { LocalModel } from "./ggufScan.ts";

export interface ServerTarget {
  readonly path: string;
  readonly contextWindow: number;
}

export interface RunningServer extends ServerTarget {
  /** A server Biscuit found on the port but did not start: used as is, never restarted or stopped. */
  readonly external: boolean;
}

export type ServerPlan = "reuse" | "start" | "restart" | "busy";

export function planServer(
  running: RunningServer | null,
  wanted: ServerTarget,
  inFlight: number,
): ServerPlan {
  if (running === null) return "start";
  if (running.external) return "reuse";
  if (running.path === wanted.path && running.contextWindow === wanted.contextWindow) {
    return "reuse";
  }
  return inFlight > 0 ? "busy" : "restart";
}

export interface LocalModelProxyOptions {
  readonly binaryPath: string;
  /** Arguments placed before llama-server's own; tests run a script through node. */
  readonly prefixArgs?: ReadonlyArray<string>;
  readonly port: number;
  /** 0 keeps the server running until the proxy closes. */
  readonly idleMinutes: number;
  readonly logFile: string;
  readonly platform: NodeJS.Platform;
  readonly listModels: () => Promise<ReadonlyArray<LocalModel>>;
}

export interface LocalModelProxy {
  readonly url: string;
  readonly inFlight: () => number;
  readonly close: () => Promise<void>;
}

const LOAD_TIMEOUT_MS = 180_000;
const HEALTH_INTERVAL_MS = 500;
const IDLE_CHECK_MS = 30_000;

class ProxyError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function anthropicError(
  response: NodeHttp.ServerResponse,
  status: number,
  message: string,
  retry = false,
) {
  // Claude Code retries 409 and 5xx; a retry would reload the model or hit the same refusal.
  response.writeHead(status, {
    "content-type": "application/json",
    ...(retry ? {} : { "x-should-retry": "false" }),
  });
  response.end(
    JSON.stringify({
      type: "error",
      error: { type: status === 404 ? "not_found_error" : "api_error", message },
    }),
  );
}

function readBody(request: NodeHttp.IncomingMessage) {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function requestedModel(body: Buffer): string | null {
  if (body.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(body.toString("utf8"));
    const model =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "model") : undefined;
    return typeof model === "string" ? model : null;
  } catch {
    return null;
  }
}

async function isHealthy(port: number) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function logTail(logFile: string) {
  const text = await NodeFSP.readFile(logFile, "utf8").catch(() => "");
  return text.split(/\r?\n/).filter(Boolean).slice(-15).join("\n");
}

function killTree(pid: number, platform: NodeJS.Platform) {
  if (platform === "win32") {
    NodeChildProcess.spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already gone.
  }
}

// A PID file lets the next start stop a server orphaned by a crash. The image name check keeps a
// reused PID belonging to some other program from being killed.
function killOrphan(pidFile: string, binaryPath: string, platform: NodeJS.Platform) {
  const pid = Number.parseInt(
    NodeFS.existsSync(pidFile) ? NodeFS.readFileSync(pidFile, "utf8") : "",
    10,
  );
  NodeFS.rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 0 || platform !== "win32") return;
  const listing = NodeChildProcess.spawnSync(
    "tasklist",
    ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
    { encoding: "utf8", windowsHide: true },
  ).stdout;
  if (listing?.toLowerCase().includes(NodePath.basename(binaryPath).toLowerCase()))
    killTree(pid, platform);
}

// Proxies alive in this process, by PID file. A replacement instance starts before the old one
// drains, with the same options (a catalog-only edit). Both get one proxy, so the old one's close
// and idle timer cannot stop the server under the new one's reply.
const liveProxies = new Map<string, { owners: number; readonly proxy: Promise<LocalModelProxy> }>();
// The PID file of the proxy whose server runs on each port.
const portOwners = new Map<number, string>();

export function startLocalModelProxy(options: LocalModelProxyOptions): Promise<LocalModelProxy> {
  const pidFile = `${options.logFile}.pid`;
  const live = liveProxies.get(pidFile);
  if (live !== undefined) {
    live.owners++;
    return live.proxy;
  }
  const proxy = startProxy(options, pidFile);
  liveProxies.set(pidFile, { owners: 1, proxy });
  void proxy.catch(() => liveProxies.delete(pidFile));
  return proxy;
}

async function startProxy(
  options: LocalModelProxyOptions,
  pidFile: string,
): Promise<LocalModelProxy> {
  await NodeFSP.mkdir(NodePath.dirname(options.logFile), { recursive: true });
  killOrphan(pidFile, options.binaryPath, options.platform);

  let running: RunningServer | null = null;
  let child: NodeChildProcess.ChildProcess | null = null;
  let inFlight = 0;
  // Only requests for a listed model can hold the loaded size; background calls go along with it.
  let modelInFlight = 0;
  let closed = false;
  let lastActivity = Date.now();
  let queue: Promise<unknown> = Promise.resolve();
  // Starts and restarts run one at a time; a request waits for the one before it to finish.
  const serialized = <A>(task: () => Promise<A>) => {
    const next = queue.then(task, task);
    queue = next.catch(() => undefined);
    return next;
  };

  const stopServer = () => {
    if (child?.pid !== undefined) {
      killTree(child.pid, options.platform);
      portOwners.delete(options.port);
    }
    const owned = child !== null;
    child = null;
    running = null;
    if (owned) NodeFS.rmSync(pidFile, { force: true });
  };

  const startServer = async (target: ServerTarget) => {
    const log = NodeFS.openSync(options.logFile, "w");
    const spawned = NodeChildProcess.spawn(
      options.binaryPath,
      [
        ...(options.prefixArgs ?? []),
        "-m",
        target.path,
        "-c",
        String(target.contextWindow),
        "-np",
        "1",
        "-fa",
        "on",
        "-ctk",
        "q8_0",
        "-ctv",
        "q8_0",
        "--fit",
        "on",
        "--jinja",
        "--host",
        "127.0.0.1",
        "--port",
        String(options.port),
      ],
      { stdio: ["ignore", log, log], windowsHide: true },
    );
    NodeFS.closeSync(log);
    child = spawned;
    if (spawned.pid !== undefined) {
      NodeFS.writeFileSync(pidFile, String(spawned.pid));
      portOwners.set(options.port, pidFile);
    }
    let exited = false;
    spawned.once("exit", () => {
      exited = true;
      if (child === spawned) {
        child = null;
        running = null;
        portOwners.delete(options.port);
      }
    });
    spawned.once("error", () => {
      exited = true;
    });
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (!exited && Date.now() < deadline) {
      if (await isHealthy(options.port)) {
        running = { ...target, external: false };
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS));
    }
    if (!exited) stopServer();
    throw new ProxyError(
      502,
      `llama-server did not start (${exited ? "it exited" : "timed out"}). Log tail:\n${await logTail(options.logFile)}`,
    );
  };

  const ensure = (target: ServerTarget) =>
    serialized(async () => {
      const healthy = running === null && (await isHealthy(options.port));
      // Another instance's server would answer with its own model at its own context size. No
      // await from this check to the spawn, so two instances cannot both take the port.
      if ((portOwners.get(options.port) ?? pidFile) !== pidFile) {
        throw new ProxyError(
          409,
          `Port ${options.port} is used by another local model instance. Give each instance its own "Local server port".`,
        );
      }
      if (healthy) running = { ...target, external: true };
      // The caller's own request is already counted in `inFlight`.
      if (closed) throw new ProxyError(503, "The local model server is shutting down.");
      const plan = planServer(running, target, modelInFlight - 1);
      if (plan === "busy") {
        throw new ProxyError(
          409,
          `The local model is busy at ${running?.contextWindow} tokens. Wait for the running reply, or stop it, before switching to ${target.contextWindow}.`,
        );
      }
      if (plan === "restart") stopServer();
      if (plan !== "reuse") await startServer(target);
    });

  const forward = (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    body: Buffer,
  ) =>
    new Promise<void>((resolve) => {
      // A client that left while the model loaded already fired "close"; nothing below would end.
      if (response.destroyed) return resolve();
      const headers = { ...request.headers, host: `127.0.0.1:${options.port}` };
      delete headers["content-length"];
      const upstream = NodeHttp.request(
        {
          host: "127.0.0.1",
          port: options.port,
          method: request.method,
          path: request.url,
          headers: { ...headers, "content-length": String(body.length) },
        },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
          upstreamResponse.on("end", resolve);
          // A server that dies mid-stream must end the client's stream too, or it waits for its timeout.
          const abort = () => {
            response.destroy();
            resolve();
          };
          upstreamResponse.on("error", abort);
          upstreamResponse.on("aborted", abort);
        },
      );
      upstream.on("error", (error) => {
        if (running?.external) running = null;
        if (!response.headersSent) anthropicError(response, 502, error.message, true);
        else response.destroy();
        resolve();
      });
      response.on("close", () => {
        upstream.destroy();
        resolve();
      });
      upstream.end(body);
    });

  const handle = async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    lastActivity = Date.now();
    const body = await readBody(request);
    if (request.method === "GET" && request.url?.startsWith("/v1/models")) {
      const models = await options.listModels();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          data: models.map((model) => ({
            id: model.slug,
            type: "model",
            display_name: model.name,
          })),
          has_more: false,
        }),
      );
      return;
    }
    const slug = requestedModel(body);
    const model =
      slug === null ? undefined : (await options.listModels()).find((entry) => entry.slug === slug);
    inFlight++;
    if (model) modelInFlight++;
    try {
      if (model) await ensure(model);
      // Background calls name other models; they go to whatever is loaded.
      else if (running === null) {
        throw new ProxyError(
          404,
          slug === null
            ? "No local model is loaded yet."
            : `Unknown local model "${slug}". Refresh the provider to rescan model folders.`,
        );
      }
      await forward(request, response, body);
    } finally {
      inFlight--;
      if (model) modelInFlight--;
      lastActivity = Date.now();
    }
  };

  const server = NodeHttp.createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (response.headersSent) return response.destroy();
      anthropicError(
        response,
        error instanceof ProxyError ? error.status : 500,
        error instanceof Error ? error.message : String(error),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const proxyPort = typeof address === "object" && address !== null ? address.port : 0;

  const idleTimer =
    options.idleMinutes > 0
      ? setInterval(() => {
          if (
            child !== null &&
            inFlight === 0 &&
            Date.now() - lastActivity > options.idleMinutes * 60_000
          ) {
            void serialized(async () => stopServer());
          }
        }, IDLE_CHECK_MS)
      : null;
  idleTimer?.unref();

  return {
    url: `http://127.0.0.1:${proxyPort}`,
    inFlight: () => inFlight,
    close: async () => {
      const live = liveProxies.get(pidFile);
      if (live !== undefined && --live.owners > 0) return;
      liveProxies.delete(pidFile);
      closed = true;
      if (idleTimer) clearInterval(idleTimer);
      // Stop first: killing the server ends a start in progress, which close would otherwise
      // wait out for up to the load timeout.
      stopServer();
      await queue;
      stopServer();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
