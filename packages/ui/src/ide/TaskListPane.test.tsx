// @vitest-environment jsdom
import type { TaskRecord } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskListPane } from "./TaskListPane.js";

afterEach(() => {
  cleanup();
});

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "t-1",
    name: "ctf",
    targets: ["https://example.com"],
    model: "m",
    status: "running",
    createdAt: "2026-12-02T00:00:00.000Z",
    runDir: "/runs/t-1",
    chains: ["composer"],
    ...overrides,
  };
}

describe("TaskListPane context menu state", () => {
  it("shows the current status in the menu header", () => {
    render(
      <TaskListPane
        tasks={[task()]}
        activeTaskId={null}
        loading={false}
        onOpen={vi.fn()}
        onAction={vi.fn()}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "ctf" }), {
      clientX: 10,
      clientY: 10,
    });
    expect(screen.getByText("状态：运行中")).toBeTruthy();
  });

  it("enables only actions that match the status", () => {
    render(
      <TaskListPane
        tasks={[task({ status: "completed" })]}
        activeTaskId={null}
        loading={false}
        onOpen={vi.fn()}
        onAction={vi.fn()}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "ctf" }), {
      clientX: 10,
      clientY: 10,
    });
    expect(screen.getByText("状态：已总结")).toBeTruthy();
    // A completed task may still be resumed, archived, or discarded.
    expect((screen.getByRole("menuitem", { name: "暂停" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    for (const label of ["恢复", "取消"]) {
      expect((screen.getByRole("menuitem", { name: label }) as HTMLButtonElement).disabled).toBe(
        false,
      );
    }
    expect((screen.getByRole("menuitem", { name: /归档/ }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("picks up a fresh status from onRefreshTask", async () => {
    const onRefreshTask = vi.fn(async () => task({ status: "paused" }));
    render(
      <TaskListPane
        tasks={[task({ status: "running" })]}
        activeTaskId={null}
        loading={false}
        onOpen={vi.fn()}
        onAction={vi.fn()}
        onRefreshTask={onRefreshTask}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "ctf" }), {
      clientX: 10,
      clientY: 10,
    });
    await waitFor(() => expect(screen.getByText("状态：已暂停")).toBeTruthy());
    expect(onRefreshTask).toHaveBeenCalledWith("t-1");
  });

  it("follows task updates that arrive while the menu is open", () => {
    const { rerender } = render(
      <TaskListPane
        tasks={[task({ status: "running" })]}
        activeTaskId={null}
        loading={false}
        onOpen={vi.fn()}
        onAction={vi.fn()}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "ctf" }), {
      clientX: 10,
      clientY: 10,
    });
    expect(screen.getByText("状态：运行中")).toBeTruthy();

    rerender(
      <TaskListPane
        tasks={[task({ status: "cancelled" })]}
        activeTaskId={null}
        loading={false}
        onOpen={vi.fn()}
        onAction={vi.fn()}
      />,
    );
    expect(screen.getByText("状态：已取消")).toBeTruthy();
  });

  it("keeps the snapshot when the refresh fails", async () => {
    render(
      <TaskListPane
        tasks={[task({ status: "running" })]}
        activeTaskId={null}
        loading={false}
        onOpen={vi.fn()}
        onAction={vi.fn()}
        onRefreshTask={vi.fn(async () => {
          throw new Error("offline");
        })}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "ctf" }), {
      clientX: 10,
      clientY: 10,
    });
    await waitFor(() => expect(screen.getByText("状态：运行中")).toBeTruthy());
  });
});
