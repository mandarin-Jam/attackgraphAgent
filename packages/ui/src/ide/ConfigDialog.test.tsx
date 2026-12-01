// @vitest-environment jsdom
import type { GlobalConfigUpdate, GlobalConfigView } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigDialog } from "./ConfigDialog.js";

afterEach(() => {
  cleanup();
});

const view = (overrides: Partial<GlobalConfigView> = {}): GlobalConfigView => ({
  path: "/home/u/.config/attackgraph/config.yaml",
  ...overrides,
});

type Api = Parameters<typeof ConfigDialog>[0]["api"];

const makeApi = (overrides: Partial<Api> = {}): Api => ({
  listModels: vi.fn(async () => ({ models: [], errors: [] })),
  getConfig: vi.fn(async () => view()),
  updateConfig: vi.fn(async () => view()),
  health: vi.fn(async () => ({ status: "ok" })),
  ...overrides,
});

describe("ConfigDialog", () => {
  it("fills the form from the loaded config and never echoes the key", async () => {
    render(
      <ConfigDialog
        api={makeApi({
          getConfig: vi.fn(async () =>
            view({
              model: { provider: "deepseek", base_url: "https://gw/v1", has_api_key: true },
              sandbox: { image: "attackgraph/toolset:latest" },
            }),
          ),
        })}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByDisplayValue("https://gw/v1")).toBeTruthy();
    expect(screen.getByDisplayValue("attackgraph/toolset:latest")).toBeTruthy();
    expect(screen.getByText("已设置")).toBeTruthy();
    expect((screen.getByPlaceholderText("留空表示不修改") as HTMLInputElement).value).toBe("");
  });

  it("saves provider, base url and sandbox image", async () => {
    const updateConfig = vi.fn(async (_patch: GlobalConfigUpdate) => view());
    render(<ConfigDialog api={makeApi({ updateConfig })} onClose={vi.fn()} />);
    await screen.findByText("运行环境");

    fireEvent.change(screen.getByRole("combobox"), { target: { value: "openai" } });
    fireEvent.change(screen.getByPlaceholderText(/留空使用提供商默认地址/), {
      target: { value: "https://gw/v1" },
    });
    fireEvent.change(screen.getByPlaceholderText(/attackgraph\/toolset/), {
      target: { value: "img:1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(updateConfig).toHaveBeenCalledTimes(1));
    expect(updateConfig.mock.calls[0]?.[0]).toMatchObject({
      model: { provider: "openai", base_url: "https://gw/v1" },
      sandbox: { image: "img:1" },
    });
  });

  it("omits api_key when the field is left blank", async () => {
    const updateConfig = vi.fn(async (_patch: GlobalConfigUpdate) => view());
    render(<ConfigDialog api={makeApi({ updateConfig })} onClose={vi.fn()} />);
    await screen.findByText("运行环境");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateConfig).toHaveBeenCalled());
    expect(updateConfig.mock.calls[0]?.[0].model?.api_key).toBeUndefined();
  });

  it("sends the typed api key when provided", async () => {
    const updateConfig = vi.fn(async (_patch: GlobalConfigUpdate) => view());
    render(<ConfigDialog api={makeApi({ updateConfig })} onClose={vi.fn()} />);
    await screen.findByText("运行环境");
    fireEvent.change(screen.getByPlaceholderText("尚未设置"), {
      target: { value: "sk-secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateConfig).toHaveBeenCalled());
    expect(updateConfig.mock.calls[0]?.[0].model?.api_key).toBe("sk-secret");
  });

  it("clears the stored key explicitly", async () => {
    const updateConfig = vi.fn(async (_patch: GlobalConfigUpdate) =>
      view({ model: { has_api_key: false } }),
    );
    render(
      <ConfigDialog
        api={makeApi({
          getConfig: vi.fn(async () => view({ model: { has_api_key: true } })),
          updateConfig,
        })}
        onClose={vi.fn()}
      />,
    );
    await screen.findByText("已设置");
    fireEvent.click(screen.getByRole("button", { name: "清除密钥" }));
    await waitFor(() =>
      expect(updateConfig).toHaveBeenCalledWith({ model: { clear_api_key: true } }),
    );
  });

  it("disables clearing when no key is stored", async () => {
    render(<ConfigDialog api={makeApi()} onClose={vi.fn()} />);
    await screen.findByText("运行环境");
    expect((screen.getByRole("button", { name: "清除密钥" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("marks base url as required for openai-compatible", async () => {
    render(<ConfigDialog api={makeApi()} onClose={vi.fn()} />);
    await screen.findByText("运行环境");
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "openai-compatible" },
    });
    expect(screen.getByText("必填")).toBeTruthy();
  });

  it("lists discovered models", async () => {
    render(
      <ConfigDialog
        api={makeApi({
          listModels: vi.fn(async () => ({
            models: [{ value: "openai/gpt-4o", provider: "openai", model: "gpt-4o" }],
            errors: [],
          })),
        })}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText("gpt-4o")).toBeTruthy();
  });

  it("surfaces save failures", async () => {
    render(
      <ConfigDialog
        api={makeApi({
          updateConfig: vi.fn(async (_patch: GlobalConfigUpdate) => {
            throw new Error("openai-compatible provider 必须配置 base_url");
          }),
        })}
        onClose={vi.fn()}
      />,
    );
    await screen.findByText("运行环境");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "openai-compatible provider 必须配置 base_url",
    );
  });

  it("closes on Escape and on the × button", async () => {
    const onClose = vi.fn();
    render(<ConfigDialog api={makeApi()} onClose={onClose} />);
    await screen.findByText("配置");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTitle("关闭"));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
