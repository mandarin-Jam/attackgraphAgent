import { AttackgraphError } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { pricingForModel, UsageTracker } from "./usage.js";

describe("UsageTracker", () => {
  it("counts turns without a ceiling", () => {
    const tracker = new UsageTracker();
    for (let index = 0; index < 1000; index += 1) tracker.recordTurn();
    expect(tracker.snapshot().turns).toBe(1000);
  });

  it("rejects non-positive turn counts", () => {
    const tracker = new UsageTracker();
    expect(() => tracker.recordTurn(0)).toThrow(AttackgraphError);
    expect(() => tracker.recordTurn(-1)).toThrow(AttackgraphError);
    expect(() => tracker.recordTurn(1.5)).toThrow(AttackgraphError);
  });

  it("accumulates tokens without pricing", () => {
    const tracker = new UsageTracker();
    tracker.recordUsage({ inputTokens: 1200, outputTokens: 300 });
    tracker.recordUsage({ inputTokens: 800, outputTokens: 200 });
    expect(tracker.snapshot()).toMatchObject({
      inputTokens: 2000,
      outputTokens: 500,
      usd: 0,
    });
  });

  it("estimates spend from per-million pricing", () => {
    const tracker = new UsageTracker({
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 10,
    });
    tracker.recordUsage({ inputTokens: 250_000, outputTokens: 40_000 });
    // 0.5 + 0.4
    expect(tracker.snapshot().usd).toBeCloseTo(0.9, 10);
  });

  it("ignores negative and fractional token counts defensively", () => {
    const tracker = new UsageTracker();
    tracker.recordUsage({ inputTokens: -50, outputTokens: 3.9 });
    expect(tracker.snapshot().inputTokens).toBe(0);
    expect(tracker.snapshot().outputTokens).toBe(3);
  });

  it("looks up optional pricing by model name", () => {
    const table = {
      "gpt-5": { inputPerMillionUsd: 1, outputPerMillionUsd: 2 },
    };
    expect(pricingForModel(table, "gpt-5")).toEqual(table["gpt-5"]);
    expect(pricingForModel(table, "other")).toBeUndefined();
  });
});
