import { describe, expect, it } from "vitest";
import { isBenignRuntimeError } from "./benign-errors.js";

describe("isBenignRuntimeError", () => {
  it("recognizes ResizeObserver loop warnings", () => {
    expect(
      isBenignRuntimeError("ResizeObserver loop completed with undelivered notifications."),
    ).toBe(true);
    expect(isBenignRuntimeError("ResizeObserver loop limit exceeded")).toBe(true);
    expect(
      isBenignRuntimeError("  ResizeObserver loop completed with undelivered notifications  "),
    ).toBe(true);
  });

  it("keeps real errors reportable", () => {
    expect(isBenignRuntimeError("Cannot read properties of undefined (reading 'id')")).toBe(false);
    expect(isBenignRuntimeError("ResizeObserver is not defined")).toBe(false);
    expect(isBenignRuntimeError("")).toBe(false);
  });
});
