// @vitest-environment jsdom
import type { ChainSummary } from "@attackgraph/core";
import type { AttackgraphEventEnvelope } from "@attackgraph/ipc";
import type { GraphNode, GraphProjection, TaskRecord } from "@attackgraph/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_CHAIN_STORAGE_PREFIX,
  formatRunTime,
  readActiveChain,
  TaskDetail,
  type TaskDetailApi,
  writeActiveChain,
} from "./TaskDetail.js";

// CanvasPane is lazy-loaded and renders xyflow, which cannot mount under jsdom;
// the tab tests only need its tabpanel output and the ref callbacks.
vi.mock("../canvas/CanvasPane.js", () => ({
  CanvasPane: ({
    chain,
    highlightNodeId,
    onOpenRef,
  }: {
    chain: string;
    highlightNodeId?: string;
    onOpenRef?: (ref: string, source: { chain: string; nodeId: string }) => void;
  }) => (
    <div data-testid="canvas-pane" data-highlight={highlightNodeId ?? ""}>
      {chain}
      {onOpenRef !== undefined && (
        <button type="button" onClick={() => onOpenRef("sub-1/N3", { chain, nodeId: "N1" })}>
          ↗ sub-1/N3
        </button>
      )}
      {onOpenRef !== undefined && (
        <button type="button" onClick={() => onOpenRef("sub-1", { chain, nodeId: "N1" })}>
          ↗ sub-1
        </button>
      )}
      {onOpenRef !== undefined && (
        <button type="button" onClick={() => onOpenRef("ghost/N1", { chain, nodeId: "N1" })}>
          ↗ ghost/N1
        </button>
      )}
    </div>
  ),
}));

describe("formatRunTime", () => {
  it("formats seconds, minutes, and hours", () => {
    expect(formatRunTime(0)).toBe("00:00");
    expect(formatRunTime(65_000)).toBe("01:05");
    expect(formatRunTime(3_725_000)).toBe("1:02:05");
    expect(formatRunTime(-5)).toBe("00:00");
  });
});

function graphNode(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "N1",
    type: "communication",
    status: "success",
    title: "通信节点",
    lines: [],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

function projection(chain: string, nodes: GraphNode[]): GraphProjection {
  return { chain, title: chain, agent: "composer", revision: 1, nodes, edges: [] };
}

const TASK_ID = "t-1";

/** 收集订阅回调的假事件通道，直接在测试里推送事件。 */
function fakeEvents() {
  const handlers: ((envelope: AttackgraphEventEnvelope) => void)[] = [];
  const watchTask = (taskId: string, handler: (envelope: AttackgraphEventEnvelope) => void) => {
    expect(taskId).toBe(TASK_ID);
    handlers.push(handler);
    return () => {
      const index = handlers.indexOf(handler);
      if (index !== -1) handlers.splice(index, 1);
    };
  };
  const emit = (event: AttackgraphEventEnvelope["event"], payload: unknown) => {
    for (const handler of [...handlers]) {
      handler({ taskId: TASK_ID, event, payload: payload as never });
    }
  };
  return { watchTask, emit, count: () => handlers.length };
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: TASK_ID,
    name: "任务一",
    targets: ["https://example.com"],
    model: "fake-model",
    status: "running",
    createdAt: "2026-11-14T00:00:00.000Z",
    runDir: "/runs/t-1",
    chains: ["composer"],
    ...overrides,
  };
}

function chain(overrides: Partial<ChainSummary> = {}): ChainSummary {
  return {
    chain: "composer",
    title: "主画布",
    agent: "composer-agent",
    revision: 3,
    nodeCount: 5,
    archivedCount: 0,
    edgeCount: 4,
    summaryCount: 1,
    refCount: 0,
    ...overrides,
  };
}

