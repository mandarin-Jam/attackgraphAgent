// @vitest-environment jsdom

import type { GraphProjection } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CanvasPane } from "./CanvasPane.js";

// React Flow measures its viewport through ResizeObserver, which jsdom lacks.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  cleanup();
});

const projection: GraphProjection = {
  chain: "composer",
  title: "测试画布",
  agent: "tester",
  nodes: [
    {
      id: "N1",
      type: "action",
      status: "success",
      title: "登录接口",
      lines: ["POST /login"],
      refs: [],
      significance: null,
      archived: false,
    },
  ],
  edges: [],
  revision: 1,
};

const layout = {
  chain: "composer",
  revision: 1,
  fingerprint: "f",
  width: 400,
  height: 300,
  nodes: [{ id: "N1", x: 0, y: 0, width: 160, height: 60 }],
  edges: [],
};

const client = {
  graph: async () => projection,
  layout: async () => layout,
};

describe("CanvasPane layout consistency", () => {
  it("refetches when the layout lags behind the graph revision", async () => {
    let layoutCalls = 0;
    const lagging = {
      graph: async () => ({ ...projection, revision: 5 }),
      layout: async () => {
        layoutCalls += 1;
        // 第一次返回旧 revision，模拟两次独立调用之间的空隙。
        return layoutCalls === 1 ? { ...layout, revision: 4 } : { ...layout, revision: 5 };
      },
    };

    render(<CanvasPane taskId="t1" chain="composer" revision={5} client={lagging} />);
    await screen.findByText("登录接口");
    // 不一致时补取一次，最终两端同为 revision 5。
    await waitFor(() => expect(layoutCalls).toBeGreaterThanOrEqual(2));
  });
});

describe("CanvasPane node reference", () => {
  it("exposes a per-node action that hands the node to the chat", async () => {
    const onReferenceNode = vi.fn();
    render(
      <CanvasPane
        taskId="task-1"
        chain="composer"
        revision={1}
        client={client}
        onReferenceNode={onReferenceNode}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "将节点 N1 引用到对话" }));

    expect(onReferenceNode).toHaveBeenCalledWith({
      chain: "composer",
      nodeId: "N1",
      title: "登录接口",
    });
  });

  it("stays read-only when no reference handler is supplied", async () => {
    render(<CanvasPane taskId="task-1" chain="composer" revision={1} client={client} />);

    // 节点本体仍在，只是没有「引用到对话」按钮。
    expect(await screen.findByText("登录接口")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /引用到对话/ })).toBeNull();
  });
});

describe("CanvasPane node detail", () => {
  it("opens the detail panel on click and closes it with Escape", async () => {
    render(<CanvasPane taskId="task-1" chain="composer" revision={1} client={client} />);

    const card = await screen.findByText("登录接口");
    fireEvent.click(card);

    const panel = await screen.findByRole("region", { name: "节点 N1 详情" });
    expect(panel.textContent).toContain("POST /login");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "节点 N1 详情" })).toBeNull();
  });
});
