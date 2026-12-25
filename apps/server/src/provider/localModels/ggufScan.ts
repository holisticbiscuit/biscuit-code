// oxlint-disable effecttsgo/node-builtin-import -- streams a partial GGUF header with positioned reads, which Effect FileSystem does not expose.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export interface GgufInfo {
  readonly name: string | null;
  readonly contextLength: number | null;
}

export interface LocalModel {
  /** Sent to Claude Code as the model name; the proxy maps it back to `path` and `contextWindow`. */
  readonly slug: string;
  readonly name: string;
  readonly path: string;
  readonly contextWindow: number;
}

/** The fast default: larger windows push model layers off a 16 GB GPU. */
const DEFAULT_LOCAL_CONTEXT_WINDOW = 262_144;
const FALLBACK_CONTEXT_WINDOW = 8_192;
const CHUNK_BYTES = 1 << 20;
// Lengths and counts come from the file. Real headers stay far below these, and a corrupt or
// hostile one must not size a buffer or keep the scan reading through gigabytes of weights.
const MAX_HEADER_BYTES = 64 * CHUNK_BYTES;
const MAX_KEYS = 65_536;
// GGUF scalar sizes by type id; 8 is string, 9 is array.
const SCALAR_BYTES: Readonly<Record<number, number>> = {
  0: 1,
  1: 1,
  2: 2,
  3: 2,
  4: 4,
  5: 4,
  6: 4,
  7: 1,
  10: 8,
  11: 8,
  12: 8,
};

class Reader {
  private buffer = Buffer.alloc(0);
  private offset = 0;
  private filePosition = 0;
  private consumed = 0;
  private readonly file: NodeFSP.FileHandle;
  constructor(file: NodeFSP.FileHandle) {
    this.file = file;
  }

  private async ensure(bytes: number) {
    while (this.buffer.length - this.offset < bytes) {
      const chunk = Buffer.alloc(Math.max(CHUNK_BYTES, bytes));
      const { bytesRead } = await this.file.read(chunk, 0, chunk.length, this.filePosition);
      if (bytesRead === 0) throw new Error("Unexpected end of GGUF header");
      this.filePosition += bytesRead;
      this.buffer = Buffer.concat([
        this.buffer.subarray(this.offset),
        chunk.subarray(0, bytesRead),
      ]);
      this.offset = 0;
    }
  }

  async bytes(count: number) {
    this.consumed += count;
    if (this.consumed > MAX_HEADER_BYTES) throw new Error("GGUF header too large");
    await this.ensure(count);
    const out = this.buffer.subarray(this.offset, this.offset + count);
    this.offset += count;
    return out;
  }

  async u32() {
    return (await this.bytes(4)).readUInt32LE(0);
  }

  async u64() {
    return Number((await this.bytes(8)).readBigUInt64LE(0));
  }

  async string() {
    return (await this.bytes(await this.u64())).toString("utf8");
  }

  async skip(type: number): Promise<void> {
    if (type === 8) {
      await this.bytes(await this.u64());
      return;
    }
    if (type === 9) {
      const itemType = await this.u32();
      const count = await this.u64();
      const size = SCALAR_BYTES[itemType];
      if (size !== undefined) {
        await this.bytes(size * count);
        return;
      }
      for (let index = 0; index < count; index++) await this.skip(itemType);
      return;
    }
    const size = SCALAR_BYTES[type];
    if (size === undefined) throw new Error(`Unknown GGUF value type ${type}`);
    await this.bytes(size);
  }

  async integer(type: number) {
    switch (type) {
      case 4:
        return (await this.bytes(4)).readUInt32LE(0);
      case 5:
        return (await this.bytes(4)).readInt32LE(0);
      case 10:
        return Number((await this.bytes(8)).readBigUInt64LE(0));
      case 11:
        return Number((await this.bytes(8)).readBigInt64LE(0));
      default:
        // Any other type still has to be read past, or the next key starts inside this value.
        await this.skip(type);
        return null;
    }
  }
}

