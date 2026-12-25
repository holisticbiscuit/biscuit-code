import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PonytailLevel,
  type PonytailBand as PonytailBandSnapshot,
  type PonytailBandInput,
} from "@t3tools/contracts/ponytail";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { parseClaudeLine } from "../provider/Drivers/claudeUsage.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import {
  digestEdit,
  type EditDigest,
  DEFINITION_PATH_ENV,
  DEFINITION_PATHS,
  EMPTY_REUSE_TALLY,
  GREP_DEFINITIONS,
  parseDefinitions,
  reusePercent,
  tallyDigest,
} from "./reuse.ts";

const CLAUDE_DRIVER = "claudeAgent";
const isLevel = Schema.is(PonytailLevel);
// A thread can have several sessions, and several threads are on screen at once.
const MAX_KEPT_TRANSCRIPTS = 32;
// A transcript line can hold a whole file; a large chunk keeps the joins of a long line few.
const TRANSCRIPT_CHUNK_BYTES = 1 << 20;
const NEWLINE = 10;
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

const HIDDEN: PonytailBandSnapshot = {
  shown: false,
  level: "off",
  costUsd: null,
  lastTurnCostUsd: null,
  tokens: 0,
  turns: 0,
  agentMs: 0,
  reused: 0,
  created: 0,
  reusePercent: null,
};

export class PonytailBand extends Context.Service<
  PonytailBand,
  { readonly read: (input: PonytailBandInput) => Effect.Effect<PonytailBandSnapshot> }
>()("t3/ponytail/PonytailBand") {}

/**
 * Collects the edits and API usage a Claude Code transcript records, the inputs of ponytail's
 * band, one line at a time: a transcript only grows, so a later read adds just its new lines.
 */
function makeTranscriptReader() {
  const usage = new Map<string, UsageRecord>();
  const edits: EditDigest[] = [];
  let cwd: string | null = null;
  const keep = (file: string, before: string, after: string) => {
    const digest = digestEdit({ file, before, after });
    if (digest !== undefined) edits.push(digest);
  };
  const push = (line: string) => {
    if (line.length === 0) return;
    for (const record of parseClaudeLine(line)) {
      // A message repeats its usage per content block; count it once, at its largest.
      const key = record.dedupeKey ?? `${usage.size}`;
      const seen = usage.get(key);
      usage.set(
        key,
        seen === undefined
          ? record
          : {
              ...record,
              totals: {
                uncachedInputTokens: Math.max(
                  seen.totals.uncachedInputTokens,
                  record.totals.uncachedInputTokens,
                ),
                cachedInputTokens: Math.max(
                  seen.totals.cachedInputTokens,
                  record.totals.cachedInputTokens,
                ),
                cacheCreationTokens: Math.max(
                  seen.totals.cacheCreationTokens,
                  record.totals.cacheCreationTokens,
                ),
                outputTokens: Math.max(seen.totals.outputTokens, record.totals.outputTokens),
                reasoningTokens: Math.max(
                  seen.totals.reasoningTokens,
                  record.totals.reasoningTokens,
                ),
              },
            },
      );
    }
    if (!line.includes('"toolUseResult"')) return;
    let entry: { cwd?: unknown; toolUseResult?: Record<string, unknown> };
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof entry.cwd === "string") cwd = entry.cwd;
    const result = entry.toolUseResult;
    if (typeof result !== "object" || result === null || typeof result.filePath !== "string") {
      return;
    }
    // Edit records the replaced snippet; Write records the whole file before and after.
    if (typeof result.oldString === "string" && typeof result.newString === "string") {
      keep(result.filePath, result.oldString, result.newString);
    } else if (
      typeof result.content === "string" &&
      (result.type === "create" || result.type === "update")
    ) {
      keep(
        result.filePath,
        typeof result.originalFile === "string" ? result.originalFile : "",
        result.content,
      );
    }
  };
  return { push, read: () => ({ records: [...usage.values()], edits, cwd }) };
}

export function readTranscript(text: string) {
  const reader = makeTranscriptReader();
  for (const line of text.split("\n")) reader.push(line);
  return reader.read();
}

const inProject = (file: string, root: string) => {
  const f = file.replace(/\\/g, "/").toLowerCase();
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return f === r || f.startsWith(`${r}/`);
};

