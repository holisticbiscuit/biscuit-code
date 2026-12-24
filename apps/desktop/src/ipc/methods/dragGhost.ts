import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../DesktopIpc.ts";
import { SET_DRAG_GHOST_CHANNEL } from "../channels.ts";
import { setDragGhost } from "../../window/DesktopDragGhost.ts";

export const DragGhost = Schema.Struct({
  label: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
});

export const setDragGhostMethod = DesktopIpc.makeIpcMethod({
  channel: SET_DRAG_GHOST_CHANNEL,
  payload: DragGhost,
  // The cursor on the screen; the page cannot tell it once the cursor leaves its window.
  result: Schema.NullOr(Schema.Struct({ x: Schema.Number, y: Schema.Number })),
  handler: ({ label }) => Effect.sync(() => setDragGhost(label)),
});
