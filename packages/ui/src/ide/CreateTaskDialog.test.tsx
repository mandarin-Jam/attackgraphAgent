// @vitest-environment jsdom
import type { TaskRecord, TaskSpec } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTaskSpec, type CreateTaskApi, CreateTaskDialog } from "./CreateTaskDialog.js";

afterEach(() => {
  cleanup();
});

function record(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "t-new",
    name: "ctf",
    targets: ["https://example.com"],
    model: "deepseek/deepseek-flash",
    status: "running",
    createdAt: "2026-12-02T00:00:00.000Z",
    runDir: "/runs/t-new",
    chains: ["composer"],
    ...overrides,
  };
}

function makeApi(overrides: Partial<CreateTaskApi> = {}): CreateTaskApi {
  return {
    createTask: vi.fn(async (_spec: TaskSpec) => record()),
    ...overrides,
  };
}

describe("buildTaskSpec", () => {
  it("splits targets on newlines and commas", () => {
    expect(
      buildTaskSpec({
        name: "  ctf  ",
        targets: "https://a.com\n https://b.com ,https://c.com",
        model: "deepseek/deepseek-flash",
        description: "  取 flag  ",
      }),
    ).toEqual({
      name: "ctf",
      targets: ["https://a.com", "https://b.com", "https://c.com"],
      model: "deepseek/deepseek-flash",
      description: "取 flag",
    });
  });

  it("omits an empty description", () => {
    const spec = buildTaskSpec({
      name: "ctf",
      targets: "https://a.com",
      model: "m",
      description: "   ",
    });
    expect(spec).not.toHaveProperty("description");
  });

  it("rejects missing fields", () => {
    expect(() => buildTaskSpec({ name: " ", targets: "a", model: "m", description: "" })).toThrow(
      /任务名称/,
    );
    expect(() => buildTaskSpec({ name: "n", targets: " ", model: "m", description: "" })).toThrow(
      /至少需要一个目标/,
    );
    expect(() => buildTaskSpec({ name: "n", targets: "a", model: " ", description: "" })).toThrow(
      /模型/,
    );
  });
});

