interface RangeTurn {
  readonly runId: string;
  readonly checkpointTurnCount: number;
}

/**
 * The checkpoint range a turn diff covers. Without a usable `fromRunId` it is the turn alone;
 * with one it runs from before that earlier turn through the selected turn.
 */
export function resolveCheckpointRange(
  selected: RangeTurn,
  turns: ReadonlyArray<RangeTurn>,
  fromRunId: string | undefined,
): { fromTurnCount: number; toTurnCount: number; fromTurn: RangeTurn | null } {
  const toTurnCount = selected.checkpointTurnCount;
  const fromTurn =
    fromRunId === undefined ? undefined : turns.find((turn) => turn.runId === fromRunId);
  if (fromTurn && fromTurn.checkpointTurnCount < toTurnCount) {
    return { fromTurnCount: Math.max(0, fromTurn.checkpointTurnCount - 1), toTurnCount, fromTurn };
  }
  return { fromTurnCount: Math.max(0, toTurnCount - 1), toTurnCount, fromTurn: null };
}

/** The earlier turns a range ending at `selected` can start from; the range includes the one picked. */
export function compareFromTurns<T extends RangeTurn>(
  selected: RangeTurn,
  turns: ReadonlyArray<T>,
): T[] {
  return turns.filter((turn) => turn.checkpointTurnCount < selected.checkpointTurnCount);
}
