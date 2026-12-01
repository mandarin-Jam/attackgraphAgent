// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigDialog } from "./ConfigDialog.js";

afterEach(() => {
  cleanup();
});

const api = (overrides: Partial<Parameters<typeof ConfigDialog>[0]["api"]> = {}) => ({
  listModels: vi.fn(async () => ({ models: [], errors: [] })),
  health: vi.fn(async () => ({ status: "ok" })),
  ...overrides,
});

describe("ConfigDialog", () => {
  it("lists discovered models", async () => {
    render(
      <ConfigDialog
        api={api({
          listModels: vi.fn(async () => ({
            models: [
              { value: "deepseek/deepseek-chat", provider: "deepseek", model: "deepseek-chat" },
              { value: "openai/gpt-4o", provider: "openai", model: "gpt-4o" },
            ],
            errors: [],
          })),
        })}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText("deepseek-chat")).toBeTruthy();
    expect(screen.getByText("gpt-4o")).toBeTruthy();
  });

  it("explains how to configure when nothing is discovered", async () => {
    render(<ConfigDialog api={api()} onClose={vi.fn()} />);
    expect(await screen.findByText(/config\.yaml/)).toBeTruthy();
  });

  it("surfaces provider errors without hiding the rest", async () => {
    render(
      <ConfigDialog
        api={api({
          listModels: vi.fn(async () => ({
            models: [],
            errors: [{ provider: "openai", message: "未配置 API Key" }],
          })),
        })}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText(/未配置 API Key/)).toBeTruthy();
  });

  it("shows the backend as unreachable when the request fails", async () => {
    render(
      <ConfigDialog
        api={api({
          listModels: vi.fn(async () => {
            throw new Error("boom");
          }),
        })}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText("不可达")).toBeTruthy();
    expect(screen.getByRole("alert")).toHaveProperty("textContent", "boom");
  });

  it("renders the workspace and server address when provided", async () => {
    render(
      <ConfigDialog
        api={api()}
        workspaceRoot="C:/ws"
        serverUrl="http://127.0.0.1:1234"
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText("C:/ws")).toBeTruthy();
    expect(screen.getByText("http://127.0.0.1:1234")).toBeTruthy();
  });

  it("closes on Escape and on the × button", async () => {
    const onClose = vi.fn();
    render(<ConfigDialog api={api()} onClose={onClose} />);
    await screen.findByText("配置");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTitle("关闭"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("refetches models when asked", async () => {
    const listModels = vi.fn(async () => ({ models: [], errors: [] }));
    render(<ConfigDialog api={api({ listModels })} onClose={vi.fn()} />);
    await screen.findByText(/config\.yaml/);
    expect(listModels).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "重新获取" }));
    expect(listModels).toHaveBeenCalledTimes(2);
  });
});
