// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { THEME_STORAGE_KEY, useTheme } from "./theme.js";

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("useTheme", () => {
  it("defaults to dark and persists the applied mode", () => {
    const { result } = renderHook(() => useTheme());
    expect(result.current.mode).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
  });

  it("toggles between light and dark", () => {
    const { result } = renderHook(() => useTheme());
    act(() => result.current.toggle());
    expect(result.current.mode).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    act(() => result.current.toggle());
    expect(result.current.mode).toBe("dark");
  });

  it("restores a stored preference", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    const { result } = renderHook(() => useTheme());
    expect(result.current.mode).toBe("light");
  });
});
