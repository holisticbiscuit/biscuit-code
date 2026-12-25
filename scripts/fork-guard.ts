#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot maintenance command; synchronous Node APIs keep it small.
// Fails when a merge of upstream T3 Code lost something this fork had changed, whoever made the
// merge and however. The sync script runs it on its merge, the pre-push hook on every merge being
// pushed, and the release on every merge since the last one.
// Usage: node scripts/fork-guard.ts <range> | --pre-push
// A change dropped on purpose needs a trailer in the merge commit's message, one for each file:
//   Fork-Change-Dropped: <path> <why upstream's version replaces it>
// Once the merge is pushed, a later commit carries the trailer, or puts the change back.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const UPSTREAM = "upstream/main";
export const DROPPED_TRAILER = "Fork-Change-Dropped";
// Tests run in the sync itself, catalogs and budgets are regenerated, user docs are prose, and
// upstream has no FORK.md to take. Other Markdown instructs agents, so it is compared.
const NOT_COMPARED =
  /\.test\.tsx?$|agentContextBudget\.json$|\/translations\/[^/]+\.json$|^docs\/.*\.md$|^FORK\.md$|(?:^|\/)pnpm-lock\.yaml$/;
const BINARY = /\.(?:png|ico|icns|webp|gif|woff2?|ttf|otf|glb|wasm)$/;

interface Versions<A> {
  readonly base: A;
  readonly fork: A;
  readonly upstream: A;
  readonly result: A;
}
export interface Lost {
  readonly file: string;
  /** What is missing or came back, as source lines. */
  readonly lines: ReadonlyArray<string>;
}
const REMOVED = "(removed by the fork) ";
const REPLACED = "(the fork's file was replaced)";

// Imports, single names and comments change with every refactor and say nothing about a feature.
const isTelling = (line: string) =>
  line.length >= 12 &&
  /[A-Za-z]{3}/.test(line) &&
  !/^(?:import\b|export \{|\} from |\/\/|\/?\*)/.test(line) &&
  !/^(?:type )?[\w$]+,$/.test(line);

function countLines(text: string | null) {
  const counts = new Map<string, number>();
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (isTelling(line)) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/** Lines the fork added that the merge no longer has, and lines it removed that are back. */
export function lostLines(texts: Versions<string | null>): string[] {
  const base = countLines(texts.base);
  const fork = countLines(texts.fork);
  const upstream = countLines(texts.upstream);
  const result = countLines(texts.result);
  const of = (counts: ReadonlyMap<string, number>, line: string) => counts.get(line) ?? 0;
  const gone = [...fork.keys()].filter(
    (line) => of(fork, line) > of(base, line) && of(result, line) <= of(base, line),
  );
  const back = [...base.keys()].filter(
    (line) =>
      of(base, line) > of(fork, line) &&
      of(result, line) > of(fork, line) &&
      of(upstream, line) <= of(base, line),
  );
  return [...gone, ...back.map((line) => `${REMOVED}${line}`)];
}

const root = NodePath.resolve(import.meta.dirname, "..");

function git(args: ReadonlyArray<string>, cwd: string, input?: string) {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    ...(input === undefined ? {} : { input }),
    maxBuffer: 512 * 1024 * 1024,
  });
  return { ok: result.status === 0, stdout: result.stdout };
}

