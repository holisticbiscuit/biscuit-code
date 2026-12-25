import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIpc from "../DesktopIpc.ts";
import { SET_TRAY_IMAGE_CHANNEL } from "../channels.ts";
import { setTrayImage } from "../../window/DesktopTray.ts";

export const TrayImage = Schema.Struct({
  image: Schema.NullOr(
    Schema.String.check(
      Schema.isMaxLength(16_384),
      Schema.isPattern(/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i),
    ),
  ),
});

const MAX_TRAY_PIXELS = 64;

/** A few kilobytes of PNG can decode to hundreds of megabytes, so the header is read first. */
export function fitsTray(image: string): boolean {
  // The first 24 bytes of every PNG: signature, header length and tag, then width and height.
  const header = Buffer.from(image.slice(image.indexOf(",") + 1).slice(0, 32), "base64");
  return (
    header.length === 24 &&
    header.toString("latin1", 0, 16) === "\x89PNG\r\n\x1a\n\0\0\0\rIHDR" &&
    header.readUInt32BE(16) <= MAX_TRAY_PIXELS &&
    header.readUInt32BE(20) <= MAX_TRAY_PIXELS
  );
}

const GREY_TOLERANCE = 8;

/** The renderer draws white; grey pixels go black for a light taskbar, coloured ones stay. */
export function recolorForLightTaskbar(bitmap: Buffer): Buffer {
  const out = Buffer.from(bitmap);
  for (let index = 0; index + 3 < out.length; index += 4) {
    const blue = out[index]!;
    const green = out[index + 1]!;
    const red = out[index + 2]!;
    if (Math.abs(red - green) <= GREY_TOLERANCE && Math.abs(green - blue) <= GREY_TOLERANCE) {
      out[index] = out[index + 1] = out[index + 2] = 0;
    }
  }
  return out;
}

// The renderer sends 32 px; scaleFactor 2 makes it a 16 px icon that stays sharp on hi-DPI.
function applyTrayImage(image: string | null): void {
  if (image === null) {
    setTrayImage(null);
    return;
  }
  if (!fitsTray(image)) return;
  try {
    const source = Electron.nativeImage.createFromDataURL(image);
    if (source.isEmpty()) return;
    const { width, height } = source.getSize();
    const bitmap = source.toBitmap();
    const icon = Electron.nativeImage.createFromBitmap(
      Electron.nativeTheme.shouldUseDarkColorsForSystemIntegratedUI
        ? bitmap
        : recolorForLightTaskbar(bitmap),
      { width, height, scaleFactor: 2 },
    );
    if (!icon.isEmpty()) setTrayImage(icon);
  } catch (error) {
    Effect.runSync(Effect.logWarning("Could not update tray image", error));
  }
}

export const installTrayImage = Effect.fn("desktop.ipc.installTrayImage")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  let latest: string | null = null;
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SET_TRAY_IMAGE_CHANNEL,
      payload: TrayImage,
      result: Schema.Void,
      handler: ({ image }) =>
        Effect.sync(() => {
          latest = image;
          applyTrayImage(image);
        }),
    }),
  );
  const onThemeChange = () => {
    if (latest !== null) applyTrayImage(latest);
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => Electron.nativeTheme.on("updated", onThemeChange)),
    () => Effect.sync(() => Electron.nativeTheme.removeListener("updated", onThemeChange)),
  );
});
