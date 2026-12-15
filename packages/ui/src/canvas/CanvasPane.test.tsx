// @vitest-environment jsdom

import type { GraphProjection } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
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
      id: "C1",
      type: "communication",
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
  nodes: [{ id: "C1", x: 0, y: 0, width: 160, height: 60 }],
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

describe("CanvasPane node actions", () => {
  it("does not expose a chat reference action", async () => {
    render(<CanvasPane taskId="task-1" chain="composer" revision={1} client={client} />);

    expect(await screen.findByText("登录接口")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /引用到对话/ })).toBeNull();
    fireEvent.contextMenu(screen.getByText("登录接口"));
    expect(screen.queryByRole("menuitem", { name: /引用到对话/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /聚焦节点/ })).toBeTruthy();
  });
});

describe("CanvasPane node detail", () => {
  it("does not open a detail panel without a chat binding", async () => {
    render(<CanvasPane taskId="task-1" chain="composer" revision={1} client={client} />);

    fireEvent.click(await screen.findByText("登录接口"));
    expect(screen.queryByRole("region", { name: /节点 C1 详情/ })).toBeNull();
  });

  it("jumps to the producing chat message when a bound node is clicked", async () => {
    const bound = {
      graph: async () => ({
        ...projection,
        nodes: projection.nodes.map((node) => ({ ...node, context: { messageId: "m-42" } })),
      }),
      layout: async () => layout,
    };
    const opened: string[] = [];

    render(
      <CanvasPane
        taskId="task-1"
        chain="composer"
        revision={1}
        client={bound}
        onOpenMessage={(messageId) => opened.push(messageId)}
      />,
    );

    fireEvent.click(await screen.findByText("登录接口"));
    expect(opened).toEqual(["m-42"]);
    // 定位对话不应同时打开详情面板。
    expect(screen.queryByRole("region", { name: "节点 C1 详情" })).toBeNull();

    fireEvent.contextMenu(screen.getByText("登录接口"));
    fireEvent.click(screen.getByRole("menuitem", { name: /定位到对话/ }));
    expect(opened).toEqual(["m-42", "m-42"]);
  });
});
