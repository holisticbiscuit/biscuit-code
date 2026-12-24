import { GripVerticalIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import { type PointerEvent, use } from "react";

import { Button } from "../components/ui/button";
import { useOwnerWindow } from "../lib/ownerWindow";
import { readThreadShell } from "../state/entities";
import {
  closeThreadPopout,
  setPopoutWindowLayout,
  threadPopoutsSupported,
  useThreadPopoutStore,
} from "../threadPopoutStore";
import { dropPaneOutOfPopout, dropThreadOutside, popOutThread } from "../threadPopoutActions";
import {
  endSplitDrag,
  movePaneOutOfPopout,
  movePopoutPaneDrag,
  previewPopoutDrop,
  screenPointOutsideWindow,
} from "./splitDrag";
import { SplitPaneContext } from "./splitPaneContext";

/**
 * In the main window, drag past the window edge to show the pane's thread beside a pane of a
 * pop-out window, or in a window of its own there. In a pop-out window, drag onto another pane to
 * move the pane beside it: in this window, another pop-out or the main window. Dropped where no
 * window is, a pane that shares its window gets its own.
 */
export function SplitPaneDragHandle() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const pane = use(SplitPaneContext);
  const threadRef = pane?.threadRef ?? null;
  const view = useOwnerWindow();
  const inMainWindow = view === window;
  const windowPanes = useThreadPopoutStore((state) =>
    inMainWindow ? 0 : state.popouts.filter((popout) => popout.window === view).length,
  );
  if (!threadPopoutsSupported || !pane || !threadRef) return null;
  const title = () => readThreadShell(threadRef)?.title.trim() || gt`Thread`;
  const pointOf = (event: PointerEvent) => ({ x: event.clientX, y: event.clientY });
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="ml-1 shrink-0 cursor-grab [-webkit-app-region:no-drag]"
      data-split-chrome
      aria-label={inMainWindow ? gt`Drag to a new window` : gt`Drag to move the pane`}
      onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const point = pointOf(event);
        if (inMainWindow) {
          previewPopoutDrop(point, { kind: "thread", threadRef }, title());
          return;
        }
        const outside = screenPointOutsideWindow(point, view);
        if (outside) movePaneOutOfPopout({ view, point }, outside, threadRef, title());
        else movePopoutPaneDrag(view, point, pane.paneId);
      }}
      onPointerUp={(event) => {
        const point = pointOf(event);
        const outside = screenPointOutsideWindow(point, view);
        if (inMainWindow) {
          endSplitDrag();
          if (outside) dropThreadOutside(threadRef, m, outside);
          return;
        }
        const move = outside && movePaneOutOfPopout({ view, point }, outside, threadRef, title());
        const moved = outside ? null : movePopoutPaneDrag(view, point, pane.paneId);
        endSplitDrag();
        if (moved) setPopoutWindowLayout(moved.name, moved.layout);
        else if (move) dropPaneOutOfPopout(threadRef, move, navigate);
        else if (outside && windowPanes > 1) {
          closeThreadPopout(threadRef);
          popOutThread(threadRef, m, outside);
        }
      }}
      onPointerCancel={endSplitDrag}
    >
      <GripVerticalIcon />
    </Button>
  );
}