const tokensOf = (record: UsageRecord) =>
  record.totals.uncachedInputTokens +
  record.totals.cachedInputTokens +
  record.totals.cacheCreationTokens +
  record.totals.outputTokens;

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const usage = yield* UsageService.UsageService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const settings = yield* ServerSettings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const transcriptPaths = new Map<string, string>();
  // What was read of each transcript, and up to which byte. Every mounted composer asks again
  // after each turn and a transcript can be hundreds of megabytes, so a read takes only the
  // lines added since, in chunks that let other work run in between.
  const transcripts = new Map<
    string,
    { offset: number; readonly reader: ReturnType<typeof makeTranscriptReader> }
  >();
  // Two reads of one file at once would both add the same new lines.
  const transcriptLock = yield* KeyedLock.make<string>();

  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => null));

  const readTranscriptFile = Effect.fn("PonytailBand.readTranscriptFile")(function* (file: string) {
    const info = yield* fs.stat(file).pipe(Effect.orElseSucceed(() => null));
    if (info === null) return null;
    const size = Number(info.size);
    const kept = transcripts.get(file);
    // Shorter than what was read: another file now has this name.
    const state =
      kept === undefined || size < kept.offset
        ? { offset: 0, reader: makeTranscriptReader() }
        : kept;
    // Deleting first moves the file to the end, so the first key is the one read longest ago.
    transcripts.delete(file);
    transcripts.set(file, state);
    for (const oldest of transcripts.keys()) {
      if (transcripts.size <= MAX_KEPT_TRANSCRIPTS) break;
      transcripts.delete(oldest);
    }
    if (size > state.offset) {
      // Bytes after the last newline: a line still being written, read again next time.
      let rest: Buffer = Buffer.alloc(0);
      yield* fs.stream(file, { offset: state.offset, chunkSize: TRANSCRIPT_CHUNK_BYTES }).pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            const bytes = rest.length === 0 ? Buffer.from(chunk) : Buffer.concat([rest, chunk]);
            const end = bytes.lastIndexOf(NEWLINE);
            if (end < 0) {
              rest = bytes;
              return;
            }
            for (const line of bytes.toString("utf8", 0, end).split("\n")) state.reader.push(line);
            state.offset += end + 1;
            rest = bytes.subarray(end + 1);
          }),
        ),
        // What was read so far stays; the rest comes with the next read.
        Effect.orElseSucceed(() => undefined),
      );
    }
    return state.reader.read();
  });

  // Claude Code names the folder after the session's cwd, which /cd and worktrees change; search them all.
  const findTranscript = Effect.fn("PonytailBand.findTranscript")(function* (
    home: string,
    session: string,
  ) {
    const known = transcriptPaths.get(session);
    if (known !== undefined) return known;
    const projects = path.join(home, "projects");
    const folders = yield* fs.readDirectory(projects).pipe(Effect.orElseSucceed(() => []));
    for (const folder of folders) {
      const file = path.join(projects, folder, `${session}.jsonl`);
      if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) {
        transcriptPaths.set(session, file);
        return file;
      }
    }
    return null;
  });

  const knownDefinitions = Effect.fn("PonytailBand.knownDefinitions")(function* (cwd: string) {
    const output = yield* runner
      .run({
        command: "git",
        args: [
          "grep",
          "-I",
          "--untracked",
          "-nE",
          GREP_DEFINITIONS,
          "--",
          ...DEFINITION_PATHS,
          // Vendored reference checkouts are not the project's code, and can outweigh it.
          ":(exclude,glob).repos/**",
        ],
        cwd,
        env: { ...process.env, ...DEFINITION_PATH_ENV },
        timeout: Duration.seconds(20),
        outputMode: "truncate",
      })
      .pipe(Effect.orElseSucceed(() => null));
    // A cut list has lost names from whichever folders git printed last: reuse is unknown.
    return output === null || output.stdoutTruncated ? null : parseDefinitions(output.stdout);
  });
  // The search takes seconds in a large repository; the names change little within a minute.
  const definitions = yield* Cache.make({
    capacity: 8,
    timeToLive: Duration.minutes(1),
    lookup: knownDefinitions,
  });

  // An instance can have its own Claude home, and one with local models always has: the same
  // default as makeClaudeLocalModels.
  const claudeHome = Effect.fn("PonytailBand.claudeHome")(function* (threadId: ThreadId) {
    const instanceId = yield* projections.getThread(threadId).pipe(
      Effect.map((thread) => thread.providerInstanceId),
      Effect.orElseSucceed(() => undefined),
    );
    const instance =
      instanceId === undefined
        ? undefined
        : yield* settings.getSettings.pipe(
            Effect.map(({ providerInstances }) =>
              Object.hasOwn(providerInstances, instanceId)
                ? providerInstances[instanceId]
                : undefined,
            ),
            Effect.orElseSucceed(() => undefined),
          );
    // A thread last run by another driver keeps the default home, as before.
    const config = Option.getOrUndefined(
      decodeClaudeSettings((instance?.driver === CLAUDE_DRIVER ? instance.config : null) ?? {}),
    );
    const homePath =
      config?.homePath.trim() ||
      (config?.localServerPath.trim() && instanceId !== undefined
        ? path.join(stateDir, "claude-local", instanceId)
        : "");
    return yield* resolveClaudeHomePath({ homePath }, process.env).pipe(
      Effect.provideService(Path.Path, path),
    );
  });

  const read = Effect.fn("PonytailBand.read")(function* (input: PonytailBandInput) {
    const home = yield* claudeHome(input.threadId);
    const installed = yield* readText(path.join(home, "plugins", "installed_plugins.json"));
    if (installed === null || !installed.includes('"ponytail@')) return HIDDEN;
    // `/ponytail band off` hides ponytail's own band; it hides this one too.
    if ((yield* readText(path.join(home, ".ponytail-band")))?.trim() === "off") return HIDDEN;
    const flag = (yield* readText(path.join(home, ".ponytail-active")))?.trim() ?? "off";
    const level = isLevel(flag) ? flag : "off";

    const projection = yield* projections
      .getThreadProjection(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (projection === null) return { ...HIDDEN, shown: true, level };
    const claudeThreads = new Set(
      projection.providerThreads
        .filter((thread) => thread.driver === CLAUDE_DRIVER)
        .map((thread) => thread.id),
    );
    const turns = projection.providerTurns
      .filter((turn) => claudeThreads.has(turn.providerThreadId) && turn.completedAt !== null)
      .toSorted(
        (a, b) => DateTime.toEpochMillis(a.completedAt!) - DateTime.toEpochMillis(b.completedAt!),
      );
    const sessions = new Set(
      [
        ...projection.providerThreads
          .filter((thread) => claudeThreads.has(thread.id))
          .map((thread) => thread.nativeThreadRef?.nativeId),
        ...turns.map((turn) => turn.nativeThreadRef?.nativeId),
      ].filter((id): id is string => typeof id === "string"),
    );

    const records: UsageRecord[] = [];
    const edits: EditDigest[] = [];
    let cwd: string | null = null;
    for (const session of sessions) {
      const file = yield* findTranscript(home, session);
      const transcript =
        file === null ? null : yield* transcriptLock.withLock(file, readTranscriptFile(file));
      if (transcript === null) continue;
      records.push(...transcript.records);
      edits.push(...transcript.edits);
      cwd = transcript.cwd ?? cwd;
    }

    // shortcut: ponytail snapshots definitions at session start; this reads them now and drops the
    // ones the session created, so a definition the session removed no longer counts as reuse.
    let tally = EMPTY_REUSE_TALLY;
    const cached = cwd === null ? null : yield* Cache.get(definitions, cwd);
    if (cwd !== null && cached !== null) {
      const root = cwd;
      const projectEdits = edits.filter((edit) => inProject(edit.file, root));
      const known = new Set(cached);
      const created = projectEdits.reduce(
        (next, edit) => tallyDigest(next, edit, known),
        EMPTY_REUSE_TALLY,
      ).created;
      for (const name of created) known.delete(name);
      tally = projectEdits.reduce(
        (next, edit) => tallyDigest(next, edit, known),
        EMPTY_REUSE_TALLY,
      );
    }

    const costs = yield* usage.priceRecords(records);
    const lastTurn = turns.at(-1);
    const lastStartMs = lastTurn?.startedAt ? DateTime.toEpochMillis(lastTurn.startedAt) : null;
    const sum = (values: ReadonlyArray<number | null>) =>
      values.some((value) => value !== null)
        ? values.reduce<number>((total, value) => total + (value ?? 0), 0)
        : null;

    return {
      shown: true,
      level,
      costUsd: sum(costs),
      lastTurnCostUsd:
        lastStartMs === null
          ? null
          : sum(costs.filter((_, index) => records[index]!.timestampMs >= lastStartMs)),
      tokens: records.reduce((total, record) => total + tokensOf(record), 0),
      turns: turns.length,
      agentMs: turns.reduce(
        (total, turn) =>
          turn.startedAt && turn.completedAt
            ? total +
              Math.max(
                0,
                DateTime.toEpochMillis(turn.completedAt) - DateTime.toEpochMillis(turn.startedAt),
              )
            : total,
        0,
      ),
      reused: tally.reused.size,
      created: tally.created.size,
      reusePercent: reusePercent(tally) ?? null,
    } satisfies PonytailBandSnapshot;
  });

  return PonytailBand.of({ read });
});

export const layer = Layer.effect(PonytailBand, make);