function gitText(args: ReadonlyArray<string>, cwd: string) {
  const result = git(args, cwd);
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed`);
  return result.stdout.toString("utf8").trim();
}

/** Reads many `<commit>:<path>` blobs in one git process; a path a commit lacks is null. */
function readBlobs(names: ReadonlyArray<string>, cwd: string): Array<Buffer | null> {
  const out = git(["cat-file", "--batch"], cwd, `${names.join("\n")}\n`).stdout;
  let at = 0;
  return names.map(() => {
    const end = out.indexOf(10, at);
    const header = out.toString("utf8", at, end);
    at = end + 1;
    const size = / blob (\d+)$/.exec(header)?.[1];
    if (size === undefined) return null;
    const blob = out.subarray(at, at + Number(size));
    at += Number(size) + 1;
    return blob;
  });
}

/** What the merge `result` (a commit or tree) lost of the changes between `base` and `fork`. */
export function findLost(refs: Versions<string>, cwd = root): Lost[] {
  const files = gitText(
    ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", refs.base, refs.fork],
    cwd,
  )
    .split("\n")
    .filter((file) => file !== "" && !NOT_COMPARED.test(file));
  const order = [refs.base, refs.fork, refs.upstream, refs.result];
  const blobs = readBlobs(
    files.flatMap((file) => order.map((ref) => `${ref}:${file}`)),
    cwd,
  );
  const lost = files.flatMap((file, index): Lost[] => {
    const [base, fork, upstream, result] = blobs.slice(index * 4, index * 4 + 4) as [
      Buffer | null,
      Buffer | null,
      Buffer | null,
      Buffer | null,
    ];
    if (BINARY.test(file)) {
      const same = (a: Buffer | null, b: Buffer | null) => (a && b ? a.equals(b) : a === b);
      return same(result, fork) ? [] : [{ file, lines: [REPLACED] }];
    }
    const text = (blob: Buffer | null) => blob?.toString("utf8") ?? null;
    const lines = lostLines({
      base: text(base),
      fork: text(fork),
      upstream: text(upstream),
      result: text(result),
    });
    return lines.length > 0 ? [{ file, lines }] : [];
  });
  return withoutMoved(lost, refs, cwd);
}

// Past syncs lost under 100 lines each. Far more is a bad merge, and git takes minutes to search.
const MOVE_SEARCH_LIMIT = 200;

/** Code that upstream moved to another file is still there: no rarer than a clean merge has it. */
function withoutMoved(lost: ReadonlyArray<Lost>, refs: Versions<string>, cwd: string): Lost[] {
  const all = [...new Set(lost.flatMap(({ lines }) => lines))].filter(
    (line) => line !== REPLACED && !line.startsWith(REMOVED),
  );
  if (all.length === 0 || all.length > MOVE_SEARCH_LIMIT) return [...lost];
  // The files that lost a line are searched too, so a line counts the same on both sides.
  const paths = ["apps", "packages", "scripts", ...lost.map(({ file }) => file)];
  const count = (ref: string) =>
    countLines(
      git(
        ["--literal-pathspecs", "grep", "-hIF", "-f", "-", ref, "--", ...paths],
        cwd,
        `${all.join("\n")}\n`,
      ).stdout.toString("utf8"),
    );
  const base = count(refs.base);
  const fork = count(refs.fork);
  const upstream = count(refs.upstream);
  const result = count(refs.result);
  // An identical line elsewhere, such as a twin in another table, does not make up for a lost
  // one, and a twin that upstream removed is not a loss.
  const moved = (line: string) =>
    (result.get(line) ?? 0) >=
    Math.max(1, (fork.get(line) ?? 0) + (upstream.get(line) ?? 0) - (base.get(line) ?? 0));
  return lost
    .map(({ file, lines }) => ({ file, lines: lines.filter((line) => !moved(line)) }))
    .filter(({ lines }) => lines.length > 0);
}

/** Files a merge commit's message says it dropped on purpose. A path without a reason counts not. */
export function droppedFiles(message: string): Set<string> {
  const trailer = new RegExp(`^${DROPPED_TRAILER}: (\\S+) \\S.*$`, "gm");
  return new Set([...message.matchAll(trailer)].map((match) => match[1]!));
}

export function describeLost(lost: ReadonlyArray<Lost>): string {
  const files = lost.slice(0, 25).map(({ file, lines }) => {
    const shown = lines.slice(0, 5).map((line) => `      ${line.slice(0, 140)}`);
    const more = lines.length > 5 ? [`      … ${lines.length - 5} more`] : [];
    return [`  ${file}`, ...shown, ...more].join("\n");
  });
  return [
    "This merge lost changes that Biscuit Code had made:",
    ...files,
    ...(lost.length > 25 ? [`  … and ${lost.length - 25} more files`] : []),
    "Put each one back in a form that fits upstream's new code. FORK.md says what it is for.",
  ].join("\n");
}

/** `end` is the last commit checked: a commit after the merge can accept a loss or undo it. */
export function checkMerge(commit: string, end = commit, cwd = root): string | null {
  const [first, second] = gitText(["log", "-1", "--format=%P", commit], cwd).split(" ");
  if (!first || !second) return null;
  const isUpstream = (parent: string) =>
    git(["merge-base", "--is-ancestor", parent, UPSTREAM], cwd).ok;
  const [fork, upstream] = isUpstream(second)
    ? [first, second]
    : isUpstream(first)
      ? [second, first]
      : [null, null];
  if (!fork || !upstream) return null;
  const base = gitText(["merge-base", fork, upstream], cwd);
  // The messages of the merge and of everything after it: a pushed merge cannot get a new one.
  const dropped = droppedFiles(gitText(["log", "--format=%B", end, "--not", `${commit}^@`], cwd));
  const versions = { base, fork, upstream };
  const atMerge = findLost({ ...versions, result: commit }, cwd).filter(
    ({ file }) => !dropped.has(file),
  );
  if (atMerge.length === 0) return null;
  const atEnd = new Map(
    findLost({ ...versions, result: end }, cwd).map(({ file, lines }) => [file, new Set(lines)]),
  );
  const lost = atMerge
    .map(({ file, lines }) => ({ file, lines: lines.filter((l) => atEnd.get(file)?.has(l)) }))
    .filter(({ lines }) => lines.length > 0);
  return lost.length === 0 ? null : `${commit.slice(0, 10)}: ${describeLost(lost)}`;
}

/** The commits a push publishes, from the lines git gives a pre-push hook. */
export function pushedRanges(input: string): string[][] {
  return input
    .split(/\r?\n/)
    .map((line) => line.split(" "))
    .filter(([, local]) => local !== undefined && !/^0+$/.test(local))
    .map(([, local, , remote]) =>
      remote === undefined || /^0+$/.test(remote)
        ? [local!, "--not", "--remotes=origin"]
        : [`${remote}..${local}`],
    );
}

function main(args: ReadonlyArray<string>) {
  const ranges =
    args[0] === "--pre-push" ? pushedRanges(NodeFS.readFileSync(0, "utf8")) : [[args[0] ?? ""]];
  if (!git(["rev-parse", "--verify", "--quiet", UPSTREAM], root).ok) {
    // Without upstream's history there is no merge of it to check.
    console.warn(`fork-guard: no ${UPSTREAM} in this clone; nothing checked.`);
    return;
  }
  const merges = new Map(
    ranges.flatMap((range) => {
      // `a..b` and `b --not …` both end at b.
      const end = range[0]!.replace(/^.*\.\./, "");
      return gitText(["rev-list", "--merges", ...range], root)
        .split("\n")
        .filter(Boolean)
        .map((commit) => [`${commit} ${end}`, [commit, end]] as const);
    }),
  );
  const problems = [...merges.values()]
    .map(([commit, end]) => checkMerge(commit, end))
    .filter((problem) => problem !== null);
  if (problems.length > 0) {
    console.error(
      `${problems.join("\n\n")}\n\nIf upstream really replaces a change, say so in the merge ` +
        `commit's message, or in a new commit's when the merge is already pushed, one line for ` +
        `each file:\n  ${DROPPED_TRAILER}: <path> <reason>`,
    );
    process.exit(1);
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
