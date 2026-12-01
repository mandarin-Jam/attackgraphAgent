// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { menuItemsFor, TaskContextMenu } from "./TaskContextMenu.js";

afterEach(() => {
  cleanup();
});

describe("menuItemsFor", () => {
  it("only allows pause while running", () => {
    const items = menuItemsFor("running");
    expect(items.find((item) => item.action === "pause")?.disabled).toBe(false);
    expect(items.find((item) => item.action === "resume")?.disabled).toBe(true);
    expect(items.find((item) => item.action === "cancel")?.disabled).toBe(false);
  });

  it("allows resume when pending or paused", () => {
    for (const status of ["pending", "paused"]) {
      expect(menuItemsFor(status).find((item) => item.action === "resume")?.disabled).toBe(false);
    }
  });

  it("disables everything once the task is finished", () => {
    for (const status of ["completed", "cancelled"]) {
      expect(menuItemsFor(status).every((item) => item.disabled)).toBe(true);
    }
  });
});

describe("TaskContextMenu", () => {
  const renderMenu = (overrides: Partial<Parameters<typeof TaskContextMenu>[0]> = {}) => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(
      <TaskContextMenu
        x={100}
        y={200}
        status="running"
        items={menuItemsFor("running")}
        onSelect={onSelect}
        onClose={onClose}
        {...overrides}
      />,
    );
    return { onSelect, onClose };
  };

  it("renders one menuitem per action", () => {
    renderMenu();
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
  });

  it("reports the chosen action and then closes", () => {
    const { onSelect, onClose } = renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "暂停" }));
    expect(onSelect).toHaveBeenCalledWith("pause");
    expect(onClose).toHaveBeenCalled();
  });

  it("does not fire a disabled action", () => {
    const { onSelect } = renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "恢复" }));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("closes on Escape", () => {
    const { onClose } = renderMenu();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("closes when clicking outside", () => {
    const { onClose } = renderMenu();
    fireEvent.pointerDown(document.body, { button: 0 });
    expect(onClose).toHaveBeenCalled();
  });

  it("stays open when another right-click happens", () => {
    const { onClose } = renderMenu();
    fireEvent.pointerDown(document.body, { button: 2 });
    expect(onClose).not.toHaveBeenCalled();
  });
});
