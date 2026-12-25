// oxlint-disable effecttsgo/node-builtin-import -- Reads the real catalogs and build script.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  makeBrander,
  planApp,
  planCatalogs,
  readCatalogs,
  renameKeys,
  type Target,
} from "./brand-output.ts";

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
    expect(plan.leftover).toEqual([]);
  });

  describe("that name the app in their own grammar", () => {
    const plan = planCatalogs(
      {
        en: {
          version: "Update T3 Code to a compatible version.",
          threads: [["status", "select", { done: "T3 threads created", other: "Creating" }]],
          tunnel: "Restart T3 Code, then open the T3 Connect tunnel.",
          phone: "Use T3 Code on your phone",
        },
        de: {
          version: "Aktualisiere auf eine kompatible T3-Code-Version.",
          threads: [["status", "select", { done: "T3-Threads erstellt", other: "Erstelle" }]],
          tunnel: "Starte T3 Code neu und öffne dann den T3-Connect-Tunnel.",
          phone: "Nutze die T3-Code-App auf deinem Handy",
        },
        fr: {
          threads: [["status", "select", { done: "Fils T3 créés", other: "Création" }]],
          tunnel: "Redémarrez T3 Code, puis ouvrez le tunnel T3 Connect.",
        },
        ko: { version: "D:\\t3 의 T3 Code 를 호환되는 T3 버전으로 업데이트하세요." },
        zh: { threads: [["status", "select", { done: "已创建 T3 会话", other: "正在创建" }]] },
      },
      () => "",
    );
    const brand = makeBrander("client", plan.keep, plan.translated);

    // Text as the bundlers write it: each text of a message is one string.
    it.each([
      [
        "a=`Aktualisiere auf eine kompatible T3-Code-Version.`,",
        "a=`Aktualisiere auf eine kompatible Biscuit-Code-Version.`,",
      ],
      ['{done: "T3-Threads erstellt"}', '{done: "Biscuit-Threads erstellt"}'],
      ["{done:`Fils T3 créés`}", "{done:`Fils Biscuit créés`}"],
      [
        "`D:\\\\t3 의 T3 Code 를 호환되는 T3 버전으로 업데이트하세요.`",
        "`D:\\\\t3 의 Biscuit Code 를 호환되는 Biscuit 버전으로 업데이트하세요.`",
      ],
      ["{done:`已创建 T3 会话`}", "{done:`已创建 Biscuit 会话`}"],
      // T3 Connect is upstream's service, also inside a compound.
      [
        "`Starte T3 Code neu und öffne dann den T3-Connect-Tunnel.`",
        "`Starte Biscuit Code neu und öffne dann den T3-Connect-Tunnel.`",
      ],
      [
        "`Redémarrez T3 Code, puis ouvrez le tunnel T3 Connect.`",
        "`Redémarrez Biscuit Code, puis ouvrez le tunnel T3 Connect.`",
      ],
    ])("renames %s", (built, renamed) => {
      expect(brand(built)).toBe(renamed);
      expect(brand(renamed)).toBe(renamed);
    });

    it("leaves a message whose English stays, and the same words in other text", () => {
      for (const built of [
        "`Nutze die T3-Code-App auf deinem Handy`",
        "`Alle T3-Threads erstellt`",
        'env.T3CODE_HOME??"Fils T3 créés ici"',
      ]) {
        expect(brand(built)).toBe(built);
      }
    });

    it("reports a translation that names T3 more often than its renamed English", () => {
      expect(plan.leftover).toEqual([]);
      const { leftover } = planCatalogs(
        {
          en: { a: "Sign in to T3 Connect to open T3 Code" },
          sv: { a: "T3 Connect krävs: logga in på T3 Connect för att öppna T3 Code" },
          de: { a: "Melde dich bei T3 Connect an, um T3 Code zu öffnen" },
        },
        () => "",
      );
      expect(leftover).toEqual([
        "sv a: T3 Connect krävs: logga in på T3 Connect för att öppna Biscuit Code",
      ]);
    });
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
