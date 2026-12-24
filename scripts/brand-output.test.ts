// oxlint-disable effecttsgo/node-builtin-import -- Reads the real catalogs and build script.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { makeBrander, planApp, readCatalogs, renameKeys, type Target } from "./brand-output.ts";

const root = NodePath.resolve(import.meta.dirname, "..");

describe("makeBrander", () => {
  // Text as the bundler writes it, because that is what gets renamed.
  it.each<[Target, string, string]>([
    [
      "server",
      "x?`T3 Code restarted and stopped background work`:1",
      "x?`Biscuit Code restarted and stopped background work`:1",
    ],
    ["server", 'client_name:"T3 Code"', 'client_name:"Biscuit Code"'],
    [
      "server",
      "Sign in to T3 Connect, then restart T3 Code",
      "Sign in to T3 Connect, then restart Biscuit Code",
    ],
    ["client", "`Searched T3 tools ${n} times`", "`Searched Biscuit tools ${n} times`"],
    ["client", "T3 Codes bakgrundstjänst", "Biscuit Codes bakgrundstjänst"],
  ])("%s: %s", (target, text, renamed) => {
    expect(makeBrander(target)(text)).toBe(renamed);
  });

  // Renaming one of these breaks a match with saved data or another program, or is untrue.
  it.each<[Target, string]>([
    ["server", "clientName=`T3 Code`,"],
    ["server", "label.startsWith(`T3 Code \\u00B7 `)"],
    ["server", "title===`T3 Code (background compaction)`"],
    ["server", "acts as the calling T3 thread"],
    ["client", "`T3 Code link`"],
    ["client", "Written by T3 Code: runs the desktop app's bundled t3 CLI."],
    ["client", '["T3 Code (Alpha)","t3code"]'],
    ["client", "Unofficial fork of T3 Code. Not affiliated with T3 Tools, Inc."],
    ["client", "Use T3 Code on your phone"],
    ["client", "Link T3 Chat"],
  ])("%s keeps: %s", (target, text) => {
    expect(makeBrander(target)(text)).toBe(text);
  });
});

describe("translations", () => {
  it.each(["web", "desktop"] as const)("%s keeps finding them after the rename", (app) => {
    const plan = planApp(root, app);
    const english = readCatalogs(root, app).en!;
    const brand = makeBrander("client");
    // Formatted messages (`<T>`, or with a context) carry their key in the web build.
    const plain = Object.entries(english).filter(
      ([, message]) => typeof message === "string" && brand(message) !== message,
    );
    const found = plain.filter(([key]) => plan.keys.has(key)).length;
    expect(plain.length).toBeGreaterThan(10);
    expect(found / plain.length).toBeGreaterThan(app === "desktop" ? 0.99 : 0.5);
    expect(new Set(plan.keys.values()).size).toBe(plan.keys.size);
    // A key that stays the same means a text inside the message, such as a plural, was missed.
    expect([...plan.keys].filter(([key, next]) => key === next)).toEqual([]);
  });

  it("keeps the unofficial fork notice in every language", () => {
    const { keep } = planApp(root, "web");
    const brand = makeBrander("client", keep);
    const catalogs = readCatalogs(root, "web");
    const key = Object.entries(catalogs.en!).find(
      ([, message]) => typeof message === "string" && message.startsWith("Unofficial fork"),
    )![0];
    for (const catalog of Object.values(catalogs)) {
      const notice = catalog[key];
      if (typeof notice === "string") expect(brand(notice)).toBe(notice);
    }
  });

  it("writes a new key as valid source, quoted or not", () => {
    const keys = new Map([["d2e48075c05360e5", "1111111111111111"]]);
    expect(renameKeys("{d2e48075c05360e5:a,$_hash:`d2e48075c05360e5`}", keys)).toBe(
      '{"1111111111111111":a,$_hash:`1111111111111111`}',
    );
  });
});

it("the installer build renames, and the release checks it", () => {
  const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
  expect(read("scripts/build-desktop-artifact.ts")).toContain("brandOutput(repoRoot");
  expect(read("scripts/release-fork.ts")).toContain('"scripts/brand-output.ts", "--check"');
});
