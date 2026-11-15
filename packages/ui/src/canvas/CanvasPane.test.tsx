// @vitest-environment jsdom
import type { GraphNode, GraphProjection } from "@attackgraph/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@xyflow/react", () => ({
  ReactFlow: ({
    nodes,
    onNodeContextMenu,
    children,
  }: {
    nodes: Array<{ id: string }>;
    onNodeContextMenu?: (event: unknown, node: unknown) => void;
    children?: React.ReactNode;
  }) => (
    <div>
      {nodes.map((node) => (
        <button
          key={node.id}
          type="button"
          onClick={() =>
            onNodeContextMenu?.({ preventDefault: () => {}, clientX: 10, clientY: 10 }, node)
          }
        >
          {node.id}
        </button>
      ))}
      {children}
    </div>
  ),
  Background: () => null,
  Controls: () => null,
  MiniMap: () => null,
}));

import { CanvasPane } from "./CanvasPane.js";

afterEach(cleanup);

const anchor: GraphNode = {
  id: "N1",
  type: "action",
  status: "success",
  title: "登录接口",
  lines: ["POST /login"],
  refs: [],
  significance: null,
  archived: false,
};

const projection: GraphProjection = {
  chain: "root",
  title: "测试画布",
  agent: "tester",
  nodes: [anchor],
  edges: [],
  revision: 1,
};

const noteNode: GraphNode = {
  id: "U1",
  type: "note",
  status: "ready",
  title: "关注 JWT",
  lines: ["关注 JWT 处理"],
  refs: [],
  anchor: "N1",
  significance: null,
  archived: false,
};

describe("CanvasPane annotation discussion", () => {
  it("opens the read-only discussion right after a note is saved", async () => {
    const create = vi.fn(async () => ({ revision: 2, node: noteNode }));
    const startNoteDiscussion = vi.fn(async () => ({
      sessionId: "session-1",
      message: "收到注释后的新方向",
    }));
    const endNoteDiscussion = vi.fn(async () => {});

    render(
      <CanvasPane
        taskId="task-1"
        chain="root"
        revision={1}
        client={{
          graph: async () => projection,
          layout: async () => ({
            chain: "root",
            revision: 1,
            fingerprint: "f",
            width: 400,
            height: 300,
            nodes: [{ id: "N1", x: 0, y: 0, width: 160, height: 60 }],
            edges: [],
          }),
        }}
        nodeApi={{ create }}
        discussionApi={{
          startNoteDiscussion,
          replyNoteDiscussion: vi.fn(async () => ({ message: "追问回答" })),
          endNoteDiscussion,
        }}
        onOpenRef={undefined}
      />,
    );

    const anchorNode = await screen.findByRole("button", { name: "N1" });
    fireEvent.click(anchorNode);
    fireEvent.click(screen.getByRole("menuitem", { name: /新增用户注释/ }));

    fireEvent.change(screen.getByLabelText("注释内容"), {
      target: { value: "关注 JWT 处理" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("收到注释后的新方向")).toBeTruthy();
    expect(startNoteDiscussion).toHaveBeenCalledWith(
      "task-1",
      "root",
      "U1",
      expect.any(AbortSignal),
    );
    // Opening the popup does not issue any extra graph mutation.
    expect(create).toHaveBeenCalledTimes(1);
  });
});
