// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-random, t3code/no-global-process-runtime -- runs a real fake server on this host; writes a fake llama-server script and talks to the proxy over HTTP.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "@effect/vitest";

import type { LocalModel } from "./ggufScan.ts";
import { planServer, startLocalModelProxy } from "./LocalModelServer.ts";

// Answers /health, then echoes its -m and -c; a POST with "slow" in the body waits for /release.
// A POST with "stream" answers in two chunks. A "lazy" model takes a second to load, then logs
// "loaded".
const FAKE_SERVER = `
import * as http from "node:http";
const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
if (arg("-m").includes("crash")) { console.error("fatal: model failed to load"); process.exit(3); }
let release;
const released = new Promise((resolve) => { release = resolve; });
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", async () => {
    if (req.url === "/health") return res.end('{"status":"ok"}');
    if (req.url === "/release") { release(); return res.end("{}"); }
    if (body.includes("slow")) await released;
    res.setHeader("content-type", "application/json");
    if (body.includes("stream")) { res.write("{"); return setTimeout(() => res.end("}"), 50); }
    res.end(JSON.stringify({ model: arg("-m"), ctx: Number(arg("-c")) }));
  });
});
setTimeout(
  () => server.listen(Number(arg("--port")), "127.0.0.1", () => console.log("loaded")),
  arg("-m").includes("lazy") ? 1000 : 0,
);
`;

const model = (slug: string, path: string, contextWindow: number): LocalModel => ({
  slug,
  name: slug,
  path,
  contextWindow,
});

describe("planServer", () => {
  const a = { path: "a.gguf", contextWindow: 262144 };
  it("decides from what runs, what is wanted and what is in flight", () => {
    expect(planServer(null, a, 0)).toBe("start");
    expect(planServer({ ...a, external: false }, a, 3)).toBe("reuse");
    expect(planServer({ ...a, external: false }, { ...a, contextWindow: 1048576 }, 0)).toBe(
      "restart",
    );
    expect(planServer({ ...a, external: false }, { ...a, contextWindow: 1048576 }, 1)).toBe("busy");
    expect(planServer({ ...a, external: true }, { ...a, contextWindow: 1048576 }, 0)).toBe("reuse");
  });
});

describe("startLocalModelProxy", () => {
  let root = "";
  let proxy: Awaited<ReturnType<typeof startLocalModelProxy>>;
  const models = [
    model("m-256k", "m.gguf", 262144),
    model("m-1m", "m.gguf", 1048576),
    model("bad-256k", "crash.gguf", 262144),
    model("lazy-256k", "lazy.gguf", 262144),
  ];
  const port = 18000 + Math.floor(Math.random() * 2000);
  const start = (name: string, serverPort: number) =>
    startLocalModelProxy({
      binaryPath: process.execPath,
      prefixArgs: [NodePath.join(root, "fake-server.mjs")],
      port: serverPort,
      idleMinutes: 15,
      logFile: NodePath.join(root, `${name}.log`),
      platform: NodeOS.platform(),
      listModels: async () => models,
    });
  const post = (body: object, to = proxy, signal: AbortSignal | null = null) =>
    fetch(`${to.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  const serverHealthy = (serverPort: number) =>
    fetch(`http://127.0.0.1:${serverPort}/health`).then(
      (response) => response.ok,
      () => false,
    );

  beforeAll(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "local-proxy-"));
    await NodeFSP.writeFile(NodePath.join(root, "fake-server.mjs"), FAKE_SERVER);
    proxy = await start("server", port);
  });
  afterAll(async () => {
    await proxy.close();
    await NodeFSP.rm(root, { recursive: true, force: true });
  });

  it("starts the server for the requested model and window, and lists local models", async () => {
    expect(await (await post({ model: "m-256k" })).json()).toEqual({
      model: "m.gguf",
      ctx: 262144,
    });
    const listed = (await (await fetch(`${proxy.url}/v1/models`)).json()) as {
      data: Array<{ id: string }>;
    };
    expect(listed.data.map((entry) => entry.id)).toEqual(models.map((entry) => entry.slug));
  });

  it("refuses to switch windows while a request runs, then switches once it ends", async () => {
    const slow = post({ model: "m-256k", note: "slow" });
    await vi.waitFor(() => expect(proxy.inFlight()).toBe(1));
    const busy = await post({ model: "m-1m" });
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { type: string }).type).toBe("error");
    await fetch(`${proxy.url}/release`, { method: "POST" });
    await slow;
    expect(await (await post({ model: "m-1m" })).json()).toEqual({ model: "m.gguf", ctx: 1048576 });
  });

  it("reports a server that dies while loading with its log tail", async () => {
    const failed = await post({ model: "bad-256k" });
    expect(failed.status).toBe(502);
    // Claude Code would otherwise retry and reload the model several times.
    expect(failed.headers.get("x-should-retry")).toBe("false");
    expect(JSON.stringify(await failed.json())).toContain("model failed to load");
  });

  it("rejects an unknown model when nothing is running", async () => {
    expect((await post({ model: "nope" })).status).toBe(404);
  });

  it("frees its counters when the client aborts while the model loads", async () => {
    const abort = new AbortController();
    const aborted = post({ model: "lazy-256k", note: "stream" }, proxy, abort.signal).catch(
      () => "aborted",
    );
    await vi.waitFor(() => expect(proxy.inFlight()).toBe(1));
    abort.abort();
    expect(await aborted).toBe("aborted");
    // This one queues behind the load, so the aborted request has ended when it returns.
    expect((await post({ model: "lazy-256k" })).status).toBe(200);
    expect(proxy.inFlight()).toBe(0);
    // A stuck model counter would refuse this switch as busy.
    expect((await post({ model: "m-1m" })).status).toBe(200);
  });

  it("closes without waiting for a model that is still loading", async () => {
    const loading = await start("loading", port + 1);
    const request = post({ model: "lazy-256k" }, loading).catch(() => undefined);
    await vi.waitFor(() => NodeFSP.access(NodePath.join(root, "loading.log.pid")));
    await loading.close();
    await request;
    const log = await NodeFSP.readFile(NodePath.join(root, "loading.log"), "utf8");
    expect(log).not.toContain("loaded");
  });

  it("refuses a port that another instance's server holds", async () => {
    const other = await start("other", port);
    try {
      expect((await post({ model: "m-256k" })).status).toBe(200);
      const clash = await post({ model: "m-1m" }, other);
      expect(clash.status).toBe(409);
      expect(JSON.stringify(await clash.json())).toContain(`Port ${port}`);
    } finally {
      await other.close();
    }
  });

  it("keeps the server while a replacement of the same instance still uses it", async () => {
    const first = await start("replaced", port + 2);
    const second = await start("replaced", port + 2);
    expect((await post({ model: "m-256k" }, first)).status).toBe(200);
    const slow = post({ model: "m-256k", note: "slow" }, second);
    await vi.waitFor(() => expect(second.inFlight()).toBe(1));
    await first.close();
    await fetch(`http://127.0.0.1:${port + 2}/release`, { method: "POST" }).catch(() => undefined);
    expect((await slow).status).toBe(200);
    await second.close();
    await vi.waitFor(async () => expect(await serverHealthy(port + 2)).toBe(false));
  });
});
