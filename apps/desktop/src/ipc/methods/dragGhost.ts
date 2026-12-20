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
  result: Schema.Void,
  handler: ({ label }) => Effect.sync(() => setDragGhost(label)),
});
