import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { RunId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { collectMissionThreads } from "./mission.logic";

const at = (time: string) => DateTime.makeUnsafe(`2026-06-20T${time}:00.000Z`);

function thread(
  id: string,
  runStartedAt: string,
  approvalAskedAt: string | null,
  subagentAsks = false,
) {
  const fixture = makeThreadFixture({ id: ThreadId.make(id) });
  return presentThreadShell(
    fixture.environmentId,
    {
      ...fixture.source,
      latestRunId: RunId.make(`run-${id}`),
      activeRunId: RunId.make(`run-${id}`),
      latestRunStartedAt: at(runStartedAt),
      status: "running",
      pendingRuntimeRequest:
        approvalAskedAt === null
          ? null
          : {
              id: RuntimeRequestId.make(`request-${id}`),
              kind: "command",
              createdAt: at(approvalAskedAt),
            },
    },
    subagentAsks ? "approval" : null,
  );
}

function order(threads: ReturnType<typeof thread>[]) {
  return collectMissionThreads(threads, new Set(), {}, "2026-06-20T12:00:00.000Z").map(
    (entry) => `${entry.group}:${entry.thread.id}`,
  );
}

describe("collectMissionThreads", () => {
  it("appends a thread that starts needing the user below the ones already waiting", () => {
    const waiting = thread("a", "10:00", "10:05");
    // Its Approve button must not move when another thread asks, whichever run is newer.
    expect(order([thread("newer-run", "10:10", "10:12"), waiting])).toEqual([
      "needs:a",
      "needs:newer-run",
    ]);
    expect(order([thread("older-run", "09:00", "10:12"), waiting])).toEqual([
      "needs:a",
      "needs:older-run",
    ]);
    // A subagent's request leaves no time on its parent: such a thread goes last.
    expect(order([thread("subagent-asks", "09:00", null, true), waiting])).toEqual([
      "needs:a",
      "needs:subagent-asks",
    ]);
  });

  it("keeps the other groups newest first", () => {
    expect(order([thread("old", "10:00", null), thread("new", "10:10", null)])).toEqual([
      "working:new",
      "working:old",
    ]);
  });
});
