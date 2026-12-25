// oxlint-disable effecttsgo/node-builtin-import -- Compares the commits of temporary repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { checkMerge, droppedFiles, findLost, lostLines, pushedRanges } from "./fork-guard.ts";
import { droppedTrailers } from "./sync-upstream.ts";

const CONFIG = [
  "user.name=Test",
  "user.email=test@example.com",
  "commit.gpgsign=false",
  "core.hooksPath=",
  "core.autocrlf=false",
].flatMap((setting) => ["-c", setting]);

function makeRepo() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-guard-"));
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", [...CONFIG, ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "--quiet", "-b", "main");
  return {
    root,
    git,
    /** Commits `files` as the whole tree (which also concludes a merge) and returns the commit. */
    commit: (files: Readonly<Record<string, string>>, message = "commit") => {
      for (const name of NodeFS.readdirSync(root)) {
        if (name !== ".git") NodeFS.rmSync(NodePath.join(root, name), { recursive: true });
      }
      for (const [file, text] of Object.entries(files)) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(root, file), text);
      }
      git("add", "-A");
      git("commit", "--quiet", "--allow-empty", "-m", message);
      return git("rev-parse", "HEAD");
    },
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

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

describe("findLost", () => {
  it("compares instructions for agents, but not user docs or the fork's own ledger", () => {
    using repo = makeRepo();
    const theirs = "File reports with gh api repos/pingdotgg/t3code/issues.\n";
    const ours = "File reports with gh api repos/holisticbiscuit/biscuit-code/issues.\n";
    const tree = (text: string) => ({
      ".github/triage/PLAYBOOK.md": text,
      "AGENTS.md": text,
      "FORK.md": text,
      "docs/user/faq.md": text,
      // The same sentence in a prompt must not hide that the instructions lost it.
      "apps/server/src/triage/prompt.txt": ours,
    });
    const base = repo.commit(tree(theirs));
    const fork = repo.commit(tree(ours));
    const lost = findLost({ base, fork, upstream: base, result: base }, repo.root);
    expect(lost.map(({ file }) => file)).toEqual([".github/triage/PLAYBOOK.md", "AGENTS.md"]);
  });

  it("does not take a twin of a lost line in another file for the line", () => {
    using repo = makeRepo();
    const row = "[WS_METHODS.projectsMemoryWrite]: AuthOrchestrationOperateScope,";
    const without = "export const scopes = {\n};\n";
    const twin = { "apps/server/src/auth/RpcAuthorization.ts": `  ${row}\n` };
    const permissions = "packages/contracts/src/clientRpcPermissions.ts";
    const base = repo.commit({ ...twin, [permissions]: without });
    const fork = repo.commit({ ...twin, [permissions]: `export const scopes = {\n  ${row}\n};\n` });
    expect(findLost({ base, fork, upstream: base, result: base }, repo.root)).toEqual([
      { file: permissions, lines: [row] },
    ]);
    const moved = repo.commit({
      ...twin,
      [permissions]: without,
      "packages/contracts/src/scopes.ts": `${row}\n`,
    });
    expect(findLost({ base, fork, upstream: base, result: moved }, repo.root)).toEqual([]);
    const deleted = repo.commit(twin);
    expect(findLost({ base, fork, upstream: base, result: deleted }, repo.root)).toEqual([
      { file: permissions, lines: [row] },
    ]);
  });

  it("does not miss a repeated line that upstream removed once and the fork added once", () => {
    using repo = makeRepo();
    const row = 'scope: "environment-defaults",';
    const file = "apps/web/src/settingsSearch.ts";
    const base = repo.commit({ [file]: `${row}\n` });
    const fork = repo.commit({ [file]: `${row}\n${row}\n` });
    const upstream = repo.commit({ [file]: "" });
    const result = repo.commit({ [file]: `${row}\n` });
    expect(findLost({ base, fork, upstream, result }, repo.root)).toEqual([]);
    expect(findLost({ base, fork, upstream, result: upstream }, repo.root)).toEqual([
      { file, lines: [row] },
    ]);
  });

  it("finds a moved line that starts with a parenthesis, and keeps what the fork removed", () => {
    using repo = makeRepo();
    const handler = "(thread) => openBiscuitWindow(thread),";
    const upstreams = "showUpstreamBanner(thread);\nconst handlers = [\n];\n";
    const base = repo.commit({ "apps/web/src/a.ts": upstreams });
    const fork = repo.commit({ "apps/web/src/a.ts": `const handlers = [\n  ${handler}\n];\n` });
    const result = repo.commit({
      "apps/web/src/a.ts": upstreams,
      "apps/web/src/b.ts": `    ${handler}\n`,
    });
    expect(findLost({ base, fork, upstream: base, result }, repo.root)).toEqual([
      { file: "apps/web/src/a.ts", lines: ["(removed by the fork) showUpstreamBanner(thread);"] },
    ]);
  });
});

describe("accepting a dropped change", () => {
  it("needs a path and a reason", () => {
    const [trailer] = droppedTrailers(["--dropped", "apps/web/a.ts upstream has its own now"]);
    expect([...droppedFiles(`Merge\n\n${trailer}\nCo-Authored-By: x`)]).toEqual(["apps/web/a.ts"]);
    expect(() => droppedTrailers(["--dropped", "apps/web/a.ts"])).toThrow();
  });
});

describe("a merge that lost a change and is already pushed", () => {
  const upstreams = "const shared = compute();\n";
  const forks = `${upstreams}openBiscuitWindow(thread);\n`;

  function lossyMerge(repo: ReturnType<typeof makeRepo>) {
    repo.commit({ "apps/web/src/a.ts": upstreams });
    repo.git("checkout", "--quiet", "-b", "theirs");
    const upstream = repo.commit({ "apps/web/src/a.ts": upstreams, "apps/web/src/new.ts": "" });
    repo.git("update-ref", "refs/remotes/upstream/main", upstream);
    repo.git("checkout", "--quiet", "main");
    repo.commit({ "apps/web/src/a.ts": forks });
    repo.git("merge", "--quiet", "--no-ff", "--no-commit", "-s", "ours", upstream);
    return repo.commit({ "apps/web/src/a.ts": upstreams, "apps/web/src/new.ts": "" }, "merge");
  }

  it("is accepted by a trailer in a later commit", () => {
    using repo = makeRepo();
    const merge = lossyMerge(repo);
    expect(checkMerge(merge, merge, repo.root)).toContain("openBiscuitWindow(thread);");
    const later = repo.commit(
      { "apps/web/src/a.ts": upstreams, "apps/web/src/new.ts": "" },
      "chore: note\n\nFork-Change-Dropped: apps/web/src/a.ts upstream opens the window itself",
    );
    expect(checkMerge(merge, later, repo.root)).toBeNull();
  });

  it("passes once a later commit puts the change back", () => {
    using repo = makeRepo();
    const merge = lossyMerge(repo);
    const unrelated = repo.commit({ "apps/web/src/a.ts": upstreams, "apps/web/src/new.ts": "x" });
    expect(checkMerge(merge, unrelated, repo.root)).toContain("openBiscuitWindow(thread);");
    const restored = repo.commit({ "apps/web/src/a.ts": forks, "apps/web/src/new.ts": "x" });
    expect(checkMerge(merge, restored, repo.root)).toBeNull();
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
