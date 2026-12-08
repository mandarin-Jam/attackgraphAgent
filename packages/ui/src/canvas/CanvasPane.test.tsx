// @vitest-environment jsdom

import type { GraphProjection } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
  chain: "root",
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
  chain: "root",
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

describe("CanvasPane node reference", () => {
  it("exposes a per-node action that hands the node to the chat", async () => {
    const onReferenceNode = vi.fn();
    render(
      <CanvasPane
        taskId="task-1"
        chain="root"
        revision={1}
        client={client}
        onReferenceNode={onReferenceNode}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "将节点 N1 引用到对话" }));

    expect(onReferenceNode).toHaveBeenCalledWith({
      chain: "root",
      nodeId: "N1",
      title: "登录接口",
    });
  });

  it("stays read-only when no reference handler is supplied", async () => {
    render(<CanvasPane taskId="task-1" chain="root" revision={1} client={client} />);

    // 节点本体仍在，只是没有「引用到对话」按钮。
    expect(await screen.findByText("登录接口")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /引用到对话/ })).toBeNull();
  });
});

describe("CanvasPane node detail", () => {
  it("opens the detail panel on click and closes it with Escape", async () => {
    render(<CanvasPane taskId="task-1" chain="root" revision={1} client={client} />);

    const card = await screen.findByText("登录接口");
    fireEvent.click(card);

    const panel = await screen.findByRole("region", { name: "节点 N1 详情" });
    expect(panel.textContent).toContain("POST /login");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "节点 N1 详情" })).toBeNull();
  });
});
