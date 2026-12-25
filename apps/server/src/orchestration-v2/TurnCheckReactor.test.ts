import { describe, expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as TurnCheckReactor from "./TurnCheckReactor.ts";
import {
  TURN_CHECK_MAX_RETRIES,
  turnCheckAction,
  turnCheckApplies,
  turnCheckMessage,
} from "./TurnCheckReactor.ts";

const topLevel = {
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "t" },
  workflowRun: undefined,
} as unknown as Parameters<typeof turnCheckApplies>[1];

describe("turnCheckApplies", () => {
  it("checks only completed runs of live top-level threads with nothing else running", () => {
    expect(turnCheckApplies({ status: "completed" }, topLevel, false, 0)).toBe(true);
    for (const status of [
      "interrupted",
      "cancelled",
      "failed",
      "waiting",
      "rolled_back",
    ] as const) {
      expect(turnCheckApplies({ status }, topLevel, false, 0)).toBe(false);
    }
    expect(turnCheckApplies({ status: "completed" }, topLevel, true, 0)).toBe(false);
    expect(
      turnCheckApplies(
        { status: "completed" },
        { ...topLevel, settledOverride: "settled" },
        false,
        0,
      ),
    ).toBe(false);
    expect(
      turnCheckApplies(
        { status: "completed" },
        { ...topLevel, lineage: { ...topLevel.lineage, relationshipToParent: "subagent" } },
        false,
        0,
      ),
    ).toBe(false);
    expect(
      turnCheckApplies(
        { status: "completed" },
        { ...topLevel, lineage: { ...topLevel.lineage, sideChat: true } },
        false,
        0,
      ),
    ).toBe(false);
  });

  it("skips a snoozed thread until the snooze ends", () => {
    const snoozed = { ...topLevel, snoozedUntil: DateTime.makeUnsafe(1_000) };
    expect(turnCheckApplies({ status: "completed" }, snoozed, false, 999)).toBe(false);
    expect(turnCheckApplies({ status: "completed" }, snoozed, false, 1_000)).toBe(true);
  });
});

