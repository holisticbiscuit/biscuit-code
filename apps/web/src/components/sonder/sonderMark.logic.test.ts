import { describe, expect, it } from "vite-plus/test";

import { biscuitHoles, deriveSonderMarkState, shellMarkState } from "./sonderMark.logic";

const base = { planSteps: null, working: false, needsUser: false, contextPercent: null };
const steps = (done: number, total: number) =>
  Array.from({ length: total }, (_, i) => ({
    status: i < done ? ("completed" as const) : ("pending" as const),
  }));

describe("deriveSonderMarkState", () => {
  it("is dim and empty with no plan, idle, nothing pending", () => {
    expect(deriveSonderMarkState(base)).toEqual({
      lit: 0,
      pulse: false,
      diamond: "off",
      diamondFill: 0,
    });
  });

  it("pulses while working with no plan", () => {
    expect(deriveSonderMarkState({ ...base, working: true })).toMatchObject({
      lit: 0,
      pulse: true,
    });
  });

  it("lights squares by plan progress", () => {
    expect(deriveSonderMarkState({ ...base, planSteps: steps(3, 4) }).lit).toBe(6);
    expect(deriveSonderMarkState({ ...base, planSteps: [] }).lit).toBe(0);
  });

  it("derives the diamond from needsUser and context", () => {
    expect(deriveSonderMarkState({ ...base, needsUser: true }).diamond).toBe("on");
    expect(deriveSonderMarkState({ ...base, contextPercent: 85 }).diamond).toBe("warn");
    expect(deriveSonderMarkState({ ...base, contextPercent: 85, needsUser: true }).diamond).toBe(
      "on",
    );
    expect(deriveSonderMarkState({ ...base, contextPercent: 50 }).diamondFill).toBe(0.5);
    expect(deriveSonderMarkState({ ...base, contextPercent: null }).diamondFill).toBe(0);
  });
});

describe("biscuitHoles", () => {
  it.each(["master", "small"] as const)(
    "keeps the %s cut's 8 holes apart and inside the biscuit",
    (cut) => {
      const holes = biscuitHoles(cut);
      expect(holes).toHaveLength(8);
      for (const [i, hole] of holes.entries()) {
        expect(Math.hypot(hole.cx - 50, hole.cy - 50) + hole.r).toBeLessThan(40);
        for (const other of holes.slice(i + 1)) {
          expect(Math.hypot(hole.cx - other.cx, hole.cy - other.cy)).toBeGreaterThan(
            hole.r + other.r,
          );
        }
      }
    },
  );
});

describe("shellMarkState", () => {
  const shell = {
    planProgress: null,
    contextPercent: null,
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
  };

  it("is dim and empty for a shell with no plan, usage or request", () => {
    expect(shellMarkState(shell)).toEqual({ lit: 0, pulse: false, diamond: "off", diamondFill: 0 });
  });

  it("lights squares from plan progress and fills the diamond from context percent", () => {
    expect(
      shellMarkState({ ...shell, planProgress: { done: 3, total: 4 }, contextPercent: 25 }),
    ).toEqual({ lit: 6, pulse: false, diamond: "off", diamondFill: 0.25 });
  });

  it("needs the user for approvals, questions and subagent requests", () => {
    for (const patch of [
      { hasPendingApprovals: true },
      { hasPendingUserInput: true },
      { pendingSubagentRequest: "approval" as const },
    ]) {
      expect(shellMarkState({ ...shell, ...patch }).diamond).toBe("on");
    }
  });
});
