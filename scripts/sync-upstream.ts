#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot maintenance command; synchronous Node APIs keep it small.
// Merges upstream T3 Code into this fork inside a sibling git worktree, so the checkout you are
// working in is never touched. Only generated i18n catalog conflicts are resolved automatically.
// Usage: node scripts/sync-upstream.ts [--dry-run (also previews fork files upstream touches)] [--push] [--release (also pushes)]
//   --resolve keeps a merge with real conflicts (exit 2) for an agent to edit; --continue finishes it.
//   --dropped "<path> <reason>" (repeatable) accepts that upstream's code replaces the fork's there.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describeLost, DROPPED_TRAILER, droppedFiles, findLost } from "./fork-guard.ts";

const UPSTREAM = "upstream/main";
const TRAILER = "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>";
const CATALOG = /^(apps\/(?:web|mobile|desktop))\/src\/i18n\/translations\/[^/]+\.json$/;
const OWNING_PACKAGE = /^((?:apps|packages)\/[^/]+)\//;

type Catalog = Record<string, string>;

export function classifyConflicts(paths: ReadonlyArray<string>) {
  return {
    auto: paths.filter((path) => CATALOG.test(path)),
    manual: paths.filter((path) => !CATALOG.test(path)),
  };
}

// `git merge-tree --write-tree --name-only`: the tree id, then the conflicted paths up to a blank line.
// Fork-changed files that incoming upstream commits also touch, with the commits that touch them.
export function overlap(
  forkFiles: ReadonlyArray<string>,
  upstreamCommits: ReadonlyArray<{ commit: string; files: ReadonlyArray<string> }>,
) {
  const forked = new Set(forkFiles);
  const byFile = new Map<string, string[]>();
  for (const { commit, files } of upstreamCommits) {
    for (const file of files) {
      if (forked.has(file)) byFile.set(file, [...(byFile.get(file) ?? []), commit]);
    }
  }
  return [...byFile]
    .map(([file, commits]) => ({ file, commits }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

// `git log --name-only --format=%h%x09%s`: a "<hash>\t<subject>" line, then that commit's files.
export function parseUpstreamLog(stdout: string) {
  const commits: { commit: string; files: string[] }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.includes("\t")) commits.push({ commit: line.replace("\t", " "), files: [] });
    else if (line && commits.length > 0) commits.at(-1)!.files.push(line);
  }
  return commits;
}

export function parseMergeTreePaths(stdout: string): string[] {
  const [, ...rest] = stdout.split(/\r?\n/);
  const end = rest.indexOf("");
  return (end === -1 ? rest : rest.slice(0, end)).filter(Boolean);
}

// Takes the freshly generated catalog and puts back the fork's own translations: keys that upstream
// has no value for and that the fork actually translated (its value differs from its English).
export function restoreTranslations(input: {
  head: Catalog;
  upstream: Catalog;
  headEn: Catalog;
  generated: Catalog;
}): Catalog {
  const restored = { ...input.generated };
  for (const [key, value] of Object.entries(input.head)) {
    if (key in input.upstream || !(key in restored) || value === input.headEn[key]) continue;
    restored[key] = value;
  }
  return restored;
}

// One entry per package and test project: tests run from the package that owns them.
export function planTests(files: ReadonlyArray<string>) {
  const plans = new Map<string, { cwd: string; browser: boolean; files: string[] }>();
  for (const file of files.filter((name) => /\.test\.tsx?$/.test(name))) {
    const cwd = OWNING_PACKAGE.exec(file)?.[1] ?? ".";
    const browser = file.endsWith(".browser.test.tsx");
    const plan = plans.get(`${cwd}|${browser}`) ?? { cwd, browser, files: [] };
    plan.files.push(cwd === "." ? file : file.slice(cwd.length + 1));
    plans.set(`${cwd}|${browser}`, plan);
  }
  return [...plans.values()].map((plan) => ({
    cwd: plan.cwd,
    args: ["test", "run", ...(plan.browser ? ["--project", "browser"] : []), ...plan.files],
  }));
}

// Failed tests in a vitest JSON report as `<path from the repo root>::<full name>`; a suite that
// failed to load counts as one failure for its file.
export function parseFailures(report: string, treeRoot: string): Set<string> {
  const failed = new Set<string>();
  const parsed: {
    testResults: {
      name: string;
      status: string;
      assertionResults: { fullName: string; status: string }[];
    }[];
  } = JSON.parse(report);
  for (const file of parsed.testResults) {
    const name = NodePath.relative(treeRoot, file.name).replaceAll("\\", "/");
    const tests = file.assertionResults.filter((test) => test.status === "failed");
    if (file.status === "failed" && tests.length === 0) failed.add(`${name}::<suite>`);
    for (const test of tests) failed.add(`${name}::${test.fullName}`);
  }
  return failed;
}

export const newFailures = (before: ReadonlySet<string>, after: ReadonlySet<string>) =>
  [...after].filter((test) => !before.has(test));

const root = NodePath.resolve(import.meta.dirname, "..");

function spawn(command: string, args: ReadonlyArray<string>, cwd: string, capture: boolean) {
  return NodeChildProcess.spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function git(args: ReadonlyArray<string>, cwd = root): string {
  const result = spawn("git", args, cwd, true);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${result.status})`);
  return result.stdout.trim();
}

function run(command: string, args: ReadonlyArray<string>, cwd: string) {
  const result = spawn(command, args, cwd, false);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status})`);
  }
}