describe("TurnCheckReactor.handle", () => {
  const threadId = ThreadId.make("thread-1");
  const completed = (id: string, userMessageId: string) =>
    ({
      type: "run.updated",
      threadId,
      payload: {
        id: RunId.make(id),
        threadId,
        userMessageId: MessageId.make(userMessageId),
        status: "completed",
      } as unknown as OrchestrationV2Run,
    }) as Parameters<TurnCheckReactor.TurnCheckReactor["Service"]["handle"]>[0];

  // A project whose done check always fails, with every service the reactor reads faked.
  const harness = () => {
    const state = {
      thread: topLevel,
      messages: new Map([
        ["ask", { text: "Fix the bug", createdBy: "user", creationSource: "web" }],
        ["compact", { text: "/compact", createdBy: "user", creationSource: "web" }],
        ["ponytail", { text: "/ponytail full", createdBy: "user", creationSource: "web" }],
        [
          "idle-compact:thread-1:r2",
          { text: "/compact", createdBy: "agent", creationSource: "server" },
        ],
        ["wake", { text: "Background work ended", createdBy: "agent", creationSource: "server" }],
        ["skill", { text: "/simplify", createdBy: "user", creationSource: "web" }],
      ]),
      scriptRuns: 0,
      reports: [] as string[],
      whileScriptRuns: () => {},
    };
    const layer = TurnCheckReactor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Orchestrator.OrchestratorV2, {
            dispatch: (command: { readonly messageId: string }) =>
              Effect.sync(() => void state.reports.push(command.messageId)),
          } as never),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThread: () => Effect.sync(() => state.thread),
            getThreadRecords: () => Effect.succeed({ runs: [] }),
            getMessagesById: () => Effect.succeed(state.messages),
          } as never),
          Layer.succeed(ProjectStore.ProjectStoreV2, {
            getShell: () => Effect.succeedSome({ workspaceRoot: "/repo" }),
          } as never),
          Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
            runForThread: () =>
              Effect.sync(() => ({
                status: "started",
                scriptName: "Lint",
                scriptCommand: "vp lint",
                completion: Effect.sync(() => {
                  state.scriptRuns++;
                  state.whileScriptRuns();
                  return { exitCode: 1, durationMs: 1 };
                }),
              })),
          } as never),
        ),
      ),
    );
    return { state, layer };
  };

  it.effect("neither checks a command run nor lets it give the agent new retries", () => {
    const { state, layer } = harness();
    return Effect.gen(function* () {
      const reactor = yield* TurnCheckReactor.TurnCheckReactor;
      yield* reactor.handle(completed("r1", "ask"));
      yield* reactor.handle(completed("r2", "turn-check:r1"));
      expect(state.reports).toEqual(["turn-check:r1"]);
      expect(state.scriptRuns).toBe(2);

      yield* reactor.handle(completed("r3", "compact"));
      yield* reactor.handle(completed("r4", "ponytail"));
      yield* reactor.handle(completed("r5", "idle-compact:thread-1:r2"));
      expect(state.scriptRuns).toBe(2);
      expect(state.reports).toEqual(["turn-check:r1"]);

      // A server wake is checked, but only someone speaking gives new retries.
      yield* reactor.handle(completed("r6", "wake"));
      expect(state.scriptRuns).toBe(3);
      expect(state.reports).toEqual(["turn-check:r1"]);
      yield* reactor.handle(completed("r7", "ask"));
      expect(state.reports).toEqual(["turn-check:r1", "turn-check:r7"]);
      // A skill command edits code like any other turn, so it is checked.
      yield* reactor.handle(completed("r8", "turn-check:r7"));
      yield* reactor.handle(completed("r9", "skill"));
      expect(state.reports).toEqual(["turn-check:r1", "turn-check:r7", "turn-check:r9"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("drops a failure when the user settled or snoozed the thread during the check", () => {
    const { state, layer } = harness();
    return Effect.gen(function* () {
      const reactor = yield* TurnCheckReactor.TurnCheckReactor;
      state.whileScriptRuns = () => {
        state.thread = { ...topLevel, settledOverride: "settled" };
      };
      yield* reactor.handle(completed("r1", "ask"));
      expect(state.reports).toEqual([]);

      state.thread = topLevel;
      state.whileScriptRuns = () => {
        // The test clock starts at 0.
        state.thread = { ...topLevel, snoozedUntil: DateTime.makeUnsafe(3_600_000) };
      };
      yield* reactor.handle(completed("r2", "ask"));
      expect(state.scriptRuns).toBe(2);
      expect(state.reports).toEqual([]);

      state.thread = topLevel;
      state.whileScriptRuns = () => {};
      yield* reactor.handle(completed("r3", "ask"));
      expect(state.reports).toEqual(["turn-check:r3"]);
    }).pipe(Effect.provide(layer));
  });
});

describe("turnCheckAction", () => {
  it("resets on a pass", () => {
    expect(turnCheckAction({ exitCode: 0, failures: 2 })).toEqual({ type: "reset" });
  });

  it("reports a failure until the cap, then stops", () => {
    expect(turnCheckAction({ exitCode: 1, failures: 0 })).toEqual({ type: "report", failures: 1 });
    expect(turnCheckAction({ exitCode: 1, failures: TURN_CHECK_MAX_RETRIES })).toEqual({
      type: "ignore",
    });
  });

  it("ignores a skipped or unfinished check", () => {
    expect(turnCheckAction({ exitCode: null, failures: 0 })).toEqual({ type: "ignore" });
    expect(turnCheckAction({ exitCode: 1, skipped: true, failures: 0 })).toEqual({
      type: "ignore",
    });
  });
});

describe("turnCheckMessage", () => {
  it("quotes the check and its last output", () => {
    expect(
      turnCheckMessage({ name: "Lint", command: "vp lint", exitCode: 2, lines: ["a", "b"] }),
    ).toBe(
      'The done check "Lint" (`vp lint`) failed with exit code 2 after your last turn. Last output:\n```\na\nb\n```\nFix the cause, then end your turn.',
    );
  });
});
