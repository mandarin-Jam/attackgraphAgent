// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { clampPaneSize, usePaneResize } from "./usePaneResize.js";

afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty("--test-width");
});

function Harness({ invert = false, axis = "x" }: { invert?: boolean; axis?: "x" | "y" }) {
  const handle = usePaneResize({
    initial: 300,
    limits: { min: 200, max: 400 },
    invert,
    axis,
    cssVar: "--test-width",
  });
  return (
    <button
      type="button"
      onPointerDown={handle.onPointerDown}
      aria-label="drag"
      data-size={handle.size}
    >
      {handle.size}
    </button>
  );
}

describe("clampPaneSize", () => {
  it("keeps the size inside the limits", () => {
    expect(clampPaneSize(50, { min: 200, max: 400 })).toBe(200);
    expect(clampPaneSize(999, { min: 200, max: 400 })).toBe(400);
    expect(clampPaneSize(301.6, { min: 200, max: 400 })).toBe(302);
  });
});

describe("usePaneResize", () => {
  it("writes the initial width to the css variable", () => {
    render(<Harness />);
    expect(document.documentElement.style.getPropertyValue("--test-width")).toBe("300px");
  });

  it("grows when dragged right and clamps at the max", () => {
    render(<Harness />);
    const handle = screen.getByLabelText("drag");
    fireEvent.pointerDown(handle, { button: 0, clientX: 500 });
    fireEvent.pointerMove(window, { clientX: 560 });
    expect(handle.getAttribute("data-size")).toBe("360");
    fireEvent.pointerMove(window, { clientX: 9000 });
    expect(handle.getAttribute("data-size")).toBe("400");
    fireEvent.pointerUp(window);
  });

  it("shrinks the inverted (right) pane when dragged right", () => {
    render(<Harness invert />);
    const handle = screen.getByLabelText("drag");
    fireEvent.pointerDown(handle, { button: 0, clientX: 500 });
    fireEvent.pointerMove(window, { clientX: 580 });
    expect(handle.getAttribute("data-size")).toBe("220");
    fireEvent.pointerUp(window);
  });

  it("follows the vertical axis for bottom panels", () => {
    render(<Harness axis="y" invert />);
    const handle = screen.getByLabelText("drag");
    fireEvent.pointerDown(handle, { button: 0, clientY: 600 });
    // 向上拖 80px → 反向后高度 +80。
    fireEvent.pointerMove(window, { clientY: 520 });
    expect(handle.getAttribute("data-size")).toBe("380");
    fireEvent.pointerUp(window);
  });
});