export async function readGgufInfo(path: string): Promise<GgufInfo> {
  const file = await NodeFSP.open(path, "r");
  try {
    const reader = new Reader(file);
    if ((await reader.bytes(4)).toString("latin1") !== "GGUF") throw new Error("Not a GGUF file");
    await reader.u32();
    await reader.u64();
    const keyCount = await reader.u64();
    if (keyCount > MAX_KEYS) throw new Error("GGUF key count is not plausible");
    let architecture: string | null = null;
    let name: string | null = null;
    let contextLength: number | null = null;
    for (let index = 0; index < keyCount; index++) {
      const key = await reader.string();
      const type = await reader.u32();
      if (type === 8 && (key === "general.architecture" || key === "general.name")) {
        const value = await reader.string();
        if (key === "general.name") name = value.trim() || null;
        else architecture = value;
      } else if (key.endsWith(".context_length") && key === `${architecture}.context_length`) {
        contextLength = await reader.integer(type);
      } else {
        await reader.skip(type);
      }
      if (name !== null && contextLength !== null) break;
    }
    return { name, contextLength };
  } finally {
    await file.close();
  }
}

function windowLabel(tokens: number) {
  return tokens % 1_048_576 === 0 ? `${tokens / 1_048_576}M` : `${Math.round(tokens / 1024)}K`;
}

function slugBase(fileName: string) {
  return fileName
    .replace(/\.gguf$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function localModelEntries(path: string, info: GgufInfo): LocalModel[] {
  const base = slugBase(NodePath.basename(path));
  const name = info.name ?? NodePath.basename(path).replace(/\.gguf$/i, "");
  // The number comes from the file; one that is no size would be passed to the server as is.
  const trained =
    info.contextLength !== null && info.contextLength > 0
      ? info.contextLength
      : FALLBACK_CONTEXT_WINDOW;
  const windows =
    trained > DEFAULT_LOCAL_CONTEXT_WINDOW ? [DEFAULT_LOCAL_CONTEXT_WINDOW, trained] : [trained];
  return windows.map((contextWindow) => {
    const label = windowLabel(contextWindow);
    return {
      slug: `${base}-${label.toLowerCase()}`,
      name: `${name} · ${label}`,
      path,
      contextWindow,
    };
  });
}

// Split shards after the first and vision projectors are not loadable models on their own.
const isLoadableModelFile = (fileName: string) =>
  /\.gguf$/i.test(fileName) &&
  !/^mmproj/i.test(fileName) &&
  Number(/-(\d+)-of-\d+\.gguf$/i.exec(fileName)?.[1] ?? 1) <= 1;

async function listModelFiles(folder: string, depth: number): Promise<string[]> {
  const entries = await NodeFSP.readdir(folder, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const path = NodePath.join(folder, entry.name);
    if (entry.isFile() && isLoadableModelFile(entry.name)) files.push(path);
    else if (entry.isDirectory() && depth > 0)
      files.push(...(await listModelFiles(path, depth - 1)));
  }
  return files;
}

// Requests rescan the folders, so headers are reread only when a file changes.
const infoCache = new Map<string, { readonly stamp: string; readonly info: GgufInfo | null }>();

async function cachedGgufInfo(path: string) {
  const stat = await NodeFSP.stat(path).catch(() => null);
  if (!stat) return null;
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const cached = infoCache.get(path);
  if (cached?.stamp === stamp) return cached.info;
  const info = await readGgufInfo(path).catch(() => null);
  infoCache.set(path, { stamp, info });
  return info;
}

/** Finds GGUF models up to two folder levels below each folder; unreadable files are skipped. */
export async function scanLocalModels(folders: ReadonlyArray<string>): Promise<LocalModel[]> {
  const models: LocalModel[] = [];
  const seen = new Set<string>();
  for (const folder of folders) {
    for (const path of await listModelFiles(folder, 2)) {
      const info = await cachedGgufInfo(path);
      if (!info) continue;
      for (const model of localModelEntries(path, info)) {
        if (seen.has(model.slug)) continue;
        seen.add(model.slug);
        models.push(model);
      }
    }
  }
  return models;
}
