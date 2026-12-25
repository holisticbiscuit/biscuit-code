import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { environmentThreadDetails } from "../state/threads";
import { waitForAtomValue } from "../state/waitForAtomValue";
import { catchUpText, summarizeCatchUp } from "./chat/catchUp.logic";

export const PHONE_PUSH_TITLE = "Biscuit Code";

const DETAIL_WAIT_MS = 3_000;

/** `atom`'s value once `loaded` holds for `state`; after `timeoutMs`, whatever it has by then. */
export async function readOnceLoaded<A, S>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atom: Atom.Atom<A>;
  readonly state: Atom.Atom<S>;
  readonly loaded: (state: S) => boolean;
  readonly timeoutMs: number;
}): Promise<A> {
  // Held while waiting: a bare read of a thread that is not open starts its stream, gets the
  // empty first value and drops the stream at once.
  const release = input.registry.mount(input.atom);
  await waitForAtomValue({
    registry: input.registry,
    atom: input.state,
    predicate: input.loaded,
    timeoutMs: input.timeoutMs,
  });
  const value = input.registry.get(input.atom);
  release();
  return value;
}

/** Pushes the thread's catch-up to the phone through the thread's server; its ntfy settings decide whether anything is sent. */
export function pushCatchUpToPhone(input: {
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle: string;
  readonly sinceMs: number;
  readonly pending: boolean;
  readonly dedupeKey: string;
}): void {
  void sendCatchUp(input);
}

async function sendCatchUp(input: Parameters<typeof pushCatchUpToPhone>[0]) {
  // "needs you" names no files, so only a finished thread waits for its detail.
  const checkpoints = input.pending
    ? []
    : await readOnceLoaded({
        registry: appAtomRegistry,
        atom: environmentThreadDetails.checkpointSummariesAtom(input.threadRef),
        state: environmentThreadDetails.stateAtom(input.threadRef),
        loaded: (state) => state.status === "live" || state.status === "deleted",
        timeoutMs: DETAIL_WAIT_MS,
      });
  const summary = summarizeCatchUp({
    sinceMs: input.sinceMs,
    checkpoints: checkpoints.map((checkpoint) => ({
      completedAtMs: Date.parse(checkpoint.completedAt),
      files: checkpoint.files,
    })),
    messages: [],
    pending: input.pending,
  }) ?? {
    fileCount: 0,
    additions: 0,
    deletions: 0,
    topPaths: [],
    checkFailures: 0,
    pending: input.pending,
  };
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.notifyPhone,
    {
      environmentId: input.threadRef.environmentId,
      input: {
        title: PHONE_PUSH_TITLE,
        body: catchUpText(summary, input.threadTitle),
        dedupeKey: input.dedupeKey,
      },
    },
    { reportFailure: false, reportDefect: false },
  );
}