// Runs the planned tests and returns the failing ones; vitest exits nonzero on failures, so only a
// missing report counts as a crash.
function runTests(files: ReadonlyArray<string>, tree: string): Set<string> {
  const failed = new Set<string>();
  for (const { cwd, args } of planTests(files)) {
    const report = NodePath.join(NodeOS.tmpdir(), `sync-upstream-${process.pid}.json`);
    NodeFS.rmSync(report, { force: true });
    spawn(
      "vp",
      [...args, "--reporter=json", `--outputFile=${report}`],
      NodePath.join(tree, cwd),
      false,
    );
    if (!NodeFS.existsSync(report))
      throw new Error(`vp ${args.join(" ")} (${cwd}) wrote no report`);
    for (const test of parseFailures(NodeFS.readFileSync(report, "utf8"), tree)) failed.add(test);
  }
  return failed;
}

function worktrees() {
  return git(["worktree", "list", "--porcelain"])
    .split(/\r?\n\r?\n/)
    .map((block) => ({
      path: /^worktree (.+)$/m.exec(block)?.[1] ?? "",
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1],
    }));
}

const samePath = (a: string, b: string) =>
  NodePath.resolve(a).toLowerCase() === NodePath.resolve(b).toLowerCase();

function readCatalog(ref: string, file: string): Catalog {
  const result = spawn("git", ["show", `${ref}:${file}`], root, true);
  return result.status === 0 ? JSON.parse(result.stdout) : {};
}

function predictConflicts(startCommit: string) {
  const result = spawn(
    "git",
    ["merge-tree", "--write-tree", "--name-only", startCommit, UPSTREAM],
    root,
    true,
  );
  if (result.status !== 0 && result.status !== 1) throw new Error("git merge-tree failed");
  return classifyConflicts(result.status === 1 ? parseMergeTreePaths(result.stdout) : []);
}

// Every file the fork changed since it last matched upstream: the merge-base diff of `head`.
export function forkChangedFiles(head = "HEAD"): string[] {
  const mergeBase = git(["merge-base", head, UPSTREAM]);
  return git(["diff", "--name-only", mergeBase, head]).split("\n").filter(Boolean);
}

function dryRun(startCommit: string, count: number) {
  const { auto, manual } = predictConflicts(startCommit);
  console.log(`${count} upstream commits would merge.`);
  if (auto.length > 0) console.log(`Auto-resolvable catalog conflicts:\n  ${auto.join("\n  ")}`);
  if (manual.length > 0) console.log(`Conflicts needing a human:\n  ${manual.join("\n  ")}`);
  if (manual.length === 0) console.log("No manual conflicts.");
  const forkFiles = forkChangedFiles(startCommit);
  const upstreamLog = git([
    "log",
    "--name-only",
    "--format=%h%x09%s",
    `${startCommit}..${UPSTREAM}`,
  ]);
  const hard = new Set(manual);
  const touched = overlap(forkFiles, parseUpstreamLog(upstreamLog)).filter(
    ({ file }) => !CATALOG.test(file),
  );
  if (touched.length > 0) {
    console.log(
      "\nFork-changed files upstream also touches (CONFLICT = needs a human, review = merges cleanly):",
    );
    for (const { file, commits } of touched) {
      console.log(
        `  ${hard.has(file) ? "CONFLICT" : "review  "} ${file}\n      ${commits.join("\n      ")}`,
      );
    }
  }
  process.exitCode = manual.length > 0 ? 1 : 0;
}

