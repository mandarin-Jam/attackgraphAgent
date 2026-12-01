// @vitest-environment jsdom
import type { TaskConfigFile, TaskRecord } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTaskConfig, type CreateTaskApi, CreateTaskDialog } from "./CreateTaskDialog.js";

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
    chains: ["root"],
    ...overrides,
  };
}

function makeApi(overrides: Partial<CreateTaskApi> = {}): CreateTaskApi {
  return {
    createTask: vi.fn(async (_config: TaskConfigFile) => record()),
    ...overrides,
  };
}

describe("buildTaskConfig", () => {
  it("splits targets on newlines and commas", () => {
    expect(
      buildTaskConfig({
        name: "  ctf  ",
        targets: "https://a.com\n https://b.com ,https://c.com",
        model: "deepseek/deepseek-flash",
        description: "  取 flag  ",
      }),
    ).toEqual({
      version: 1,
      task: {
        name: "ctf",
        targets: ["https://a.com", "https://b.com", "https://c.com"],
        model: "deepseek/deepseek-flash",
        description: "取 flag",
      },
    });
  });

  it("omits an empty description", () => {
    const config = buildTaskConfig({
      name: "ctf",
      targets: "https://a.com",
      model: "m",
      description: "   ",
    });
    expect(config.task).not.toHaveProperty("description");
  });

  it("rejects missing fields", () => {
    expect(() => buildTaskConfig({ name: " ", targets: "a", model: "m", description: "" })).toThrow(
      /任务名称/,
    );
    expect(() => buildTaskConfig({ name: "n", targets: " ", model: "m", description: "" })).toThrow(
      /至少需要一个目标/,
    );
    expect(() => buildTaskConfig({ name: "n", targets: "a", model: " ", description: "" })).toThrow(
      /模型/,
    );
  });
});

describe("CreateTaskDialog", () => {
  it("creates a task and reports it back", async () => {
    const onCreated = vi.fn();
    const createTask = vi.fn(async (_config: TaskConfigFile) => record());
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
      task: { name: "ctf", targets: ["https://example.com"], model: "deepseek/deepseek-flash" },
    });
    expect(onCreated.mock.calls[0]?.[0]).toMatchObject({ id: "t-new", status: "running" });
  });

  it("shows validation errors without calling the api", async () => {
    const createTask = vi.fn(async (_config: TaskConfigFile) => record());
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
          createTask: vi.fn(async (_config: TaskConfigFile) => {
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

    // 只有一个模型时自动填上，并渲染为下拉框。
    await waitFor(() =>
      expect(screen.getByRole("combobox")).toHaveProperty("value", "deepseek/deepseek-flash"),
    );
  });

  it("prefills the default model", () => {
    render(
      <CreateTaskDialog
        api={makeApi()}
        onCreated={vi.fn()}
        onClose={vi.fn()}
        defaultModel="openai/gpt-4o"
      />,
    );
    expect(screen.getByDisplayValue("openai/gpt-4o")).toBeTruthy();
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
