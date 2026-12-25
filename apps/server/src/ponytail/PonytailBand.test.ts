import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as PonytailBand from "./PonytailBand.ts";
import { readTranscript } from "./PonytailBand.ts";

it("reads Edit and Write results and counts repeated usage once", () => {
  const usage = (output: number) => ({
    type: "assistant",
    timestamp: "2026-12-16T20:00:00.000Z",
    requestId: "req-1",
    message: {
      id: "msg-1",
      model: "claude-opus-5-5",
      usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: output },
    },
  });
  const text = [
    usage(5),
    usage(20),
    {
      type: "user",
      cwd: "/repo",
      toolUseResult: {
        filePath: "/repo/a.ts",
        oldString: "x",
        newString: "export function made() {\n  return used();\n}",
      },
    },
    {
      type: "user",
      cwd: "/repo",
      toolUseResult: {
        type: "update",
        filePath: "/repo/b.ts",
        content: "new",
        originalFile: "old",
      },
    },
    { type: "user", cwd: "/repo", toolUseResult: "Error: file not read" },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");

  const transcript = readTranscript(text);
  expect(transcript.cwd).toBe("/repo");
  // Names only: the text of an edit can be a whole file.
  expect(transcript.edits).toEqual([
    { file: "/repo/a.ts", created: ["made"], defined: ["made"], calls: ["made", "used"] },
    { file: "/repo/b.ts", created: [], defined: [], calls: [] },
  ]);
  expect(transcript.records).toHaveLength(1);
  expect(transcript.records[0]?.totals.outputTokens).toBe(20);
});

const editLine = (name: string) =>
  JSON.stringify({
    type: "user",
    cwd: "/repo",
    toolUseResult: {
      filePath: "/repo/src/a.ts",
      oldString: "",
      newString: `export function ${name}() {\n  return alpha() + beta();\n}`,
    },
  });

// A thread on the "local" instance, whose Claude home is a temporary folder with ponytail
// installed and one session transcript. `git grep` is faked.
const bandHarness = Effect.fn(function* (grep: {
  readonly stdout: string;
  readonly stdoutTruncated: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "ponytail-band-" });
  const transcript = path.join(home, "projects", "repo", "session-1.jsonl");
  yield* fs.makeDirectory(path.dirname(transcript), { recursive: true });
  yield* fs.makeDirectory(path.join(home, "plugins"));
  yield* fs.writeFileString(path.join(home, "plugins", "installed_plugins.json"), '"ponytail@x"');
  yield* fs.writeFileString(path.join(home, ".ponytail-active"), "ultra");
  yield* fs.writeFileString(transcript, `${editLine("gamma")}\n`);
  const calls = { grepArgs: [] as Array<ReadonlyArray<string>>, readFrom: [] as number[] };
  const completedAt = DateTime.makeUnsafe(1_000);
  const context = yield* Layer.build(
    PonytailBand.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThread: () => Effect.succeed({ providerInstanceId: "local" }),
            getThreadProjection: () =>
              Effect.succeed({
                providerThreads: [
                  { id: "pt-1", driver: "claudeAgent", nativeThreadRef: { nativeId: "session-1" } },
                ],
                providerTurns: [{ providerThreadId: "pt-1", startedAt: completedAt, completedAt }],
              }),
          } as never),
          Layer.succeed(UsageService.UsageService, {
            priceRecords: (records: ReadonlyArray<unknown>) =>
              Effect.succeed(records.map(() => null)),
          } as never),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input: { readonly args: ReadonlyArray<string> }) =>
              Effect.sync(() => {
                calls.grepArgs.push(input.args);
                return grep;
              }),
          } as never),
          Layer.succeed(ServerSettings.ServerSettingsService, {
            getSettings: Effect.succeed({
              providerInstances: { local: { driver: "claudeAgent", config: { homePath: home } } },
            }),
          } as never),
          Layer.succeed(ServerConfig.ServerConfig, { stateDir: home } as never),
          Layer.succeed(FileSystem.FileSystem, {
            ...fs,
            stream: (file: string, options?: Parameters<typeof fs.stream>[1]) => {
              const offset: unknown = options?.offset;
              if (file === transcript) calls.readFrom.push(Number(offset ?? 0));
              return fs.stream(file, options);
            },
          }),
        ),
      ),
    ),
  );
  const read = Context.get(context, PonytailBand.PonytailBand).read({
    threadId: ThreadId.make("thread-1"),
  });
  return { read, calls, transcript, fs };
});

const DEFINITIONS =
  "src/lib.ts:1:export function alpha() {\nsrc/lib.ts:2:export function beta() {\n";

it.effect("reads the Claude home of the thread's provider instance", () =>
  Effect.gen(function* () {
    const { read } = yield* bandHarness({ stdout: DEFINITIONS, stdoutTruncated: false });
    const band = yield* read;
    expect(band).toMatchObject({ shown: true, level: "ultra", reused: 2, created: 1 });
    expect(band.reusePercent).toBe(67);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("skips vendored .repos and leaves reuse unknown when the definition list is cut", () =>
  Effect.gen(function* () {
    const { read, calls } = yield* bandHarness({ stdout: DEFINITIONS, stdoutTruncated: true });
    const band = yield* read;
    expect(calls.grepArgs[0]).toContain(":(exclude,glob).repos/**");
    expect(band).toMatchObject({ reused: 0, created: 0, reusePercent: null });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reads only what a transcript gained, and lists definitions once a minute", () =>
  Effect.gen(function* () {
    const { read, calls, transcript, fs } = yield* bandHarness({
      stdout: DEFINITIONS,
      stdoutTruncated: false,
    });
    const first = `${editLine("gamma")}\n`;
    yield* read;
    expect((yield* read).created).toBe(1);
    expect(calls.readFrom).toEqual([0]);
    expect(calls.grepArgs).toHaveLength(1);

    // A new turn grows the transcript. A line still being written waits for its end.
    const second = editLine("delta");
    yield* fs.writeFileString(transcript, first + second.slice(0, 40));
    expect((yield* read).created).toBe(1);
    yield* fs.writeFileString(transcript, `${first}${second}\n`);
    expect(yield* read).toMatchObject({ reused: 2, created: 2 });
    expect(calls.readFrom).toEqual([0, first.length, first.length]);
    expect(calls.grepArgs).toHaveLength(1);

    // A shorter file under the same name is another transcript, read from its start.
    yield* fs.writeFileString(transcript, `${editLine("omega")}\n`);
    expect((yield* read).created).toBe(1);
    expect(calls.readFrom.at(-1)).toBe(0);

    yield* TestClock.adjust("61 seconds");
    yield* read;
    expect(calls.grepArgs).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
