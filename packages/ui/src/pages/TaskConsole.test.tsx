// @vitest-environment jsdom
import type { TaskRecord } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sortTasks, TaskConsole, type TaskConsoleApi, taskActions } from "./TaskConsole.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "t-1",
    name: "任务一",
    targets: ["https://example.com"],
    mode: "single",
    model: "fake-model",
    status: "running",
    createdAt: "2026-11-14T00:00:00.000Z",
    runDir: "/runs/t-1",
    chains: ["t-1"],
    ...overrides,
  };
}

function fakeApi(tasks: TaskRecord[]): TaskConsoleApi {
  return {
    listTasks: vi.fn(async () => tasks),
    pauseTask: vi.fn(async (id: string) => tasks.find((item) => item.id === id) ?? task()),
    resumeTask: vi.fn(async (id: string) => tasks.find((item) => item.id === id) ?? task()),
    cancelTask: vi.fn(async (id: string) => tasks.find((item) => item.id === id) ?? task()),
    deleteTask: vi.fn(async (id: string) => {
      const index = tasks.findIndex((item) => item.id === id);
      if (index >= 0) tasks.splice(index, 1);
    }),
  };
}

describe("taskActions", () => {
  it("enables lifecycle actions per state", () => {
    expect(taskActions("running")).toEqual({
      canPause: true,
      canResume: false,
      canCancel: true,
    });
    expect(taskActions("paused")).toEqual({
      canPause: false,
      canResume: true,
      canCancel: true,
    });
    expect(taskActions("completed")).toEqual({
      canPause: false,
      canResume: false,
      canCancel: false,
    });
    expect(taskActions("pending").canResume).toBe(true);
  });
});

describe("sortTasks", () => {
  it("orders newest tasks first without mutating the input", () => {
    const older = task({ id: "old", createdAt: "2026-11-13T00:00:00.000Z" });
    const newer = task({ id: "new", createdAt: "2026-11-14T00:00:00.000Z" });
    const input = [older, newer];

    expect(sortTasks(input).map((item) => item.id)).toEqual(["new", "old"]);
    expect(input.map((item) => item.id)).toEqual(["old", "new"]);
  });
});

describe("TaskConsole", () => {
  it("renders tasks with status and state-aware actions", async () => {
    const tasks = [
      task(),
      task({ id: "t-2", name: "任务二", status: "paused", pauseReason: "user" }),
      task({ id: "t-3", name: "任务三", status: "completed" }),
    ];
    render(
      <TaskConsole
        client={fakeApi(tasks)}
        onSelectTask={() => undefined}
        pollIntervalMs={1_000_000}
      />,
    );

    expect(await screen.findByText("任务一")).toBeTruthy();
    expect(screen.getByText("运行中")).toBeTruthy();
    expect(screen.getByText("已暂停 (user)")).toBeTruthy();
    expect(screen.getByText("已完成")).toBeTruthy();

    const pauseButtons = screen.getAllByRole("button", { name: "暂停" }) as HTMLButtonElement[];
    expect(pauseButtons.map((button) => button.disabled)).toEqual([false, true, true]);
    const resumeButtons = screen.getAllByRole("button", { name: "恢复" }) as HTMLButtonElement[];
    expect(resumeButtons.map((button) => button.disabled)).toEqual([true, false, true]);
  });

  it("pauses a running task and refreshes the list", async () => {
    const tasks = [task()];
    const client = fakeApi(tasks);
    render(
      <TaskConsole client={client} onSelectTask={() => undefined} pollIntervalMs={1_000_000} />,
    );

    await screen.findByText("任务一");
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));

    await waitFor(() => expect(client.pauseTask).toHaveBeenCalledWith("t-1"));
    expect(client.listTasks).toHaveBeenCalledTimes(2);
    expect(screen.getByText("服务操作完成")).toBeTruthy();
  });

  it("deletes a task after confirmation and removes the row", async () => {
    const tasks = [task()];
    const client = fakeApi(tasks);
    vi.spyOn(globalThis, "confirm").mockReturnValue(true);
    render(
      <TaskConsole client={client} onSelectTask={() => undefined} pollIntervalMs={1_000_000} />,
    );

    await screen.findByText("任务一");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));

    await waitFor(() => expect(client.deleteTask).toHaveBeenCalledWith("t-1"));
    await waitFor(() => expect(screen.queryByText("任务一")).toBeNull());
    expect(screen.getByText(/暂无任务/)).toBeTruthy();
  });

  it("does not delete when the confirmation is dismissed", async () => {
    const client = fakeApi([task()]);
    vi.spyOn(globalThis, "confirm").mockReturnValue(false);
    render(
      <TaskConsole client={client} onSelectTask={() => undefined} pollIntervalMs={1_000_000} />,
    );

    await screen.findByText("任务一");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(client.deleteTask).not.toHaveBeenCalled();
  });

  it("surfaces loading errors and reports empty lists", async () => {
    const failing: TaskConsoleApi = {
      ...fakeApi([]),
      listTasks: vi.fn(async () => {
        throw new Error("服务不可达");
      }),
    };
    const { unmount } = render(
      <TaskConsole client={failing} onSelectTask={() => undefined} pollIntervalMs={1_000_000} />,
    );

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "服务不可达");
    unmount();

    render(
      <TaskConsole
        client={fakeApi([])}
        onSelectTask={() => undefined}
        pollIntervalMs={1_000_000}
      />,
    );
    expect(await screen.findByText(/暂无任务/)).toBeTruthy();
  });

  it("selects a task when its name is clicked", async () => {
    const onSelectTask = vi.fn();
    render(
      <TaskConsole
        client={fakeApi([task()])}
        onSelectTask={onSelectTask}
        pollIntervalMs={1_000_000}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "任务一" }));
    expect(onSelectTask).toHaveBeenCalledWith(expect.objectContaining({ id: "t-1" }));
  });
});
