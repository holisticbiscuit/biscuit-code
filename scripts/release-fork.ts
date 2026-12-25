#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- A one-shot release command; synchronous Node APIs keep it small.
// Releases Biscuit Code: picks the next version from commit titles, builds the Windows installer,
// tags and pushes, then publishes a GitHub Release that installed copies auto-update from.
// Usage: node scripts/release-fork.ts [--dry-run] [--beta]
// --beta publishes a prerelease on the desktop app's "nightly" update track; stable users never see it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REPO = "holisticbiscuit/biscuit-code";
// Upstream's own `v*` tags live in this clone too, so the fork's tags need their own prefix.
const TAG_PREFIX = "biscuit-v";
const FIRST_VERSION = "1.0.0";
const VERSIONED_PACKAGES = ["apps/desktop/package.json", "apps/server/package.json"];

export function nextVersion(current: string, titles: ReadonlyArray<string>): string | null {
  const changes = titles.filter((title) => !title.startsWith("chore(release):"));
  if (changes.length === 0) return null;
  const [major = 0, minor = 0, patch = 0] = current.split(".").map(Number);
  return changes.some((title) => /^feat(\(.*\))?!?:/.test(title))
    ? `${major}.${minor + 1}.0`
    : `${major}.${minor}.${patch + 1}`;
}

/**
 * One title per first-parent commit. A GitHub merge commit's subject is "Merge pull request #N from …";
 * its body starts with the PR title, which is what the notes and the version bump need.
 */
export function releaseTitles(log: string): Array<string> {
  return log
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject = "", body = ""] = entry.split("\x1f");
      const pr = /^Merge pull request #(\d+)/.exec(subject);
      const prTitle = body.trim().split("\n")[0]?.trim();
      return pr && prTitle ? `${prTitle} (#${pr[1]})` : subject.trim();
    });
}

// electron-updater only recognises prerelease tags that are valid semver, which `biscuit-v…` is not,
// so a beta's tag is a plain `v<version>`. Stable `biscuit-v*` tags (and lastTag) never match it.
export const betaTag = (version: string) => `v${version}`;

/** `<next>-nightly.<YYYYMMDD>.<n>`, where n continues past betas already tagged for that day. */
export function betaVersion(next: string, date: string, existingTags: ReadonlyArray<string>) {
  const prefix = `${next}-nightly.${date}.`;
  const taken = existingTags
    .filter((tag) => tag.startsWith(betaTag(prefix)))
    .map((tag) => Number(tag.slice(betaTag(prefix).length)))
    .filter(Number.isInteger);
  return `${prefix}${Math.max(0, ...taken) + 1}`;
}

/** One argument of a printed command: single quotes are literal in bash and in PowerShell. */
export const shellQuote = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;

const root = NodePath.resolve(import.meta.dirname, "..");

