import { describe, expect, it } from "vite-plus/test";

import { compareFromTurns, resolveCheckpointRange } from "./checkpointRange";

const turns = [1, 2, 3, 4].map((count) => ({ runId: `r${count}`, checkpointTurnCount: count }));

describe("resolveCheckpointRange", () => {
  it("defaults to the previous turn", () => {
    expect(resolveCheckpointRange(turns[3]!, turns, undefined)).toEqual({
      fromTurnCount: 3,
      toTurnCount: 4,
      fromTurn: null,
    });
  });

  it("starts before the chosen earlier turn", () => {
    const range = resolveCheckpointRange(turns[3]!, turns, "r2");
    expect([range.fromTurnCount, range.toTurnCount, range.fromTurn?.runId]).toEqual([1, 4, "r2"]);
  });

  it("ignores a from turn that is not earlier or no longer exists", () => {
    expect(resolveCheckpointRange(turns[1]!, turns, "r4").fromTurn).toBeNull();
    expect(resolveCheckpointRange(turns[1]!, turns, "r2").fromTurn).toBeNull();
    expect(resolveCheckpointRange(turns[1]!, turns, "gone").fromTurn).toBeNull();
  });

  it("offers every earlier turn to compare from, the one before the selected turn too", () => {
    const offered = compareFromTurns(turns[3]!, turns);
    expect(offered.map((turn) => turn.runId)).toEqual(["r1", "r2", "r3"]);
    // Each offer is a range of its own: r3 covers turns 3 and 4, which "previous" (4 alone) does not.
    expect(
      offered.map((turn) => resolveCheckpointRange(turns[3]!, turns, turn.runId).fromTurnCount),
    ).toEqual([0, 1, 2]);
  });
});
