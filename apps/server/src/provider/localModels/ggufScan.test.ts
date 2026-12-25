// oxlint-disable effecttsgo/node-builtin-import -- writes synthetic GGUF fixtures for the async scanner.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";

import { readGgufInfo, scanLocalModels } from "./ggufScan.ts";

function ggufString(value: string) {
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(bytes.length));
  return Buffer.concat([length, bytes]);
}

function u32(value: number) {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
}

function u64(value: bigint) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
}

// A GGUF v3 header: magic, version, tensor count, key count, then the keys.
function ggufHeader(kv: ReadonlyArray<Buffer>, keyCount = BigInt(kv.length)) {
  return Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0n), u64(keyCount), ...kv]);
}

// Header of a GGUF v3 file: a string array before the keys we read, like a real tokenizer list.
function fakeGguf(name: string, contextLength: number) {
  const arrayLength = Buffer.alloc(8);
  arrayLength.writeBigUInt64LE(3n);
  const kv = [
    Buffer.concat([ggufString("general.architecture"), u32(8), ggufString("test-arch")]),
    Buffer.concat([
      ggufString("tokenizer.ggml.tokens"),
      u32(9),
      u32(8),
      arrayLength,
      ggufString("a"),
      ggufString("b"),
      ggufString("c"),
    ]),
    Buffer.concat([ggufString("general.name"), u32(8), ggufString(name)]),
    Buffer.concat([ggufString("test-arch.context_length"), u32(4), u32(contextLength)]),
  ];
  return ggufHeader(kv);
}

describe("ggufScan", () => {
  let root = "";
  beforeAll(async () => {
    root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "gguf-scan-"));
    await NodeFSP.mkdir(NodePath.join(root, "nested"));
    await NodeFSP.writeFile(NodePath.join(root, "Big-Model.gguf"), fakeGguf("Big Model", 1048576));
    await NodeFSP.writeFile(NodePath.join(root, "nested", "small.gguf"), fakeGguf("Small", 32768));
    await NodeFSP.writeFile(
      NodePath.join(root, "split-00002-of-00003.gguf"),
      fakeGguf("Split", 8192),
    );
    await NodeFSP.writeFile(NodePath.join(root, "mmproj-big.gguf"), fakeGguf("Proj", 8192));
    await NodeFSP.writeFile(
      NodePath.join(root, "split-00001-of-00003.gguf"),
      fakeGguf("Split", 8192),
    );
    await NodeFSP.writeFile(NodePath.join(root, "broken.gguf"), Buffer.from("nope"));
  });
  afterAll(() => NodeFSP.rm(root, { recursive: true, force: true }));

  it("reads name and context length past an array key", async () => {
    expect(await readGgufInfo(NodePath.join(root, "Big-Model.gguf"))).toEqual({
      name: "Big Model",
      contextLength: 1048576,
    });
  });

  it("reads on past a context length that is not an integer", async () => {
    const path = NodePath.join(root, "nested", "text-context.bin");
    await NodeFSP.writeFile(
      path,
      ggufHeader([
        Buffer.concat([ggufString("general.architecture"), u32(8), ggufString("test-arch")]),
        Buffer.concat([ggufString("test-arch.context_length"), u32(8), ggufString("4096")]),
        Buffer.concat([ggufString("general.name"), u32(8), ggufString("Named")]),
      ]),
    );
    expect(await readGgufInfo(path)).toEqual({ name: "Named", contextLength: null });
  });

  it("refuses lengths and counts no real header has, without reading them", async () => {
    const path = NodePath.join(root, "nested", "hostile.bin");
    // A key that claims to be 128 MiB long.
    await NodeFSP.writeFile(path, ggufHeader([u64(128n * 1024n * 1024n)]));
    await expect(readGgufInfo(path)).rejects.toThrow("GGUF header too large");
    await NodeFSP.writeFile(path, ggufHeader([], 1n << 40n));
    await expect(readGgufInfo(path)).rejects.toThrow("GGUF key count");
  });

  it("lists a default 256K entry and a max entry, skips shards, projectors and broken files", async () => {
    const models = await scanLocalModels([root, NodePath.join(root, "missing")]);
    expect(models.map(({ slug, name, contextWindow }) => ({ slug, name, contextWindow }))).toEqual([
      { slug: "big-model-256k", name: "Big Model · 256K", contextWindow: 262144 },
      { slug: "big-model-1m", name: "Big Model · 1M", contextWindow: 1048576 },
      { slug: "small-32k", name: "Small · 32K", contextWindow: 32768 },
      { slug: "split-00001-of-00003-8k", name: "Split · 8K", contextWindow: 8192 },
    ]);
    expect(models[0]?.path).toBe(NodePath.join(root, "Big-Model.gguf"));
  });
});