function run(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv): string {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: env ?? process.env,
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (exit ${result.status})`);
  }
  return result.stdout.trim();
}

function lastTag(): string | null {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["describe", "--tags", "--abbrev=0", "--match", `${TAG_PREFIX}*`],
    { cwd: root, encoding: "utf8" },
  );
  return result.status === 0 ? result.stdout.trim() : null;
}

function setPackageVersion(file: string, version: string) {
  const path = NodePath.join(root, file);
  const text = NodeFS.readFileSync(path, "utf8");
  NodeFS.writeFileSync(path, text.replace(/"version": "[^"]*"/, `"version": "${version}"`));
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const beta = process.argv.includes("--beta");

  const tag = lastTag();
  const titles = tag
    ? releaseTitles(run("git", ["log", "--first-parent", `${tag}..HEAD`, "--format=%s%x1f%b%x1e"]))
    : [];
  const next = tag ? nextVersion(tag.slice(TAG_PREFIX.length), titles) : FIRST_VERSION;
  if (next === null) {
    console.log(`Nothing new since ${tag}.`);
    return;
  }
  const version = beta
    ? betaVersion(
        next,
        new Date().toISOString().slice(0, 10).replaceAll("-", ""),
        run("git", ["ls-remote", "--tags", "origin", `v${next}-nightly.*`])
          .split("\n")
          .map((line) => line.split("refs/tags/")[1] ?? ""),
      )
    : next;
  console.log(
    `Next ${beta ? "beta" : "release"}: v${version}${tag ? ` (after ${tag}, ${titles.length} commits)` : ""}`,
  );
  if (dryRun) return;

  if (run("git", ["status", "--porcelain"]) !== "") {
    throw new Error("Commit or stash your changes first: the release builds what is committed.");
  }
  // Fail before the long build, not after it.
  run("gh", ["auth", "status"]);
  // A beta pushes only its tag, so main need not be pushable.
  if (!beta) run("git", ["push", "--dry-run", "origin", "HEAD:main"]);
  // The ledger lists every file this fork changed; the check prints what is missing on stderr.
  run(process.execPath, ["scripts/fork-ledger-check.ts"]);
  // Also covers a merge made on GitHub or pushed without the hook.
  if (tag) run(process.execPath, ["scripts/fork-guard.ts", `${tag}..HEAD`]);

  for (const file of VERSIONED_PACKAGES) setPackageVersion(file, version);

  const buildEnv: NodeJS.ProcessEnv = {
    ...process.env,
    T3CODE_DESKTOP_UNTRUSTED_BUNDLE: "true",
    T3CODE_DESKTOP_UPDATE_REPOSITORY: REPO,
  };
  delete buildEnv.GITHUB_REPOSITORY;
  const installer = `release/Biscuit-Code-${version}-x64.exe`;
  const assets = [installer, `${installer}.blockmap`, `release/${beta ? "nightly" : "latest"}.yml`];
  try {
    run(
      process.execPath,
      [
        "scripts/build-desktop-artifact.ts",
        "--platform",
        "win",
        "--target",
        "nsis",
        "--arch",
        "x64",
        "--build-version",
        version,
      ],
      buildEnv,
    );
    run(process.execPath, ["scripts/brand-output.ts", "--check"]);
    for (const asset of assets) {
      if (!NodeFS.existsSync(NodePath.join(root, asset))) {
        throw new Error(`The build did not produce ${asset}.`);
      }
    }
    // In here, so a commit that a hook or signing refuses does not leave the bump behind.
    if (!beta) {
      run("git", ["commit", "-m", `chore(release): v${version}`, "--", ...VERSIONED_PACKAGES]);
    }
  } catch (error) {
    run("git", ["checkout", "--", ...VERSIONED_PACKAGES]);
    throw error;
  }

  const newTag = beta ? betaTag(version) : `${TAG_PREFIX}${version}`;
  // The version bump stays out of main: betas must not count as stable releases.
  if (beta) run("git", ["checkout", "--", ...VERSIONED_PACKAGES]);
  run("git", ["tag", newTag]);
  try {
    run(
      "git",
      beta ? ["push", "origin", newTag] : ["push", "--atomic", "origin", "HEAD:main", newTag],
    );
  } catch (error) {
    // Undo locally so a rerun releases this version again instead of finding nothing new.
    run("git", ["tag", "-d", newTag]);
    if (!beta) run("git", ["reset", "--keep", "HEAD~1"]);
    throw error;
  }

  const notes =
    titles.length > 0 ? titles.map((title) => `- ${title}`).join("\n") : "First release.";
  // Notes in a file and full paths: the retry command below then works in any shell and folder,
  // whatever the commit titles hold.
  const notesFile = NodePath.join(root, "release/release-notes.md");
  NodeFS.writeFileSync(notesFile, notes);
  const publish = [
    "release",
    "create",
    newTag,
    "--repo",
    REPO,
    "--title",
    `Biscuit Code v${version}${beta ? " (beta)" : ""}`,
    "--notes-file",
    notesFile,
    beta ? "--prerelease" : "--latest",
    ...assets.map((asset) => NodePath.join(root, asset)),
  ];
  try {
    run("gh", publish);
  } catch (error) {
    console.error(
      `Pushed ${newTag}, but publishing failed. Retry with:\n  gh ${publish.map(shellQuote).join(" ")}`,
    );
    throw error;
  }
  console.log(`Published https://github.com/${REPO}/releases/tag/${newTag}`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
