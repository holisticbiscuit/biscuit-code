// oxlint-disable effecttsgo/global-timers, effecttsgo/global-console -- Polls the cursor during a drag, outside any Effect fiber.
import type * as Electron from "electron";

import { APP_BASE_NAME } from "../app/DesktopEnvironment.ts";

const POLL_MS = 100;
// Long enough that a drag crossing the taskbar to another screen opens nothing.
const HOLD_POLLS = 4;
const TASKBAR_WINDOW_CLASSES = ["Shell_TrayWnd", "Shell_SecondaryTrayWnd"];
const GA_ROOT = 2;
// Slots in IAccessible's method table, which starts with IUnknown's and IDispatch's.
const RELEASE_SLOT = 2;
const GET_NAME_SLOT = 10;
const POINTER_BYTES = 8;

const popouts = new Set<Electron.BrowserWindow>();
let mainWindow: Electron.BrowserWindow | null = null;

/** Lets a drag held over the app's taskbar button open this window, as Windows does for files. */
export function openFromTaskbarDuringDrag(
  window: Electron.BrowserWindow,
  role: "main" | "popout",
): void {
  if (role === "main") {
    mainWindow = window;
    window.once("closed", () => (mainWindow = null));
    return;
  }
  popouts.add(window);
  window.once("closed", () => popouts.delete(window));
}

/**
 * The windows a taskbar button stands for. A combined button carries the app's name; with a
 * button for each window, each carries its window's title. Windows adds invisible direction marks
 * in front on a right-to-left system.
 */
export function windowsOfTaskbarButton<W extends { getTitle: () => string }>(
  buttonName: string,
  windows: ReadonlyArray<W>,
): ReadonlyArray<W> {
  if (buttonName.includes(APP_BASE_NAME)) return windows;
  const name = buttonName.replace(/^\p{Cf}+/u, "");
  return windows.filter((window) => {
    const title = window.getTitle().trim();
    return title !== "" && name.startsWith(title);
  });
}

/** Reads the name of the taskbar button under the cursor; null when the cursor is elsewhere. */
async function bindTaskbarButtonReader(): Promise<() => string | null> {
  const koffi = await import("koffi");
  const user32 = koffi.load("user32.dll");
  const oleacc = koffi.load("oleacc.dll");
  const oleaut32 = koffi.load("oleaut32.dll");
  const Point = koffi.struct({ x: "int32", y: "int32" });
  const Variant = koffi.struct({ type: "uint64", value: "int64", reserved: "int64" });
  const outPointer = koffi.out(koffi.pointer("void *"));
  const getCursorPos = user32.func("__stdcall", "GetCursorPos", "int32", [
    koffi.out(koffi.pointer(Point)),
  ]);
  const windowFromPoint = user32.func("__stdcall", "WindowFromPoint", "intptr_t", [Point]);
  const getAncestor = user32.func("__stdcall", "GetAncestor", "intptr_t", ["intptr_t", "uint32"]);
  const getClassName = user32.func("__stdcall", "GetClassNameW", "int32", [
    "intptr_t",
    "void *",
    "int32",
  ]);
  const accessibleFromPoint = oleacc.func("__stdcall", "AccessibleObjectFromPoint", "int32", [
    Point,
    outPointer,
    koffi.out(koffi.pointer(Variant)),
  ]);
  const freeString = oleaut32.func("__stdcall", "SysFreeString", "void", ["void *"]);
  const GetName = koffi.proto("__stdcall", "IAccessible_get_accName", "int32", [
    "void *",
    Variant,
    outPointer,
  ]);
  const Release = koffi.proto("__stdcall", "IAccessible_Release", "uint32", ["void *"]);
  const className = Buffer.alloc(256);

  return () => {
    const point = { x: 0, y: 0 };
    if (getCursorPos(point) === 0) return null;
    // Asking any other app for its accessible objects can switch on its slower accessible mode.
    const length = getClassName(getAncestor(windowFromPoint(point), GA_ROOT), className, 128);
    if (!TASKBAR_WINDOW_CLASSES.includes(className.toString("utf16le", 0, length * 2))) return null;
    const accessible: [unknown] = [null];
    const child = [{}];
    if (accessibleFromPoint(point, accessible, child) !== 0 || !accessible[0]) return null;
    const methods = koffi.decode(accessible[0], "void *");
    const method = (slot: number) => koffi.decode(methods, slot * POINTER_BYTES, "void *");
    const text: [unknown] = [null];
    try {
      const status = koffi.call(method(GET_NAME_SLOT), GetName, accessible[0], child[0], text);
      return status === 0 && text[0] ? String(koffi.decode(text[0], "char16_t", -1)) : null;
    } finally {
      if (text[0]) freeString(text[0]);
      koffi.call(method(RELEASE_SLOT), Release, accessible[0]);
    }
  };
}

let taskbarButtonReader: ReturnType<typeof bindTaskbarButtonReader> | null = null;

/**
 * While a drag is outside the window it started in, opens the app's windows once the pointer
 * stays on the app's taskbar button. The drag is a captured pointer rather than a Windows drag, so the taskbar
 * does not do this itself. `onRaise` hears of it, since no window gets focus. Returns the stop.
 */
export function watchTaskbarDuringDrag(onRaise: () => void = () => {}): () => void {
  if (popouts.size === 0) return () => {};
  let readButtonName: (() => string | null) | null = null;
  taskbarButtonReader ??= bindTaskbarButtonReader();
  taskbarButtonReader.then(
    (read) => (readButtonName = read),
    (cause) => console.warn("Could not watch the taskbar during a drag.", cause),
  );
  let held = 0;
  const timer = setInterval(() => {
    const name = readButtonName?.() ?? null;
    const windows = [...popouts, ...(mainWindow ? [mainWindow] : [])];
    const hovered = name === null ? [] : windowsOfTaskbarButton(name, windows);
    held = hovered.length === 0 ? 0 : held + 1;
    if (held !== HOLD_POLLS) return;
    // A drop goes to the first window under the pointer, so that one is raised last.
    for (const window of hovered.toReversed()) {
      // `restore` would activate the window, which ends the drag.
      if (window.isMinimized()) window.showInactive();
      window.moveTop();
    }
    onRaise();
  }, POLL_MS);
  return () => clearInterval(timer);
}
