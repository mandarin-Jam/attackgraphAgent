// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FloatingDialog } from "./FloatingDialog.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** jsdom has no PointerEvent constructor; build events with the fields React reads. */
function firePointer(
  element: Element,
  type: string,
  init: { pointerId: number; clientX: number; clientY: number; button?: number },
): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  for (const [key, value] of Object.entries(init)) {
    Object.defineProperty(event, key, { value });
  }
  fireEvent(element, event);
}

function renderDialog() {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const left = Number.parseFloat(this.style.left) || 0;
    const top = Number.parseFloat(this.style.top) || 0;
    return {
      x: left,
      y: top,
      top,
      left,
      right: left + 480,
      bottom: top + 320,
      width: 480,
      height: 320,
      toJSON: () => undefined,
    };
  });
  render(
    <FloatingDialog titleId="floating-title">
      <header className="modal-header">
        <h3 id="floating-title">浮动面板</h3>
        <button type="button">关闭</button>
      </header>
      <p>面板内容</p>
    </FloatingDialog>,
  );
  return screen.getByRole("dialog");
}

describe("FloatingDialog", () => {
  it("renders without a blocking backdrop and starts inside the viewport", () => {
    const dialog = renderDialog();

    expect(document.querySelector(".modal-backdrop")).toBeNull();
    expect(dialog.className).toContain("floating-dialog");
    expect(dialog.style.left).toBe("520px");
    expect(dialog.style.top).toBe("92.16px");
  });

  it("moves when the title bar is dragged and ignores drags from buttons", () => {
    const dialog = renderDialog();
    const header = dialog.querySelector(".modal-header");

    firePointer(header as HTMLElement, "pointerdown", {
      button: 0,
      pointerId: 1,
      clientX: 600,
      clientY: 100,
    });
    firePointer(dialog, "pointermove", { pointerId: 1, clientX: 500, clientY: 150 });

    expect(dialog.style.left).toBe("420px");
    expect(dialog.style.top).toBe("142.16px");
    expect(dialog.className).toContain("is-dragging");

    firePointer(dialog, "pointerup", { pointerId: 1, clientX: 500, clientY: 150 });
    expect(dialog.className).not.toContain("is-dragging");

    firePointer(screen.getByRole("button", { name: "关闭" }), "pointerdown", {
      button: 0,
      pointerId: 2,
      clientX: 900,
      clientY: 500,
    });
    firePointer(dialog, "pointermove", { pointerId: 2, clientX: 100, clientY: 100 });
    expect(dialog.style.left).toBe("420px");
  });

  it("keeps the header reachable when dragged past the viewport edge", () => {
    const dialog = renderDialog();

    firePointer(dialog.querySelector(".modal-header") as HTMLElement, "pointerdown", {
      button: 0,
      pointerId: 1,
      clientX: 600,
      clientY: 100,
    });
    firePointer(dialog, "pointermove", { pointerId: 1, clientX: 10000, clientY: 10000 });

    expect(dialog.style.left).toBe("532px");
    expect(dialog.style.top).toBe("720px");
  });
});
