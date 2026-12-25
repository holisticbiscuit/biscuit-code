import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { readOnceLoaded } from "./phonePush";

function unmountedThread() {
  const registry = AtomRegistry.make();
  const state = Atom.make<"loading" | "live">("loading");
  // Like a thread's detail atoms: empty until the thread loads, and dropped once nobody reads them.
  const files = Atom.make((get) => (get(state) === "live" ? ["src/app.ts"] : [])).pipe(
    Atom.setIdleTTL(0),
  );
  const read = () =>
    readOnceLoaded({
      registry,
      atom: files,
      state,
      loaded: (value) => value === "live",
      timeoutMs: 3_000,
    });
  return { registry, state, files, read };
}

it("reads a thread that is not open once its detail has loaded, then lets go of it", async () => {
  const thread = unmountedThread();
  const files = thread.read();
  thread.registry.set(thread.state, "live");
  expect(await files).toEqual(["src/app.ts"]);
  expect(thread.registry.getNodes().get(thread.files)?.canBeRemoved ?? true).toBe(true);
});

it("gives what there is when the detail does not load in time", async () => {
  vi.useFakeTimers();
  const thread = unmountedThread();
  const files = thread.read();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await files).toEqual([]);
  vi.useRealTimers();
});