// Kept in the sync worktree's git dir by --resolve, so --continue can finish that merge.
const STATE_FILE = "biscuit-sync-upstream.json";

interface SyncState {
  readonly startCommit: string;
  readonly branch: string;
  readonly tempBranch: string;
  readonly count: number;
  readonly forkTests: ReadonlyArray<string>;
  readonly baseline: ReadonlyArray<string>;
  readonly auto: ReadonlyArray<string>;
  readonly manual: ReadonlyArray<string>;
}

/** 1-based lines that still hold a git conflict marker. */
export function conflictMarkerLines(text: string): number[] {
  return text
    .split(/\r?\n/)
    .flatMap((line, index) => (/^(?:<{7}|>{7})(?: |$)|^={7}$/.test(line) ? [index + 1] : []));
}

const syncTree = () => NodePath.join(NodePath.dirname(root), `${NodePath.basename(root)}-sync`);
const statePath = (tree: string) =>
  NodePath.resolve(tree, git(["rev-parse", "--git-dir"], tree), STATE_FILE);

function removeSyncTree(tree: string) {
  if (worktrees().some((entry) => samePath(entry.path, tree))) {
    git(["worktree", "remove", "--force", tree]);
  }
  // Windows can leave files behind (locked node_modules); the path is ours, so clear it.
  NodeFS.rmSync(tree, { recursive: true, force: true });
}

/** The `--dropped "<path> <reason>"` flags as trailers for the merge commit. */
export function droppedTrailers(argv: ReadonlyArray<string>): string[] {
  return argv.flatMap((flag, index) => {
    if (flag !== "--dropped") return [];
    const trailer = `${DROPPED_TRAILER}: ${argv[index + 1] ?? ""}`;
    if (droppedFiles(trailer).size === 0) throw new Error('Use --dropped "<path> <reason>".');
    return [trailer];
  });
}

function makeStep(tree: string, tempBranch: string) {
  return (name: string, fn: () => void) => {
    console.log(`\n== ${name}`);
    try {
      fn();
    } catch (error) {
      console.error(`\nStep failed: ${name}\n${error instanceof Error ? error.message : error}`);
      console.error(`Worktree kept for inspection: ${tree} (branch ${tempBranch})`);
      process.exit(1);
    }
  };
}

