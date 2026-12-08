// @vitest-environment jsdom
import type { GlobalConfigUpdate, GlobalConfigView } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigPage } from "./ConfigPage.js";

afterEach(() => {
  cleanup();
});

const view = (overrides: Partial<GlobalConfigView> = {}): GlobalConfigView => ({
  path: "/home/u/.config/attackgraph/config.yaml",
  ...overrides,
});

type Api = Parameters<typeof ConfigPage>[0]["api"];

const makeApi = (overrides: Partial<Api> = {}): Api => ({
  listModels: vi.fn(async () => ({ models: [], errors: [] })),
  getConfig: vi.fn(async () => view()),
  updateConfig: vi.fn(async () => view()),
  ...overrides,
});

describe("ConfigPage", () => {
  it("fills the form from the loaded config and never echoes the key", async () => {
    render(
      <ConfigPage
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
    render(<ConfigPage api={makeApi({ updateConfig })} onClose={vi.fn()} />);
    await screen.findByText("配置文件");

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
    render(<ConfigPage api={makeApi({ updateConfig })} onClose={vi.fn()} />);
    await screen.findByText("配置文件");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateConfig).toHaveBeenCalled());
    expect(updateConfig.mock.calls[0]?.[0].model?.api_key).toBeUndefined();
  });

  it("sends the typed api key when provided", async () => {
    const updateConfig = vi.fn(async (_patch: GlobalConfigUpdate) => view());
    render(<ConfigPage api={makeApi({ updateConfig })} onClose={vi.fn()} />);
    await screen.findByText("配置文件");
    fireEvent.change(screen.getByPlaceholderText("尚未设置"), {
      target: { value: "sk-secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateConfig).toHaveBeenCalled());
    expect(updateConfig.mock.calls[0]?.[0].model?.api_key).toBe("sk-secret");
  });

  it("marks base url as required for openai-compatible", async () => {
    render(<ConfigPage api={makeApi()} onClose={vi.fn()} />);
    await screen.findByText("配置文件");
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "openai-compatible" },
    });
    expect(screen.getByText("必填")).toBeTruthy();
  });

  it("adds an MCP server and saves it in the patch", async () => {
    const updateConfig = vi.fn(async (_patch: GlobalConfigUpdate) => view());
    render(<ConfigPage api={makeApi({ updateConfig })} onClose={vi.fn()} />);
    await screen.findByText("配置文件");

    fireEvent.click(screen.getByRole("button", { name: "添加 MCP 服务器" }));
    const command = await screen.findByPlaceholderText(/例如 npx/);
    fireEvent.change(command, { target: { value: "npx" } });
    fireEvent.change(screen.getByPlaceholderText(/server-filesystem/), {
      target: { value: "-y @modelcontextprotocol/server-filesystem /workspace" },
    });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateConfig).toHaveBeenCalledTimes(1));
    expect(updateConfig.mock.calls[0]?.[0].mcp?.servers).toEqual([
      {
        name: "mcp1",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
      },
    ]);
  });

  it("renders existing MCP servers from the loaded config", async () => {
    render(
      <ConfigPage
        api={makeApi({
          getConfig: vi.fn(async () =>
            view({
              mcp: { servers: [{ name: "web", url: "https://mcp.example.com/mcp" }] },
            }),
          ),
        })}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByDisplayValue("https://mcp.example.com/mcp")).toBeTruthy();
    expect(screen.getByDisplayValue("web")).toBeTruthy();
  });

  it("lists discovered models", async () => {
    render(
      <ConfigPage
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
      <ConfigPage
        api={makeApi({
          updateConfig: vi.fn(async (_patch: GlobalConfigUpdate) => {
            throw new Error("openai-compatible provider 必须配置 base_url");
          }),
        })}
        onClose={vi.fn()}
      />,
    );
    await screen.findByText("配置文件");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      "openai-compatible provider 必须配置 base_url",
    );
  });

  it("closes on Escape and on the back button", async () => {
    const onClose = vi.fn();
    render(<ConfigPage api={makeApi()} onClose={onClose} />);
    await screen.findByText("配置文件");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("does not render the catalog error list", async () => {
    render(
      <ConfigPage
        api={makeApi({
          listModels: vi.fn(async () => ({
            models: [],
            errors: [{ provider: "deepseek", message: "缺少 API Key" }],
          })),
        })}
        onClose={vi.fn()}
      />,
    );
    await screen.findByText("配置文件");
    expect(screen.queryByText(/缺少 API Key/)).toBeNull();
  });
});
