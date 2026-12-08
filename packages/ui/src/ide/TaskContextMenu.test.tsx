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

  it("allows resume when pending, paused, or completed", () => {
    for (const status of ["pending", "paused", "completed"]) {
      expect(menuItemsFor(status).find((item) => item.action === "resume")?.disabled).toBe(false);
    }
  });

  it("keeps the cancel label", () => {
    expect(menuItemsFor("running").find((item) => item.action === "cancel")?.label).toBe("取消");
  });

  it("keeps only delete enabled for terminal states", () => {
    for (const status of ["cancelled", "archived"]) {
      const enabled = menuItemsFor(status)
        .filter((item) => !item.disabled)
        .map((item) => item.action);
      expect(enabled).toEqual(["delete"]);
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
    expect(screen.getAllByRole("menuitem")).toHaveLength(5);
  });

  it("reports the chosen action and then closes", () => {
    const { onSelect, onClose } = renderMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "暂停" }));
    expect(onSelect).toHaveBeenCalledWith("pause");
    expect(onClose).toHaveBeenCalled();
  });

  it("exposes deletion for any task", () => {
    const { onSelect } = renderMenu({ status: "completed", items: menuItemsFor("completed") });
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    expect(onSelect).toHaveBeenCalledWith("delete");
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
