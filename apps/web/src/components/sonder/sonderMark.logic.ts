import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

export type SonderMarkState = {
  lit: number;
  pulse: boolean;
  diamond: "off" | "on" | "warn";
  diamondFill: number;
};

export type SonderMarkInput = {
  planSteps: { status: "pending" | "running" | "completed" }[] | null;
  working: boolean;
  needsUser: boolean;
  contextPercent: number | null;
};

export type BiscuitHole = { cx: number; cy: number; r: number };
export type SonderCut = "master" | "small";

export const SONDER_WARN_PERCENT = 80;

// The logo's eight docking holes, in >_ order (assets/prod/logo.svg, index.html boot mark).
const LOGO_HOLES = [
  [27, 33],
  [35, 41],
  [43, 49],
  [35, 57],
  [27, 65],
  [54, 65],
  [63, 65],
  [72, 65],
] as const;

// At 12-14 px the logo's holes are under a pixel, so the small cut spreads and enlarges them.
const HOLES: Record<SonderCut, readonly BiscuitHole[]> = {
  master: LOGO_HOLES.map(([cx, cy]) => ({ cx, cy, r: 3.8 })),
  small: LOGO_HOLES.map(([cx, cy]) => ({
    cx: 49.5 + (cx - 49.5) * 1.2,
    cy: 49 + (cy - 49) * 1.2,
    r: 4.8,
  })),
};

export const biscuitHoles = (cut: SonderCut): readonly BiscuitHole[] => HOLES[cut];

const litSquares = (done: number, total: number) =>
  total > 0 ? Math.round((8 * done) / total) : 0;

function buildMarkState(input: Omit<SonderMarkInput, "planSteps">, lit: number): SonderMarkState {
  const percent = input.contextPercent;
  return {
    lit,
    pulse: input.working,
    diamond: input.needsUser
      ? "on"
      : percent !== null && percent >= SONDER_WARN_PERCENT
        ? "warn"
        : "off",
    diamondFill: percent === null ? 0 : Math.min(1, Math.max(0, percent / 100)),
  };
}

export function deriveSonderMarkState(input: SonderMarkInput): SonderMarkState {
  const steps = input.planSteps ?? [];
  return buildMarkState(
    input,
    litSquares(steps.filter((step) => step.status === "completed").length, steps.length),
  );
}

export function shellMarkState(
  shell: Pick<
    EnvironmentThreadShell,
    | "planProgress"
    | "contextPercent"
    | "runtime"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
  >,
): SonderMarkState {
  const progress = shell.planProgress;
  return buildMarkState(
    {
      working: shell.runtime?.status === "running",
      needsUser:
        shell.hasPendingApprovals ||
        shell.hasPendingUserInput ||
        (shell.pendingSubagentRequest ?? null) !== null,
      contextPercent: shell.contextPercent ?? null,
    },
    progress ? litSquares(progress.done, progress.total) : 0,
  );
}
