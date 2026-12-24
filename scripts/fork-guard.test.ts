import { describe, expect, it } from "vite-plus/test";

import { droppedFiles, lostLines, pushedRanges } from "./fork-guard.ts";
import { droppedTrailers } from "./sync-upstream.ts";

const base = ["const shared = compute();", "showUpstreamBanner(thread);", "import a from 'a';"];
const fork = ["const shared = compute();", "openBiscuitWindow(thread);", "import b from 'b';"];
const text = (lines: ReadonlyArray<string>) => lines.join("\n");

describe("lostLines", () => {
  it("is empty when the merge has the fork's change, wherever upstream moved it", () => {
    const result = [
      "function moved() {",
      "    openBiscuitWindow(thread);",
      "}",
      ...base.slice(0, 1),
    ];
    expect(
      lostLines({ base: text(base), fork: text(fork), upstream: text(base), result: text(result) }),
    ).toEqual([]);
  });

  it("names a line the fork added that is gone and one it removed that is back", () => {
    expect(
      lostLines({ base: text(base), fork: text(fork), upstream: text(base), result: text(base) }),
    ).toEqual(["openBiscuitWindow(thread);", "(removed by the fork) showUpstreamBanner(thread);"]);
  });

  it("names everything in a fork file the merge deleted", () => {
    expect(
      lostLines({ base: null, fork: "openBiscuitWindow(thread);", upstream: null, result: null }),
    ).toEqual(["openBiscuitWindow(thread);"]);
  });
});

describe("accepting a dropped change", () => {
  it("needs a path and a reason", () => {
    const [trailer] = droppedTrailers(["--dropped", "apps/web/a.ts upstream has its own now"]);
    expect([...droppedFiles(`Merge\n\n${trailer}\nCo-Authored-By: x`)]).toEqual(["apps/web/a.ts"]);
    expect(() => droppedTrailers(["--dropped", "apps/web/a.ts"])).toThrow();
  });
});

it("a push checks new commits only, and a deleted branch not at all", () => {
  const zero = "0".repeat(40);
  expect(
    pushedRanges(
      `refs/heads/main aaa refs/heads/main bbb\nrefs/heads/x ccc refs/heads/x ${zero}\n(delete) ${zero} refs/heads/y ddd\n`,
    ),
  ).toEqual([["bbb..aaa"], ["ccc", "--not", "--remotes=origin"]]);
});
