// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-random, t3code/no-global-process-runtime -- runs a real fake server on this host; writes a fake llama-server script and talks to the proxy over HTTP.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "@effect/vitest";

import type { LocalModel } from "./ggufScan.ts";
import { planServer, startLocalModelProxy } from "./LocalModelServer.ts";

// Answers /health, then echoes its -m and -c; a POST with "slow" in the body waits for /release.
const FAKE_SERVER = `
import * as http from "node:http";
const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
if (arg("-m").includes("crash")) { console.error("fatal: model failed to load"); process.exit(3); }
let release;
const released = new Promise((resolve) => { release = resolve; });
http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", async () => {
    if (req.url === "/health") return res.end('{"status":"ok"}');
    if (req.url === "/release") { release(); return res.end("{}"); }
    if (body.includes("slow")) await released;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ model: arg("-m"), ctx: Number(arg("-c")) }));
  });
}).listen(Number(arg("--port")), "127.0.0.1");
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
  ];
  const post = (body: object) =>
    fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "local-proxy-"));
    const script = NodePath.join(root, "fake-server.mjs");
    await NodeFSP.writeFile(script, FAKE_SERVER);
    proxy = await startLocalModelProxy({
      binaryPath: process.execPath,
      prefixArgs: [script],
      port: 18000 + Math.floor(Math.random() * 2000),
      idleMinutes: 15,
      logFile: NodePath.join(root, "server.log"),
      platform: NodeOS.platform(),
      listModels: async () => models,
    });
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
    expect(listed.data.map((entry) => entry.id)).toEqual(["m-256k", "m-1m", "bad-256k"]);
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
});
