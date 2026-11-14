import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AttackgraphError, formatZodError, isAttackgraphError } from "./errors.js";

describe("AttackgraphError", () => {
  it("serializes code, message, and details", () => {
    const error = new AttackgraphError("CONFLICT", "chain already running", { chain: "a" });
    expect(error.toJSON()).toEqual({
      code: "CONFLICT",
      message: "chain already running",
      details: { chain: "a" },
    });
  });

  it("omits details when absent", () => {
    expect(new AttackgraphError("NOT_FOUND", "missing").toJSON()).toEqual({
      code: "NOT_FOUND",
      message: "missing",
    });
  });

  it("narrows unknown errors", () => {
    expect(isAttackgraphError(new AttackgraphError("INTERNAL_ERROR", "boom"))).toBe(true);
    expect(isAttackgraphError(new Error("boom"))).toBe(false);
  });
});

describe("formatZodError", () => {
  it("includes issue paths", () => {
    const schema = z.strictObject({ name: z.string().min(1) });
    const result = schema.safeParse({ name: "" });

    if (result.success) throw new Error("expected failure");
    expect(formatZodError(result.error)).toContain("name:");
  });
});