describe("CreateTaskDialog", () => {
  it("creates a task and reports it back", async () => {
    const onCreated = vi.fn();
    const createTask = vi.fn(async (_spec: TaskSpec, _options?: { start?: boolean }) => record());
    render(
      <CreateTaskDialog api={makeApi({ createTask })} onCreated={onCreated} onClose={vi.fn()} />,
    );

    fireEvent.change(screen.getByPlaceholderText(/ctf-2026/), { target: { value: "ctf" } });
    fireEvent.change(screen.getByPlaceholderText(/每行一个/), {
      target: { value: "https://example.com" },
    });
    fireEvent.change(screen.getByPlaceholderText(/deepseek\/deepseek-flash/), {
      target: { value: "deepseek/deepseek-flash" },
    });
    fireEvent.click(screen.getByRole("button", { name: "创建并启动" }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(createTask.mock.calls[0]?.[0]).toMatchObject({
      name: "ctf",
      targets: ["https://example.com"],
      model: "deepseek/deepseek-flash",
    });
    // 没有附件时落到默认的「创建即启动」，不传 start 选项。
    expect(createTask.mock.calls[0]?.[1]).toEqual({});
    expect(onCreated.mock.calls[0]?.[0]).toMatchObject({ id: "t-new", status: "running" });
  });

  it("shows validation errors without calling the api", async () => {
    const createTask = vi.fn(async (_spec: TaskSpec) => record());
    render(
      <CreateTaskDialog api={makeApi({ createTask })} onCreated={vi.fn()} onClose={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "创建并启动" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "任务名称不能为空");
    expect(createTask).not.toHaveBeenCalled();
  });

  it("surfaces backend failures", async () => {
    render(
      <CreateTaskDialog
        api={makeApi({
          createTask: vi.fn(async (_spec: TaskSpec) => {
            throw new Error("模型未配置");
          }),
        })}
        onCreated={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/ctf-2026/), { target: { value: "ctf" } });
    fireEvent.change(screen.getByPlaceholderText(/每行一个/), { target: { value: "a" } });
    fireEvent.change(screen.getByPlaceholderText(/deepseek/), { target: { value: "m" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并启动" }));

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "模型未配置");
  });

  it("stages attachments before starting a deferred task", async () => {
    const calls: string[] = [];
    const createTask = vi.fn(async (_spec: TaskSpec, options?: { start?: boolean }) => {
      calls.push(`create:${options?.start === false ? "deferred" : "started"}`);
      return record({ status: options?.start === false ? "pending" : "running" });
    });
    const attachFiles = vi.fn(async (_taskId: string, _paths: string[]) => {
      calls.push("attach");
      return { attachments: [] };
    });
    const startTask = vi.fn(async () => {
      calls.push("start");
      return record();
    });
    const onCreated = vi.fn();
    render(
      <CreateTaskDialog
        api={makeApi({
          createTask,
          attachFiles,
          startTask,
          pickAttachments: vi.fn(async () => [
            { name: "note.txt", path: "C:\\tmp\\note.txt", bytes: 2048 },
          ]),
        })}
        onCreated={onCreated}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加附件" }));
    expect(await screen.findByText("note.txt")).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText(/ctf-2026/), { target: { value: "ctf" } });
    fireEvent.change(screen.getByPlaceholderText(/每行一个/), { target: { value: "a" } });
    fireEvent.change(screen.getByPlaceholderText(/deepseek/), { target: { value: "m" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并启动" }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    // Attachments must land before the loop starts so they enter the first prompt.
    expect(calls).toEqual(["create:deferred", "attach", "start"]);
    expect(attachFiles).toHaveBeenCalledWith("t-new", ["C:\\tmp\\note.txt"]);
  });

  it("removes a picked file without affecting the others", async () => {
    render(
      <CreateTaskDialog
        api={makeApi({
          pickAttachments: vi.fn(async () => [
            { name: "a.txt", path: "C:\\tmp\\a.txt", bytes: 1 },
            { name: "b.txt", path: "C:\\tmp\\b.txt", bytes: 1 },
          ]),
          attachFiles: vi.fn(async () => ({ attachments: [] })),
        })}
        onCreated={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "添加附件" }));
    expect(await screen.findByText("b.txt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "移除 a.txt" }));
    expect(screen.queryByText("a.txt")).toBeNull();
    expect(screen.getByText("b.txt")).toBeTruthy();
  });

  it("adds dropped files using their resolved host path", async () => {
    const filePath = vi.fn((file: File) => `C:\\drop\\${file.name}`);
    render(
      <CreateTaskDialog
        api={makeApi({
          pickAttachments: vi.fn(async () => []),
          filePath,
          attachFiles: vi.fn(async () => ({ attachments: [] })),
        })}
        onCreated={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const dropped = new File(["x"], "dropped.txt", { type: "text/plain" });
    fireEvent.drop(screen.getByRole("button", { name: "添加附件" }), {
      dataTransfer: { files: [dropped], types: ["Files"] },
    });

    expect(await screen.findByText("dropped.txt")).toBeTruthy();
    expect(filePath).toHaveBeenCalledWith(dropped);
  });

  it("switches to a select when models are discoverable", async () => {
    render(
      <CreateTaskDialog
        api={makeApi({
          listModels: vi.fn(async () => ({
            models: [{ value: "deepseek/deepseek-flash" }],
            errors: [],
          })),
        })}
        onCreated={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // 模型列表只影响控件形态，不预填任何默认值。
    await waitFor(() => expect(screen.getByRole("combobox")).toHaveProperty("value", ""));
  });

  it("closes on Escape and on 取消", () => {
    const onClose = vi.fn();
    render(<CreateTaskDialog api={makeApi()} onCreated={vi.fn()} onClose={onClose} />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