function fakeApi(
  chains: ChainSummary[],
  graphs: Record<string, GraphProjection> = {},
): TaskDetailApi {
  return {
    chains: vi.fn(async () => chains),
    graph: vi.fn(
      async (_taskId: string, chain: string) =>
        graphs[chain] ?? {
          chain,
          title: "",
          agent: "",
          nodes: [],
          edges: [],
          revision: 0,
        },
    ),
    layout: vi.fn(async () => ({
      chain: "composer",
      revision: 0,
      fingerprint: "",
      width: 0,
      height: 0,
      nodes: [],
      edges: [],
    })),
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("active-chain persistence", () => {
  it("reads, writes, and clears the persisted chain", () => {
    expect(readActiveChain(null, TASK_ID)).toBeNull();
    expect(readActiveChain(localStorage, TASK_ID)).toBeNull();

    writeActiveChain(localStorage, TASK_ID, "sub-1");
    expect(localStorage.getItem(`${ACTIVE_CHAIN_STORAGE_PREFIX}${TASK_ID}`)).toBe("sub-1");
    expect(readActiveChain(localStorage, TASK_ID)).toBe("sub-1");

    writeActiveChain(localStorage, TASK_ID, null);
    expect(readActiveChain(localStorage, TASK_ID)).toBeNull();
  });
});

describe("TaskDetail", () => {
  it("repaints the canvas on node events without refreshing on status events", async () => {
    const events = fakeEvents();
    const api: TaskDetailApi = { ...fakeApi([chain()]), watchTask: events.watchTask };
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await screen.findByRole("tab", { name: /主画布/ });
    expect(api.chains).toHaveBeenCalledTimes(1);

    // 节点变化事件（graph.revision）立即重绘，用户不必等 10s 轮询。
    act(() => {
      events.emit("graph.revision", { chain: "composer", revision: 3 });
    });
    await waitFor(() => expect(api.chains).toHaveBeenCalledTimes(2));
  });

  it("shows one canvas with tabs and switches them", async () => {
    const api = fakeApi([
      chain(),
      chain({ chain: "sub-1", title: "子任务 A", agent: "sub", revision: 7, summaryCount: 0 }),
    ]);
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    const rootTab = await screen.findByRole("tab", { name: /主画布/ });
    const subTab = screen.getByRole("tab", { name: /子任务 A/ });
    expect(rootTab.getAttribute("aria-selected")).toBe("true");
    expect(subTab.getAttribute("aria-selected")).toBe("false");
    expect(await screen.findAllByTestId("canvas-pane")).toHaveLength(1);
    expect(screen.getByTestId("canvas-pane").textContent).toContain("composer");

    fireEvent.click(subTab);

    expect(screen.getByRole("tab", { name: /子任务 A/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.getAllByTestId("canvas-pane")).toHaveLength(1);
    expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-1");
    await waitFor(() => expect(readActiveChain(localStorage, TASK_ID)).toBe("sub-1"));
  });

  it("restores the persisted chain and falls back when it is gone", async () => {
    writeActiveChain(localStorage, TASK_ID, "sub-1");
    const first = render(
      <TaskDetail
        task={task()}
        client={fakeApi([chain(), chain({ chain: "sub-1", title: "子任务 A" })])}
        refreshIntervalMs={1_000_000}
      />,
    );

    expect((await screen.findByTestId("canvas-pane")).textContent).toContain("sub-1");
    first.unmount();

    writeActiveChain(localStorage, TASK_ID, "gone");
    render(<TaskDetail task={task()} client={fakeApi([chain()])} refreshIntervalMs={1_000_000} />);

    expect((await screen.findByTestId("canvas-pane")).textContent).toContain("composer");
    await waitFor(() => expect(readActiveChain(localStorage, TASK_ID)).toBe("composer"));
  });

  it("switches tabs with Alt+number and arrow keys", async () => {
    render(
      <TaskDetail
        task={task()}
        client={fakeApi([
          chain(),
          chain({ chain: "sub-1", title: "子任务 A" }),
          chain({ chain: "sub-2", title: "子任务 B" }),
        ])}
        refreshIntervalMs={1_000_000}
      />,
    );

    await screen.findByRole("tab", { name: /主画布/ });
    // CanvasPane is lazy-loaded, so wait for it before reading the active chain.
    await screen.findByTestId("canvas-pane");

    fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
    await waitFor(() => expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-1"));

    fireEvent.keyDown(window, { key: "3", code: "Numpad3", altKey: true });
    await waitFor(() => expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-2"));

    fireEvent.keyDown(screen.getByRole("tab", { name: /子任务 B/ }), { key: "ArrowLeft" });
    await waitFor(() => expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-1"));

    fireEvent.keyDown(screen.getByRole("tab", { name: /子任务 A/ }), { key: "ArrowRight" });
    await waitFor(() => expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-2"));
  });

  it("follows a cross-chain ref by switching tabs and highlighting the node", async () => {
    const api = fakeApi([chain(), chain({ chain: "sub-1", title: "子任务 A", revision: 7 })], {
      composer: projection("composer", [
        graphNode({ id: "N1", title: "移交凭据", refs: ["sub-1/N3"] }),
      ]),
      "sub-1": projection("sub-1", [graphNode({ id: "N3" })]),
    });
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await screen.findByRole("tab", { name: /主画布/ });
    fireEvent.click(screen.getByRole("button", { name: "↗ sub-1/N3" }));

    const pane = await screen.findByTestId("canvas-pane");
    expect(pane.textContent).toContain("sub-1");
    expect(pane.getAttribute("data-highlight")).toBe("N3");
    expect(screen.getByRole("tab", { name: /子任务 A/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await waitFor(() => expect(readActiveChain(localStorage, TASK_ID)).toBe("sub-1"));
  });

  it("focuses the counterpart communication node for chain-only refs", async () => {
    const api = fakeApi([chain(), chain({ chain: "sub-1", title: "子任务 A", revision: 7 })], {
      composer: projection("composer", [graphNode({ id: "N1", refs: ["sub-1"] })]),
      "sub-1": projection("sub-1", [
        graphNode({ id: "N4", refs: [] }),
        graphNode({ id: "N5", title: "回执：composer", refs: ["composer"] }),
      ]),
    });
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await screen.findByRole("tab", { name: /主画布/ });
    fireEvent.click(screen.getByRole("button", { name: "↗ sub-1" }));

    const pane = await screen.findByTestId("canvas-pane");
    expect(pane.textContent).toContain("sub-1");
    await waitFor(() => expect(pane.getAttribute("data-highlight")).toBe("N5"));
    expect(api.graph).toHaveBeenCalledWith(TASK_ID, "sub-1");
  });

  it("applies live status and graph revision events", async () => {
    const events = fakeEvents();
    const api: TaskDetailApi = { ...fakeApi([chain()]), watchTask: events.watchTask };
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await waitFor(() => expect(events.count()).toBe(1));

    act(() => {
      events.emit("task.status", { id: TASK_ID, status: "paused", pauseReason: "user" });
    });
    // 状态事件只更新状态栏，不再整页刷新：画布数据由 graph.revision 驱动。
    await waitFor(() => expect(api.chains).toHaveBeenCalledTimes(1));

    act(() => {
      events.emit("graph.revision", { chain: "composer", revision: 9 });
    });
    await waitFor(() => expect(api.chains).toHaveBeenCalledTimes(2));
  });

  it("reports refs that point at a missing chain without leaving the canvas", async () => {
    const api = fakeApi([chain()], {
      composer: projection("composer", [graphNode({ refs: ["ghost/N1"] })]),
    });
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await screen.findByRole("tab", { name: /主画布/ });
    fireEvent.click(await screen.findByRole("button", { name: "↗ ghost/N1" }));

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "找不到目标画布：ghost");
    expect((await screen.findByTestId("canvas-pane")).textContent).toContain("composer");
  });

  it("shows empty states and surfaces chain errors", async () => {
    const empty = render(
      <TaskDetail task={task()} client={fakeApi([])} refreshIntervalMs={1_000_000} />,
    );

    expect(await screen.findByText(/尚无推理画布/)).toBeTruthy();
    empty.unmount();

    const failing: TaskDetailApi = {
      ...fakeApi([]),
      chains: vi.fn(async () => {
        throw new Error("加载失败");
      }),
    };
    render(<TaskDetail task={task()} client={failing} refreshIntervalMs={1_000_000} />);
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "加载失败");
  });
});
