import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { type M, msg } from "gt-react";
import { use } from "react";

import { toastManager } from "./components/ui/toast";
import { type DraftId, useComposerDraftStore } from "./composerDraftStore";
import type { NewThreadHandler } from "./hooks/useHandleNewThread";
import { useOwnerWindow } from "./lib/ownerWindow";
import { navigateToTarget } from "./splitView/navigateToTarget";
import { type PaneMove, popoutDropZoneAt } from "./splitView/splitDrag";
import { SplitPaneContext } from "./splitView/splitPaneContext";
import { useSplitViewStore } from "./splitView/splitViewStore";
import {
  addThreadToPopoutWindow,
  closeThreadPopout,
  findThreadPopout,
  openThreadPopout,
  revealThreadPopout,
  type ScreenPoint,
  useThreadPopoutStore,
} from "./threadPopoutStore";
import { buildThreadRouteParams, type ThreadRouteTarget } from "./threadRoutes";

/** Opens the thread in its own window. A failure leaves the thread where it is and says so. */
export function popOutThread(threadRef: ScopedThreadRef, m: M, at?: ScreenPoint): void {
  const reportFailure = (error?: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Could not open the thread window")),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  };
  void openThreadPopout(threadRef, () => import("./components/threadPopoutChat"), at).then(
    (opened) => {
      if (!opened) reportFailure();
    },
    reportFailure,
  );
}

/**
 * For a thread dragged out of the main window: splits the pop-out window under the pointer to show
 * it, or opens it in a window of its own there.
 */
export function dropThreadOutside(threadRef: ScopedThreadRef, m: M, at: ScreenPoint): void {
  const zone = popoutDropZoneAt(at, { kind: "thread", threadRef });
  if (zone && addThreadToPopoutWindow(zone.name, threadRef, zone)) {
    revealThreadPopout(threadRef);
    return;
  }
  popOutThread(threadRef, m, at);
}

/** Moves a pane dragged out of its pop-out window to where `movePaneOutOfPopout` said it lands. */
export function dropPaneOutOfPopout(
  threadRef: ScopedThreadRef,
  move: PaneMove,
  navigate: ReturnType<typeof useNavigate>,
): void {
  if (move.to === "none") return;
  const draftId = useComposerDraftStore.getState().getDraftIdByRef(threadRef);
  // The thread leaves its window first: the main window closes a pane whose thread has its own.
  closeThreadPopout(threadRef);
  if (move.to === "popout") {
    addThreadToPopoutWindow(move.zone.name, threadRef, move.zone);
    revealThreadPopout(threadRef);
    return;
  }
  const target: ThreadRouteTarget =
    draftId === null ? { kind: "server", threadRef } : { kind: "draft", draftId };
  if (move.at) useSplitViewStore.getState().openAt(move.at, target);
  // A pop-out's router also brings the main window to the front.
  void navigateToTarget(navigate, target);
}

/**
 * For a project picked for a draft that cannot move to it: a draft shown in a pop-out gets the
 * project's new session beside it, and the main window keeps what it shows. False when no pop-out
 * shows the draft.
 */
export function openProjectBesidePopoutDraft(
  draftId: DraftId,
  projectRef: ScopedProjectRef,
  handleNewThread: NewThreadHandler,
): boolean {
  const session = useComposerDraftStore.getState().getDraftSession(draftId);
  const popout =
    session && findThreadPopout(scopeThreadRef(session.environmentId, session.threadId));
  if (!popout) return false;
  void handleNewThread(projectRef, {
    fresh: true,
    keepRoute: true,
    ...(session.group ? { group: session.group } : {}),
  }).then((created) => {
    if (!created) return;
    addThreadToPopoutWindow(
      popout.name,
      scopeThreadRef(projectRef.environmentId, created.threadId),
    );
  });
  return true;
}

/**
 * For the chat a thread pop-out shows: closes the window and shows its thread in the main window,
 * which comes to the front. Null in the main window, which has nowhere to return to.
 */
export function useReturnToMainWindow(): (() => void) | null {
  const view = useOwnerWindow();
  // In a pop-out this is the pop-out's router, which brings the main window forward.
  const navigate = useNavigate();
  // A window with several threads: the pane this hook renders in names its thread.
  const paneId = use(SplitPaneContext)?.paneId ?? null;
  const threadRef = useThreadPopoutStore(
    (state) =>
      state.popouts.find(
        (popout) => popout.window === view && (paneId === null || popout.key === paneId),
      )?.threadRef,
  );
  if (threadRef === undefined) return null;
  return () => {
    closeThreadPopout(threadRef);
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };
}
