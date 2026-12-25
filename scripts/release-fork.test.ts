import { describe, expect, it } from "vite-plus/test";

import { betaTag, betaVersion, nextVersion, releaseTitles, shellQuote } from "./release-fork.ts";

describe("nextVersion", () => {
  it("is null with nothing new", () => {
    expect(nextVersion("1.0.0", [])).toBeNull();
  });

  it("bumps the patch for fixes", () => {
    expect(nextVersion("1.0.0", ["fix(web): x"])).toBe("1.0.1");
  });

  it("bumps the minor for any feature", () => {
    expect(nextVersion("1.0.3", ["fix: a", "feat(web): b"])).toBe("1.1.0");
  });

  it("ignores its own release commits", () => {
    expect(nextVersion("1.1.0", ["chore(release): v1.1.0"])).toBeNull();
  });
});

describe("betaVersion", () => {
  it("starts at 1 and continues past tags already used that day", () => {
    expect(betaVersion("1.4.0", "20261216", [])).toBe("1.4.0-nightly.20261216.1");
    expect(
      betaVersion("1.4.0", "20261216", [
        "v1.4.0-nightly.20261216.1",
        "v1.4.0-nightly.20261216.2",
        "v1.4.0-nightly.20261215.9",
        "",
      ]),
    ).toBe("1.4.0-nightly.20261216.3");
  });

  it("uses a tag stable releases never match", () => {
    expect(betaTag("1.4.0-nightly.20261216.1")).toBe("v1.4.0-nightly.20261216.1");
    expect(betaTag("1.4.0-nightly.20261216.1").startsWith("biscuit-v")).toBe(false);
  });
});

describe("releaseTitles", () => {
  it("uses the PR title for a merge commit, so a merged feature bumps the minor", () => {
    const log =
      "Merge pull request #13 from owner/feat/x\x1ffeat(web): drop the chip\n\nBody\n\x1e\n" +
      "fix: plain commit\x1f\x1e\n" +
      "Merge upstream T3 Code into Biscuit\x1f\x1e\n";
    const titles = releaseTitles(log);
    expect(titles).toEqual([
      "feat(web): drop the chip (#13)",
      "fix: plain commit",
      "Merge upstream T3 Code into Biscuit",
    ]);
    expect(nextVersion("1.5.5", titles)).toBe("1.6.0");
  });
});

describe("shellQuote", () => {
  it("keeps a shell from splitting or running what a retry command names", () => {
    expect(["--notes-file", "biscuit-v1.4.0"].map(shellQuote)).toEqual([
      "--notes-file",
      "biscuit-v1.4.0",
    ]);
    expect(shellQuote("E:\\The Arc\\release\\Biscuit-Code-1.4.0-x64.exe")).toBe(
      "'E:\\The Arc\\release\\Biscuit-Code-1.4.0-x64.exe'",
    );
    expect(shellQuote("Biscuit Code v1.4.0 `id` $(id)")).toBe("'Biscuit Code v1.4.0 `id` $(id)'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});
