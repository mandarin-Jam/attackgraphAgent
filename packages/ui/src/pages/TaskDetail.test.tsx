// @vitest-environment jsdom
import type { ChainSummary } from "@attackgraph/core";
import type { AttackgraphEventEnvelope } from "@attackgraph/ipc";
import type { GraphNode, GraphProjection, TaskRecord } from "@attackgraph/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_CHAIN_STORAGE_PREFIX,
  readActiveChain,
  TaskDetail,
  type TaskDetailApi,
  writeActiveChain,
} from "./TaskDetail.js";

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
  return { chain, title: chain, agent: "root", revision: 1, nodes, edges: [] };
}

const TASK_ID = "t-1";

/** 默认标签是「资产」；画布相关用例需要先切到「推理」。 */
async function openReasoningTab(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("tab", { name: "推理" }));
  return screen.findByRole("tab", { name: /主画布/ });
}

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
    chains: ["root"],
    ...overrides,
  };
}

function chain(overrides: Partial<ChainSummary> = {}): ChainSummary {
  return {
    chain: "root",
    title: "主画布",
    agent: "root-agent",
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
      chain: "root",
      revision: 0,
      fingerprint: "",
      width: 0,
      height: 0,
      nodes: [],
      edges: [],
    })),
    // 默认给一条资产，避免自动回落到推理；需要空资产的用例自行覆盖。
    assets: vi.fn(async () => ({
      taskId: TASK_ID,
      revision: 1,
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
            confidence: "confirmed" as const,
          },
        ],
      },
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
  it("reflects live status changes by refreshing the canvas list", async () => {
    const events = fakeEvents();
    const api: TaskDetailApi = { ...fakeApi([chain()]), watchTask: events.watchTask };
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    // 任务操作已移到侧栏右键菜单，头部不再显示状态徽章；
    // 状态事件的作用变成触发一次画布列表刷新。
    await openReasoningTab();
    expect(api.chains).toHaveBeenCalledTimes(1);

    act(() => {
      events.emit("task.status", { id: TASK_ID, status: "paused", pauseReason: "user" });
    });
    await waitFor(() => expect(api.chains).toHaveBeenCalledTimes(2));
  });

  it("shows one canvas with tabs and switches them", async () => {
    const api = fakeApi([
      chain(),
      chain({ chain: "sub-1", title: "子任务 A", agent: "sub", revision: 7, summaryCount: 0 }),
    ]);
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    const rootTab = await openReasoningTab();
    const subTab = screen.getByRole("tab", { name: /子任务 A/ });
    expect(rootTab.getAttribute("aria-selected")).toBe("true");
    expect(subTab.getAttribute("aria-selected")).toBe("false");
    expect(await screen.findAllByTestId("canvas-pane")).toHaveLength(1);
    expect(screen.getByTestId("canvas-pane").textContent).toContain("root");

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

    expect((await screen.findByTestId("canvas-pane")).textContent).toContain("root");
    await waitFor(() => expect(readActiveChain(localStorage, TASK_ID)).toBe("root"));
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

    await openReasoningTab();
    fireEvent.keyDown(window, { key: "2", code: "Digit2", altKey: true });
    expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-1");

    fireEvent.keyDown(window, { key: "3", code: "Numpad3", altKey: true });
    expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-2");

    fireEvent.keyDown(screen.getByRole("tab", { name: /子任务 B/ }), { key: "ArrowLeft" });
    expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-1");

    fireEvent.keyDown(screen.getByRole("tab", { name: /子任务 A/ }), { key: "ArrowRight" });
    expect(screen.getByTestId("canvas-pane").textContent).toContain("sub-2");
  });

  it("follows a cross-chain ref by switching tabs and highlighting the node", async () => {
    const api = fakeApi([chain(), chain({ chain: "sub-1", title: "子任务 A", revision: 7 })], {
      root: projection("root", [graphNode({ id: "N1", title: "移交凭据", refs: ["sub-1/N3"] })]),
      "sub-1": projection("sub-1", [graphNode({ id: "N3" })]),
    });
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await openReasoningTab();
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
      root: projection("root", [graphNode({ id: "N1", refs: ["sub-1"] })]),
      "sub-1": projection("sub-1", [
        graphNode({ id: "N4", refs: [] }),
        graphNode({ id: "N5", title: "回执：root", refs: ["root"] }),
      ]),
    });
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await openReasoningTab();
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
    await waitFor(() => expect(api.chains).toHaveBeenCalledTimes(2));

    act(() => {
      events.emit("graph.revision", { chain: "root", revision: 9 });
    });
    await waitFor(() => expect(api.chains).toHaveBeenCalledTimes(3));
  });

  it("reports refs that point at a missing chain without leaving the canvas", async () => {
    const api = fakeApi([chain()], {
      root: projection("root", [graphNode({ refs: ["ghost/N1"] })]),
    });
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await openReasoningTab();
    fireEvent.click(await screen.findByRole("button", { name: "↗ ghost/N1" }));

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "找不到目标画布：ghost");
    expect((await screen.findByTestId("canvas-pane")).textContent).toContain("root");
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

  it("opens on the 资产 tab by default for a fresh task", async () => {
    render(
      <TaskDetail
        task={task({ id: "fresh-task" })}
        client={fakeApi([chain()])}
        refreshIntervalMs={1_000_000}
      />,
    );

    const assets = await screen.findByRole("tab", { name: "资产" });
    expect(assets.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "推理" }).getAttribute("aria-selected")).toBe("false");
  });

  it("falls back to 推理 when the task has no assets yet", async () => {
    const api: TaskDetailApi = {
      ...fakeApi([chain()]),
      assets: vi.fn(async () => ({ taskId: TASK_ID, revision: 1, groups: {} })),
    };
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "推理" }).getAttribute("aria-selected")).toBe("true"),
    );
  });

  it("stays on 资产 once the user picks it, even when empty", async () => {
    const api: TaskDetailApi = {
      ...fakeApi([chain()]),
      assets: vi.fn(async () => ({ taskId: TASK_ID, revision: 1, groups: {} })),
    };
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    // 先等回落到推理，再手动点资产。
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "推理" }).getAttribute("aria-selected")).toBe("true"),
    );
    fireEvent.click(screen.getByRole("tab", { name: "资产" }));
    expect(await screen.findByText("尚未从攻击图中推导出资产。")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "资产" }).getAttribute("aria-selected")).toBe("true");
  });

  it("remembers the picked tab per task", async () => {
    const api = fakeApi([chain()]);
    const { unmount } = render(
      <TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />,
    );
    await screen.findByText("example.com");
    unmount();

    // 重新挂载同一任务，仍停在「资产」。
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);
    expect((await screen.findByRole("tab", { name: "资产" })).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("keeps tab state separate across tasks", async () => {
    const api = fakeApi([chain()]);
    const { rerender } = render(
      <TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />,
    );
    await screen.findByText("example.com");

    // 另一个任务没有资产，切过去应回落推理。
    rerender(
      <TaskDetail
        task={task({ id: "t-2", name: "另一个任务" })}
        client={{
          ...api,
          assets: vi.fn(async () => ({ taskId: "t-2", revision: 1, groups: {} })),
        }}
        refreshIntervalMs={1_000_000}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "推理" }).getAttribute("aria-selected")).toBe("true"),
    );
  });
});
