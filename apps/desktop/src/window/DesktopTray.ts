import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { msg } from "gt-i18n";

import * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

export interface DesktopTrayHandlers {
  readonly showApp: () => void;
  readonly quit: () => void;
}

let tray: Electron.Tray | null = null;
let appIcon: Electron.NativeImage | null = null;

/** `null` puts the normal app icon back. */
export function setTrayImage(image: Electron.NativeImage | null): void {
  if (tray === null || tray.isDestroyed()) return;
  const next = image ?? appIcon;
  if (next !== null) tray.setImage(next);
}

/** Adds the tray icon once; later calls rebuild its menu so labels follow the language. */
export function configureTray(
  iconPath: string | undefined,
  platform: NodeJS.Platform,
  handlers: DesktopTrayHandlers,
): void {
  // Unit tests replace electron with a stub that has no Tray.
  if (typeof Electron.Tray !== "function") return;
  if (tray === null || tray.isDestroyed()) {
    if (iconPath === undefined) return;
    const icon = Electron.nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) return;
    // A tray is optional: a platform that refuses it must never stop the window from opening.
    const resized = icon.resize({ width: 16, height: 16 });
    try {
      tray = new Electron.Tray(resized);
    } catch {
      return;
    }
    appIcon = resized;
    tray.setToolTip("Biscuit Code");
    // macOS shows the menu on click; elsewhere the click is the shortcut to the window.
    if (platform !== "darwin") tray.on("click", handlers.showApp);
    Electron.app.once("before-quit", () => {
      tray?.destroy();
      tray = null;
      appIcon = null;
    });
  }
  tray.setContextMenu(
    Electron.Menu.buildFromTemplate([
      { label: m(msg("Show Biscuit Code")), click: handlers.showApp },
      { type: "separator" },
      { label: m(msg("Quit")), click: handlers.quit },
    ]),
  );
}

const hasTray = () => tray !== null && !tray.isDestroyed();

/**
 * Upstream's "keep running in the tray" toggle. The fork's tray icon is always shown (it counts
 * running agents), so the toggle only decides whether closing the window hides it into that icon.
 */
export class DesktopTray extends Context.Service<
  DesktopTray,
  {
    readonly initialize: Effect.Effect<void>;
    readonly configure: (enabled: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopTray") {}

const { logWarning } = makeComponentLogger("desktop-tray");

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const state = yield* DesktopState.DesktopState;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const configureMutex = yield* Semaphore.make(1);

  const handlers: DesktopTrayHandlers = {
    showApp: () => {
      void runPromise(
        desktopWindow.activate.pipe(
          Effect.catchCause((cause) => logWarning("failed to focus the desktop window", { cause })),
        ),
      );
    },
    quit: () => {
      void runPromise(electronApp.quit);
    },
  };

  const unsubscribeLocaleChange = onLocaleChange(() => {
    if (!hasTray()) return;
    try {
      configureTray(undefined, environment.platform, handlers);
    } catch (error) {
      void runPromise(logWarning("failed to refresh the tray menu for locale change", { error }));
    }
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribeLocaleChange();
    }).pipe(Effect.andThen(Ref.set(state.closeToTray, false))),
  );

  const applyEnabled = Effect.gen(function* () {
    if (environment.platform === "darwin") return;
    const iconPaths = yield* assets.iconPaths;
    // The window may not have added the tray icon yet; this adds it, or reuses the one it added.
    yield* Effect.sync(() =>
      configureTray(
        Option.getOrUndefined(environment.platform === "win32" ? iconPaths.ico : iconPaths.png),
        environment.platform,
        handlers,
      ),
    );
    // Without a tray icon, window close keeps its normal quit behavior.
    if (!hasTray()) {
      yield* logWarning("no tray icon image is available; close to tray stays off");
      return;
    }
    yield* Ref.set(state.closeToTray, true);
  }).pipe(
    Effect.catchCause((cause) =>
      Ref.set(state.closeToTray, false).pipe(
        Effect.andThen(logWarning("failed to configure the system tray", { cause })),
      ),
    ),
  );

  const applyDisabled = Effect.gen(function* () {
    if (!(yield* Ref.get(state.closeToTray))) return;
    // The tray icon itself stays: it still shows the running agents.
    yield* Ref.set(state.closeToTray, false);
    const mainWindow = yield* electronWindow.currentMainOrFirst;
    if (
      Option.isSome(mainWindow) &&
      !mainWindow.value.isDestroyed() &&
      !mainWindow.value.isVisible()
    ) {
      yield* desktopWindow.activate.pipe(
        Effect.catchCause((cause) =>
          logWarning("failed to reveal the hidden desktop window", { cause }),
        ),
      );
    }
  });

  return DesktopTray.of({
    initialize: clientSettings.get.pipe(
      Effect.flatMap((stored) =>
        Option.isSome(stored) && stored.value.keepRunningInTray ? applyEnabled : Effect.void,
      ),
      // Covers the read too, so a toggle made meanwhile is applied after it, not overwritten.
      configureMutex.withPermits(1),
      Effect.catch((error) =>
        logWarning("could not read client settings for the tray toggle", {
          message: error.message,
        }),
      ),
      Effect.withSpan("desktop.tray.initialize"),
    ),
    configure: Effect.fn("desktop.tray.configure")(function* (enabled) {
      yield* configureMutex
        .withPermits(1)(enabled ? applyEnabled : applyDisabled)
        .pipe(
          Effect.catchCause((cause) => logWarning("failed to update the system tray", { cause })),
        );
    }),
  });
});

export const layer = Layer.effect(DesktopTray, make);
