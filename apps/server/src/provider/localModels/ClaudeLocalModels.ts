import type { ResolvedProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ClaudeModelCatalog } from "../ClaudeModelCatalog.ts";
import { type LocalModel, scanLocalModels } from "./ggufScan.ts";
import { startLocalModelProxy } from "./LocalModelServer.ts";

export interface ClaudeLocalModels {
  /** Never the user's main Claude home: Claude Code here talks to a local server, not Anthropic. */
  readonly homePath: string;
  /** Goes before the instance's own variables, so anything the user set still wins. */
  readonly environment: ResolvedProviderInstanceEnvironment;
  readonly catalog: Effect.Effect<ClaudeModelCatalog>;
}

const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettingsJson = Schema.decodeUnknownEffect(SettingsJson);
const encodeSettingsJson = Schema.encodeEffect(SettingsJson);

const DEFAULT_PORT = 8080;
const DEFAULT_IDLE_MINUTES = 15;
// Biscuit and Claude Code accept auto-compact windows from 100K to 1M tokens.
const MIN_COMPACT_WINDOW = 100_000;
const MAX_COMPACT_WINDOW = 1_000_000;

export function localModelCatalog(models: ReadonlyArray<LocalModel>): ClaudeModelCatalog {
  return {
    models: models.map((model) => ({
      model: {
        slug: model.slug,
        name: model.name,
        isCustom: false,
        capabilities: { optionDescriptors: [] },
      },
      runtime: { fixedContextWindowTokens: model.contextWindow },
      compatibility: {},
    })),
  };
}

/** Claude Code compacts by its own idea of the window; per-model settings keep it inside the server's. */
export function withLocalCompactWindows(
  settings: Record<string, unknown>,
  models: ReadonlyArray<LocalModel>,
): Record<string, unknown> {
  const existing = settings.modelSettings;
  const modelSettings: Record<string, unknown> =
    typeof existing === "object" && existing !== null ? { ...existing } : {};
  for (const model of models) {
    if (model.contextWindow < MIN_COMPACT_WINDOW) continue;
    const current = modelSettings[model.slug];
    modelSettings[model.slug] = {
      ...(typeof current === "object" && current !== null ? current : {}),
      autoCompactWindow: Math.min(model.contextWindow, MAX_COMPACT_WINDOW),
    };
  }
  return { ...settings, modelSettings };
}

export const makeClaudeLocalModels = Effect.fn("makeClaudeLocalModels")(function* (input: {
  readonly instanceId: string;
  readonly config: ClaudeSettings;
  readonly stateDir: string;
  readonly logsDir: string;
  readonly homeDirectory: string;
  readonly platform: NodeJS.Platform;
}) {
  const serverPath = input.config.localServerPath.trim();
  if (serverPath.length === 0) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const folders = input.config.localModelFolders
    .split(/\r?\n/)
    .map((folder) => folder.trim())
    .filter((folder) => folder.length > 0)
    .map((folder) => expandHomePath(folder, input.homeDirectory));
  const homePath =
    input.config.homePath.trim().length > 0
      ? expandHomePath(input.config.homePath, input.homeDirectory)
      : path.join(input.stateDir, "claude-local", input.instanceId);
  const settingsFile = path.join(homePath, "settings.json");
  const listModels = () => scanLocalModels(folders);

  const syncCompactWindows = Effect.fn("syncLocalCompactWindows")(function* (
    models: ReadonlyArray<LocalModel>,
  ) {
    yield* fileSystem.makeDirectory(homePath, { recursive: true });
    // Only a missing file starts from {}: replacing one that cannot be read or parsed would drop
    // the user's permissions, hooks and plugins. Such a failure ends the sync before the write.
    const raw = yield* fileSystem
      .readFileString(settingsFile)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")));
    const current = yield* decodeSettingsJson(raw);
    const next = withLocalCompactWindows(current, models);
    const [before, after] = yield* Effect.all([
      encodeSettingsJson(current),
      encodeSettingsJson(next),
    ]);
    if (after !== before || raw.trim() === "{}") {
      yield* fileSystem.writeFileString(settingsFile, `${after}\n`);
    }
  });

  const proxy = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startLocalModelProxy({
        binaryPath: expandHomePath(serverPath, input.homeDirectory),
        port: Number(input.config.localServerPort) || DEFAULT_PORT,
        idleMinutes:
          input.config.localIdleMinutes === ""
            ? DEFAULT_IDLE_MINUTES
            : Number(input.config.localIdleMinutes),
        logFile: path.join(input.logsDir, `local-model-${input.instanceId}.log`),
        platform: input.platform,
        listModels,
      }),
    ),
    (started) => Effect.promise(() => started.close()),
  );

  const catalog = Effect.promise(listModels).pipe(
    Effect.tap((models) =>
      syncCompactWindows(models).pipe(
        // The models still work; only Claude Code's compaction keeps its own idea of the window.
        Effect.catch((cause) =>
          Effect.logWarning("local model compact windows not written", { settingsFile, cause }),
        ),
      ),
    ),
    Effect.map(localModelCatalog),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  yield* catalog;

  return {
    homePath,
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: proxy.url, sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "local", sensitive: false },
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
    ],
    catalog,
  } satisfies ClaudeLocalModels;
});