function main() {
  const flags = new Set(process.argv.slice(2));
  // The release publishes what was pushed, so --release pushes too.
  const push = flags.has("--push") || flags.has("--release");
  if (flags.has("--continue")) return continueSync(flags, push);

  git(["fetch", "upstream", "main"]);
  const count = Number(git(["rev-list", "--count", `HEAD..${UPSTREAM}`]));
  if (count === 0) {
    console.log("Up to date with upstream.");
    return;
  }
  const startCommit = git(["rev-parse", "HEAD"]);
  const branch = git(["symbolic-ref", "--short", "HEAD"]);
  if (flags.has("--dry-run")) return dryRun(startCommit, count);

  const resolve = flags.has("--resolve");
  // Fail before the slow install and baseline when a human is needed anyway.
  const predicted = predictConflicts(startCommit).manual;
  if (predicted.length > 0 && !resolve) {
    console.error(`Conflicts that need a human:\n  ${predicted.join("\n  ")}`);
    process.exit(1);
  }

  const tree = syncTree();
  const tempBranch = `sync-upstream/${process.hrtime.bigint()}`;
  git(["worktree", "prune"]);
  removeSyncTree(tree);
  if (NodeFS.existsSync(tree))
    throw new Error(`${tree} exists but is not a git worktree; remove it first.`);
  git(["worktree", "add", "-b", tempBranch, tree, startCommit]);
  const step = makeStep(tree, tempBranch);

  const mergeBase = git(["merge-base", startCommit, UPSTREAM]);
  const forkTests = git(["diff", "--name-only", "--diff-filter=AM", mergeBase, startCommit])
    .split("\n")
    .filter((file) => NodeFS.existsSync(NodePath.join(tree, file)));
  step("vp i", () => run("vp", ["i"], tree));
  let baseline = new Set<string>();
  step("fork tests before the merge (baseline)", () => {
    baseline = runTests(forkTests, tree);
  });
  if (baseline.size > 0) {
    console.warn(
      `\nWarning: ${baseline.size} tests already fail before the merge:\n  ${[...baseline].join("\n  ")}`,
    );
  }

  const merge = spawn("git", ["merge", "--no-commit", "--no-ff", UPSTREAM], tree, true);
  if (merge.status !== 0 && merge.status !== 1) throw new Error("git merge failed");
  const conflicts = git(["diff", "--name-only", "--diff-filter=U"], tree)
    .split("\n")
    .filter(Boolean);
  const { auto, manual } = classifyConflicts(conflicts);
  const state: SyncState = {
    startCommit,
    branch,
    tempBranch,
    count,
    forkTests,
    baseline: [...baseline],
    auto,
    manual,
  };
  // A clean merge can still fail a later step, which --continue then picks up.
  NodeFS.writeFileSync(statePath(tree), JSON.stringify(state, null, 2));
  if (manual.length > 0 && resolve) {
    const rerun = flags.has("--release") ? " --release" : push ? " --push" : "";
    console.error(
      `Conflicts to resolve in ${tree}:\n  ${manual.join("\n  ")}\n` +
        `Edit each file to keep both upstream's change and the fork's (FORK.md says why the fork ` +
        `changed it), then finish with:\n  node scripts/sync-upstream.ts --continue${rerun}`,
    );
    process.exit(2);
  }
  if (manual.length > 0) {
    git(["merge", "--abort"], tree);
    removeSyncTree(tree);
    git(["branch", "-D", tempBranch]);
    console.error(`Conflicts that need a human:\n  ${manual.join("\n  ")}`);
    process.exit(1);
  }
  finish(tree, state, flags, push);
}

/** Finishes a merge that --resolve kept, once its conflicted files have been edited. */
function continueSync(flags: ReadonlySet<string>, push: boolean) {
  const tree = syncTree();
  const path = NodeFS.existsSync(tree) ? statePath(tree) : null;
  if (path === null || !NodeFS.existsSync(path)) {
    throw new Error(`No merge kept by --resolve in ${tree}.`);
  }
  const state: SyncState = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  const unresolved = state.manual.flatMap((file) => {
    const full = NodePath.join(tree, file);
    if (!NodeFS.existsSync(full)) return [];
    const lines = conflictMarkerLines(NodeFS.readFileSync(full, "utf8"));
    return lines.length > 0 ? [`${file}: line ${lines.join(", ")}`] : [];
  });
  if (unresolved.length > 0) {
    throw new Error(`Conflict markers remain:\n  ${unresolved.join("\n  ")}`);
  }
  // -A also stages a conflict resolved by deleting the file. An earlier try may have staged that
  // already, and git refuses a path that is in neither the tree nor the index.
  const stageable = state.manual.filter(
    (file) =>
      NodeFS.existsSync(NodePath.join(tree, file)) || git(["ls-files", "--", file], tree) !== "",
  );
  if (stageable.length > 0) git(["add", "-A", "--", ...stageable], tree);
  const left = git(["diff", "--name-only", "--diff-filter=U"], tree)
    .split("\n")
    .filter((file) => file !== "" && !state.auto.includes(file));
  if (left.length > 0) throw new Error(`Still unmerged:\n  ${left.join("\n  ")}`);
  finish(tree, state, flags, push);
}

