// @vitest-environment jsdom
import type { TaskAssetView } from "@attackgraph/ipc";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssetPanel, type AssetPanelApi } from "./AssetPanel.js";

afterEach(() => {
  cleanup();
});

function view(overrides: Partial<TaskAssetView> = {}): TaskAssetView {
  return {
    taskId: "t-1",
    revision: 3,
    groups: {
      domain: [
        {
          id: "domain:example.com",
          kind: "domain",
          name: "example.com",
          canonical: "example.com",
          attributes: {},
          firstSeenAt: "2026-12-02T00:00:00.000Z",
          lastSeenAt: "2026-12-02T00:00:00.000Z",
          sourceNodes: ["N1"],
          confidence: "confirmed",
        },
      ],
      endpoint: [
        {
          id: "endpoint:/login",
          kind: "endpoint",
          name: "/login",
          canonical: "post /login",
          attributes: { method: "POST" },
          firstSeenAt: "2026-12-02T00:00:00.000Z",
          lastSeenAt: "2026-12-02T00:00:00.000Z",
          sourceNodes: ["N2"],
          confidence: "inferred",
        },
      ],
    },
    ...overrides,
  };
}

function makeApi(overrides: Partial<AssetPanelApi> = {}): AssetPanelApi {
  return { assets: vi.fn(async () => view()), ...overrides };
}

describe("AssetPanel", () => {
  it("groups assets by kind with Chinese labels", async () => {
    render(<AssetPanel taskId="t-1" client={makeApi()} />);

    expect(await screen.findByText("example.com")).toBeTruthy();
    expect(screen.getByText("/login")).toBeTruthy();
    expect(screen.getByText("域名")).toBeTruthy();
    expect(screen.getByText("API 接口")).toBeTruthy();
  });

  it("shows confidence badges", async () => {
    render(<AssetPanel taskId="t-1" client={makeApi()} />);
    expect(await screen.findByText("已确认")).toBeTruthy();
    expect(screen.getByText("推断")).toBeTruthy();
  });

  it("renders attribute summaries", async () => {
    render(<AssetPanel taskId="t-1" client={makeApi()} />);
    expect(await screen.findByText("method: POST")).toBeTruthy();
  });

  it("shows an empty hint when nothing was derived", async () => {
    render(
      <AssetPanel
        taskId="t-1"
        client={makeApi({ assets: vi.fn(async () => view({ groups: {} })) })}
      />,
    );
    expect(await screen.findByText("尚未从攻击图中推导出资产。")).toBeTruthy();
  });

  it("surfaces load failures", async () => {
    render(
      <AssetPanel
        taskId="t-1"
        client={makeApi({
          assets: vi.fn(async () => {
            throw new Error("读取失败");
          }),
        })}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "读取失败");
  });

  it("re-fetches when refreshKey changes", async () => {
    const assets = vi.fn(async () => view());
    const { rerender } = render(<AssetPanel taskId="t-1" client={{ assets }} />);
    await waitFor(() => expect(assets).toHaveBeenCalledTimes(1));

    rerender(<AssetPanel taskId="t-1" client={{ assets }} refreshKey={1} />);
    await waitFor(() => expect(assets).toHaveBeenCalledTimes(2));
  });

  it("re-derives on demand", async () => {
    const assets = vi.fn(async () => view());
    render(<AssetPanel taskId="t-1" client={{ assets }} />);
    await screen.findByText("example.com");

    fireEvent.click(screen.getByRole("button", { name: "重新推导" }));
    await waitFor(() => expect(assets).toHaveBeenCalledTimes(2));
  });
});
