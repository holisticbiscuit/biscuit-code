// oxlint-disable effecttsgo/global-timers -- The chip's expiry runs at Electron callback boundaries outside any Effect fiber.
import * as Electron from "electron";

import { watchTaskbarDuringDrag } from "./DesktopTaskbarHover.ts";

// The pointer sits on the chip's top-left corner, like the in-window drag chip (12 px off).
const CURSOR_OFFSET = { x: 12, y: 12 };
const SIZE = { width: 280, height: 40 };
const MAX_LABEL_CHARS = 60;
// A renderer that dies mid-drag never sends the hide, so the chip removes itself.
const MAX_SHOWN_MS = 60_000;

let ghost: Electron.BrowserWindow | null = null;
let shownLabel: string | null = null;
let expiry: ReturnType<typeof setTimeout> | null = null;
let lastPoint: Electron.Point | null = null;
let stopWatchingTaskbar: (() => void) | null = null;
// This drag brought the pop-out windows to the front from the taskbar.
let raised = false;

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function clampGhostLabel(label: string): string {
  const trimmed = label.trim();
  return trimmed.length > MAX_LABEL_CHARS ? `${trimmed.slice(0, MAX_LABEL_CHARS - 1)}…` : trimmed;
}

/** The chip: a pop-out icon and the label, on a transparent page so only the chip shows. */
export function ghostHtml(label: string): string {
  return `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;overflow:hidden;font:12px system-ui,-apple-system,"Segoe UI",sans-serif}
div{display:inline-flex;align-items:center;gap:6px;max-width:${SIZE.width - 16}px;margin:2px;padding:4px 8px;border-radius:6px;background:#1c1c1c;color:#ededed;border:1px solid #3a3a3a;box-shadow:0 2px 8px rgba(0,0,0,.45)}
span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
svg{flex:none}
</style><div><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg><span>${escapeHtml(clampGhostLabel(label))}</span></div>`;
}

/** Where the chip goes for a pointer at `point` on the screen, in whole pixels. */
export function ghostPosition(point: { x: number; y: number }): Electron.Point {
  return {
    x: Math.round(point.x + CURSOR_OFFSET.x),
    y: Math.round(point.y + CURSOR_OFFSET.y),
  };
}

function place(window: Electron.BrowserWindow, point: Electron.Point) {
  const { x, y } = ghostPosition(point);
  window.setPosition(x, y, false);
}

function hide() {
  if (expiry !== null) clearTimeout(expiry);
  expiry = null;
  shownLabel = null;
  lastPoint = null;
  raised = false;
  stopWatchingTaskbar?.();
  stopWatchingTaskbar = null;
  // A fresh window per drag, so nothing hidden lingers and keeps the app from quitting.
  if (ghost !== null && !ghost.isDestroyed()) ghost.destroy();
  ghost = null;
}

const ghostUrl = (label: string) =>
  `data:text/html;charset=utf-8,${encodeURIComponent(ghostHtml(label))}`;

/**
 * A chip beside the cursor while a drag is outside the app's windows; `null` removes it. Called on
 * every pointer move (a timer here ticks every 16 or 31 ms on Windows and looks choppy). It reads
 * the cursor itself, and returns it, because the page's screen point is off in a zoomed window and
 * on a display with another scale.
 */
export function setDragGhost(
  label: string | null,
): (Electron.Point & { readonly raised: boolean }) | null {
  if (label === null) {
    hide();
    return null;
  }
  const at = Electron.screen.getCursorScreenPoint();
  lastPoint = at;
  if (expiry !== null) clearTimeout(expiry);
  expiry = setTimeout(hide, MAX_SHOWN_MS);
  if (ghost !== null && !ghost.isDestroyed()) {
    if (label !== shownLabel) {
      shownLabel = label;
      void ghost.loadURL(ghostUrl(label));
    }
    place(ghost, at);
    return { ...at, raised };
  }
  const window = new Electron.BrowserWindow({
    ...SIZE,
    ...ghostPosition(at),
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: { javascript: false, sandbox: true, contextIsolation: true },
  });
  window.setIgnoreMouseEvents(true);
  window.setAlwaysOnTop(true, "pop-up-menu");
  ghost = window;
  shownLabel = label;
  stopWatchingTaskbar?.();
  stopWatchingTaskbar = watchTaskbarDuringDrag(() => {
    raised = true;
  });
  window.webContents.once("did-finish-load", () => {
    if (ghost !== window || window.isDestroyed()) return;
    if (lastPoint !== null) place(window, lastPoint);
    window.showInactive();
  });
  void window.loadURL(ghostUrl(label));
  return { ...at, raised };
}
