import * as Atom from "effect/reactivity/Atom";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { environmentThreadShells } from "../../state/threads";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";

export const MISSION_GROUPS = ["needs", "working", "done", "failed"] as const;
export type MissionGroup = (typeof MISSION_GROUPS)[number];

function resolveMissionGroup(status: ThreadListStatus, unread: boolean): MissionGroup | null {
  switch (status) {
    case "approval":
    case "input":
    case "action":
    case "request":
      return "needs";
    case "failed":
    case "limited":
      return "failed";
    case "preparing":
    case "working":
    case "connecting":
      return "working";
    default:
      return unread ? "done" : null;
  }
}

export interface MissionEntry {
  readonly thread: EnvironmentThreadShell;
  readonly group: MissionGroup;
  readonly lastVisitedAt: string | undefined;
}

const activityAt = (thread: EnvironmentThreadShell) =>
  Date.parse(resolveThreadActivityTimestamp(thread) ?? "") || 0;

/** When the thread's open request or wait began. One without such a time sorts after the rest. */
const waitingSince = (thread: EnvironmentThreadShell) =>
  thread.source.pendingRuntimeRequest?.createdAt.epochMilliseconds ??
  (Date.parse(thread.pendingUserInputAt ?? "") || Number.POSITIVE_INFINITY);

/**
 * The threads that matter right now: unarchived, awake and in one of the mission groups. Those that
 * need the user come first, longest waiting first: a new one lands below, so it never moves an
 * approval the user is about to click. The rest are newest first.
 */
export function collectMissionThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  delegatedUnderParent: ReadonlySet<string>,
  localLastVisitedAt: Readonly<Record<string, string>>,
  now: string,
  sorted = true,
): MissionEntry[] {
  const entries = filterVisibleThreadListThreads(threads, { delegatedUnderParent }).flatMap(
    (thread) => {
      if (effectiveSnoozed(thread, { now })) return [];
      const lastVisitedAt = resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAt[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      );
      const input = { ...thread, lastVisitedAt };
      const group = resolveMissionGroup(
        resolveThreadListRowStatus(input),
        hasUnseenCompletion(input),
      );
      return group === null ? [] : [{ thread, group, lastVisitedAt }];
    },
  );
  return !sorted
    ? entries
    : entries.sort((a, b) => {
        const aNeeds = a.group === "needs";
        if (aNeeds !== (b.group === "needs")) return aNeeds ? -1 : 1;
        return aNeeds
          ? // Two threads without a time give NaN, and fall through to their activity.
            waitingSince(a.thread) - waitingSince(b.thread) ||
              activityAt(a.thread) - activityAt(b.thread)
          : activityAt(b.thread) - activityAt(a.thread);
      });
}

/** Threads waiting on the user; read by the sidebar entry, so it holds a number, not the list. */
export const missionNeedsYouCountAtom = Atom.make(
  (get) =>
    collectMissionThreads(
      get(environmentThreadShells.quietThreadShellsAtom),
      get(environmentThreadShells.delegatedUnderParentAtom),
      {},
      new Date().toISOString(),
      false,
    ).filter((entry) => entry.group === "needs").length,
);
