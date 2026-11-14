import { AttackgraphError, type Budget } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { BudgetTracker, pricingForModel } from "./budget.js";

const budget: Budget = { max_usd: 1, max_turns: 3 };

describe("BudgetTracker", () => {
  it("counts turns and rejects the turn after the limit", () => {
    const tracker = new BudgetTracker(budget);
    tracker.recordTurn();
    tracker.recordTurn();
    tracker.recordTurn();
    expect(tracker.remainingTurns()).toBe(0);

    expect(() => tracker.recordTurn()).toThrow(AttackgraphError);
    expect(tracker.snapshot().turns).toBe(3);
  });

  it("accumulates tokens without pricing", () => {
    const tracker = new BudgetTracker(budget);
    tracker.recordUsage({ inputTokens: 1200, outputTokens: 300 });
    tracker.recordUsage({ inputTokens: 800, outputTokens: 200 });
    expect(tracker.snapshot()).toMatchObject({
      inputTokens: 2000,
      outputTokens: 500,
      usd: 0,
    });
    expect(tracker.remainingUsd()).toBeNull();
    expect(() => tracker.assertWithinBudget()).not.toThrow();
  });

  it("estimates spend from per-million pricing", () => {
    const tracker = new BudgetTracker(budget, {
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 10,
    });
    tracker.recordUsage({ inputTokens: 250_000, outputTokens: 40_000 });
    // 0.5 + 0.4
    expect(tracker.snapshot().usd).toBeCloseTo(0.9, 10);
    expect(tracker.remainingUsd()).toBeCloseTo(0.1, 10);
    tracker.assertWithinBudget();

    tracker.recordUsage({ inputTokens: 100_000, outputTokens: 0 });
    expect(() => tracker.assertWithinBudget()).toThrow(/最大预算/);
  });

  it("ignores negative and fractional token counts defensively", () => {
    const tracker = new BudgetTracker(budget);
    tracker.recordUsage({ inputTokens: -50, outputTokens: 3.9 });
    expect(tracker.snapshot().inputTokens).toBe(0);
    expect(tracker.snapshot().outputTokens).toBe(3);
  });

  it("rejects non-positive budgets", () => {
    expect(() => new BudgetTracker({ max_usd: 0, max_turns: 3 })).toThrow(AttackgraphError);
  });

  it("looks up optional pricing by model name", () => {
    const table = {
      "gpt-5": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 },
    };
    expect(pricingForModel(table, "gpt-5")).toEqual(table["gpt-5"]);
    expect(pricingForModel(table, "other")).toBeUndefined();
  });
});
