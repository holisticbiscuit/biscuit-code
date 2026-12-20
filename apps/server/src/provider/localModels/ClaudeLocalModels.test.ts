import { describe, expect, it } from "@effect/vitest";

import { resolveClaudeCatalogContextWindowTokens } from "../ClaudeModelCatalog.ts";
import { localModelCatalog, withLocalCompactWindows } from "./ClaudeLocalModels.ts";

const models = [
  { slug: "m-256k", name: "M · 256K", path: "m.gguf", contextWindow: 262144 },
  { slug: "m-1m", name: "M · 1M", path: "m.gguf", contextWindow: 1048576 },
  { slug: "s-32k", name: "S · 32K", path: "s.gguf", contextWindow: 32768 },
];

describe("ClaudeLocalModels", () => {
  it("gives each local model its own context window in the catalog", () => {
    const catalog = localModelCatalog(models);
    expect(catalog.models.map((entry) => entry.model.slug)).toEqual(["m-256k", "m-1m", "s-32k"]);
    expect(
      resolveClaudeCatalogContextWindowTokens(catalog, {
        instanceId: "local",
        model: "m-1m",
      } as never),
    ).toBe(1048576);
  });

  it("caps compaction at 1M, skips windows Claude cannot compact at, and keeps other settings", () => {
    expect(
      withLocalCompactWindows(
        {
          theme: "dark",
          modelSettings: { other: { autoCompactWindow: 300000 }, "m-256k": { x: 1 } },
        },
        models,
      ),
    ).toEqual({
      theme: "dark",
      modelSettings: {
        other: { autoCompactWindow: 300000 },
        "m-256k": { x: 1, autoCompactWindow: 262144 },
        "m-1m": { autoCompactWindow: 1000000 },
      },
    });
  });
});
