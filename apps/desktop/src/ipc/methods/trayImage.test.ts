import * as NodeZlib from "node:zlib";

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { TrayImage, fitsTray, recolorForLightTaskbar } from "./trayImage.ts";

/** A valid 1-bit PNG, all black: its size in bytes says nothing about its size in pixels. */
function png(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(body.length + 8);
    frame.writeUInt32BE(data.length);
    body.copy(frame, 4);
    frame.writeUInt32BE(NodeZlib.crc32(body), body.length + 4);
    return frame;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  const rows = NodeZlib.deflateSync(Buffer.alloc(height * (1 + Math.ceil(width / 8))), {
    level: 9,
  });
  const file = Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", rows),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${file.toString("base64")}`;
}

const decode = Schema.decodeUnknownSync(TrayImage);

describe("TrayImage payload", () => {
  it("accepts a small PNG data URL", () => {
    expect(decode({ image: "data:image/png;base64,aGVsbG8=" })).toEqual({
      image: "data:image/png;base64,aGVsbG8=",
    });
  });

  it("accepts null, which restores the app icon", () => {
    expect(decode({ image: null })).toEqual({ image: null });
  });

  it("rejects anything that is not a small PNG data URL", () => {
    for (const image of [
      "https://example.com/icon.png",
      "data:image/jpeg;base64,aGVsbG8=",
      `data:image/png;base64,${"a".repeat(16_384)}`,
      "",
    ]) {
      expect(() => decode({ image })).toThrow();
    }
  });
});

describe("fitsTray", () => {
  it("refuses a PNG that is small in bytes and huge in pixels", () => {
    const huge = png(9000, 9000);
    // The payload check lets it through: it is under the length limit.
    expect(decode({ image: huge })).toEqual({ image: huge });
    expect(fitsTray(huge)).toBe(false);
    expect(fitsTray(png(32, 65))).toBe(false);
    expect(fitsTray("data:image/png;base64,aGVsbG8=")).toBe(false);
    // Not a PNG, so the two numbers are not its size.
    expect(fitsTray(`data:image/png;base64,${Buffer.alloc(24).toString("base64")}`)).toBe(false);
  });

  it("accepts the 32 px image the renderer draws, and up to 64 px", () => {
    expect(fitsTray(png(32, 32))).toBe(true);
    expect(fitsTray(png(64, 64))).toBe(true);
  });
});

describe("recolorForLightTaskbar", () => {
  it("turns white pixels black and keeps colour and alpha", () => {
    const out = recolorForLightTaskbar(
      Buffer.from([255, 255, 255, 255, 36, 165, 245, 255, 255, 255, 255, 77]),
    );
    expect([...out]).toEqual([0, 0, 0, 255, 36, 165, 245, 255, 0, 0, 0, 77]);
  });
});