function finish(tree: string, state: SyncState, flags: ReadonlySet<string>, push: boolean) {
  const { startCommit, branch, tempBranch, count, forkTests } = state;
  const baseline = new Set(state.baseline);
  const step = makeStep(tree, tempBranch);
  // A rerun of --continue finds catalogs it already resolved.
  const unmerged = new Set(git(["diff", "--name-only", "--diff-filter=U"], tree).split("\n"));
  const auto = state.auto.filter((file) => unmerged.has(file));
  const apps = [...new Set(state.auto.map((path) => CATALOG.exec(path)![1]!))];
  const fromHead = new Map(
    apps.flatMap((app) => {
      const dir = `${app}/src/i18n/translations`;
      return git(["ls-tree", "--name-only", `${startCommit}:${dir}`])
        .split("\n")
        .map((name) => {
          return [`${dir}/${name}`, readCatalog(startCommit, `${dir}/${name}`)] as const;
        });
    }),
  );
  if (auto.length > 0) git(["checkout", "--theirs", "--", ...auto], tree);
  const dropped = droppedTrailers(process.argv);
  // Before the slow steps. The pre-push hook checks the finished merge again.
  step("fork changes kept", () => {
    git(["add", "-A"], tree);
    const lost = findLost(
      {
        base: git(["merge-base", startCommit, UPSTREAM]),
        fork: startCommit,
        upstream: UPSTREAM,
        result: git(["write-tree"], tree),
      },
      tree,
    ).filter(({ file }) => !droppedFiles(dropped.join("\n")).has(file));
    if (lost.length > 0)
      throw new Error(
        `${describeLost(lost)}\nThen run --continue again. Where upstream really replaces the ` +
          `fork's code, add for each file:\n  --dropped "<path> <reason>"`,
      );
  });
  step("vp i", () => run("vp", ["i"], tree));
  for (const app of apps) {
    step(`i18n catalogs: ${app}`, () => {
      run("vp", ["run", "i18n:generate"], NodePath.join(tree, app));
      const dir = `${app}/src/i18n/translations`;
      const headEn = fromHead.get(`${dir}/en.json`) ?? {};
      for (const file of fromHead.keys()) {
        if (!file.startsWith(`${dir}/`) || file.endsWith("/en.json")) continue;
        const path = NodePath.join(tree, file);
        const restored = restoreTranslations({
          head: fromHead.get(file)!,
          upstream: readCatalog(UPSTREAM, file),
          headEn,
          generated: JSON.parse(NodeFS.readFileSync(path, "utf8")),
        });
        NodeFS.writeFileSync(path, `${JSON.stringify(restored, null, 2)}\n`);
      }
      run("vp", ["fmt", dir], tree);
    });
  }
  if (auto.length > 0)
    git(["add", "--", ...apps.map((app) => `${app}/src/i18n/translations`)], tree);
  step("vp run i18n:check", () => run("vp", ["run", "i18n:check"], tree));
  step("vp run check", () => run("vp", ["run", "check"], tree));

  step("fork tests after the merge", () => {
    const broken = newFailures(
      baseline,
      runTests(
        forkTests.filter((file) => NodeFS.existsSync(NodePath.join(tree, file))),
        tree,
      ),
    );
    if (broken.length > 0)
      throw new Error(`Tests that passed before the merge now fail:\n  ${broken.join("\n  ")}`);
  });

  git(["add", "-A"], tree);
  // A rerun after the push or the release failed finds the merge already committed.
  if (spawn("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], tree, true).status === 0)
    git(
      [
        "commit",
        "-m",
        `chore: merge upstream T3 Code (${count} commits)`,
        "-m",
        [...dropped, TRAILER].join("\n"),
      ],
      tree,
    );

  if (push)
    step(`git push origin ${tempBranch}:main`, () =>
      git(["push", "origin", `${tempBranch}:main`], tree),
    );
  if (flags.has("--release"))
    step("release", () => run(process.execPath, ["scripts/release-fork.ts"], tree));

  const merged = git(["rev-parse", "HEAD"], tree);
  removeSyncTree(tree);
  const checkedOut = worktrees().some((entry) => entry.branch === branch);
  if (checkedOut) {
    console.log(
      `\nMerged. Your checkout has ${branch} checked out; bring it in with:\n  git merge --ff-only ${tempBranch}`,
    );
    return;
  }
  // Fails if the branch moved since the sync started, which leaves the merge on the temp branch.
  const moved = spawn(
    "git",
    ["update-ref", `refs/heads/${branch}`, merged, startCommit],
    root,
    true,
  );
  if (moved.status === 0) {
    git(["branch", "-D", tempBranch]);
    console.log(`\nMerged. ${branch} now at ${merged.slice(0, 10)}.`);
  } else {
    console.log(`\nMerged, but ${branch} moved meanwhile. The merge is on ${tempBranch}.`);
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
