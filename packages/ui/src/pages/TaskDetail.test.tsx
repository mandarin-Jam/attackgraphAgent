// @vitest-environment jsdom
import type { ChainSummary } from "@attackgraph/core";
import type { GraphNode, GraphProjection, TaskRecord } from "@attackgraph/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventSourceLike, MessageEventLike } from "../api/sse.js";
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

class FakeEventSource implements EventSourceLike {
  readonly listeners = new Map<string, Array<(event: MessageEventLike) => void>>();
  closed = false;

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: MessageEventLike) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, event: MessageEventLike = { data: "" }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: TASK_ID,
    name: "任务一",
    targets: ["https://example.com"],
    mode: "single",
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
    reports: vi.fn(async () => ({ summary: null, vulnerabilities: [] })),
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
  it("pauses and resumes from the task detail header", async () => {
    const pauseTask = vi.fn(async () => task({ status: "paused", pauseReason: "user" }));
    const resumeTask = vi.fn(async () => task({ status: "running" }));
    const api: TaskDetailApi = { ...fakeApi([chain()]), pauseTask, resumeTask };
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
    await waitFor(() => expect(pauseTask).toHaveBeenCalledWith(TASK_ID));

    const resume = await screen.findByRole("button", { name: "恢复" });
    await waitFor(() => expect((resume as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(resume);
    await waitFor(() => expect(resumeTask).toHaveBeenCalledWith(TASK_ID));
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

    await screen.findByRole("tab", { name: /主画布/ });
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
      root: projection("root", [graphNode({ id: "N1", refs: ["sub-1"] })]),
      "sub-1": projection("sub-1", [
        graphNode({ id: "N4", refs: [] }),
        graphNode({ id: "N5", title: "回执：root", refs: ["root"] }),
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

  it("applies live status, graph revision, and artifact events with reconnect state", async () => {
    const sources: FakeEventSource[] = [];
    const api = fakeApi([chain()]);
    render(
      <TaskDetail
        task={task()}
        client={api}
        refreshIntervalMs={1_000_000}
        streamFactory={(url) => {
          const source = new FakeEventSource(url);
          sources.push(source);
          return source;
        }}
      />,
    );

    await screen.findByRole("tab", { name: /主画布/ });
    expect(sources[0]?.url).toBe("/api/tasks/t-1/stream");

    act(() => {
      sources[0]?.emit("open");
      sources[0]?.emit("task.status", {
        data: JSON.stringify({ id: TASK_ID, status: "paused", pauseReason: "user" }),
      });
    });
    expect(await screen.findByText(/已暂停 \(user\)/)).toBeTruthy();
    await waitFor(() => expect(api.chains).toHaveBeenCalledTimes(2));

    act(() => {
      sources[0]?.emit("graph.revision", {
        data: JSON.stringify({ chain: "root", revision: 9 }),
      });
    });
    await waitFor(() => expect(api.chains).toHaveBeenCalledTimes(3));

    fireEvent.click(screen.getByRole("button", { name: "报告" }));
    await waitFor(() => expect(api.reports).toHaveBeenCalledTimes(1));
    act(() => {
      sources[0]?.emit("artifact.ready", {
        data: JSON.stringify({ kind: "report", path: "vulnerabilities.json" }),
      });
    });
    await waitFor(() => expect(api.reports).toHaveBeenCalledTimes(2));

    act(() => {
      sources[0]?.emit("error");
    });
    expect(await screen.findByText(/正在重连/)).toBeTruthy();
  });

  it("hides canvas tabs in the report view and switches back to a canvas", async () => {
    const api: TaskDetailApi = {
      ...fakeApi([chain(), chain({ chain: "sub-1", title: "子任务 A" })]),
      reports: vi.fn(async () => ({ summary: "任务完成", vulnerabilities: [] })),
    };
    render(
      <TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} initialView="reports" />,
    );

    expect(await screen.findByText("任务完成")).toBeTruthy();
    expect(screen.getByRole("region", { name: "任务总结" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "报告" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("tab", { name: /子任务 A/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "画布" }));
    fireEvent.click(await screen.findByRole("tab", { name: /子任务 A/ }));
    expect((await screen.findByTestId("canvas-pane")).textContent).toContain("sub-1");
    expect(screen.getByRole("button", { name: "画布" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("reports refs that point at a missing chain without leaving the canvas", async () => {
    const api = fakeApi([chain()], {
      root: projection("root", [graphNode({ refs: ["ghost/N1"] })]),
    });
    render(<TaskDetail task={task()} client={api} refreshIntervalMs={1_000_000} />);

    await screen.findByRole("tab", { name: /主画布/ });
    fireEvent.click(await screen.findByRole("button", { name: "↗ ghost/N1" }));

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "找不到目标画布：ghost");
    expect((await screen.findByTestId("canvas-pane")).textContent).toContain("root");
  });

  it("shows empty states and surfaces chain errors", async () => {
    const empty = render(
      <TaskDetail task={task()} client={fakeApi([])} refreshIntervalMs={1_000_000} />,
    );

    expect(await screen.findByText(/尚无画布/)).toBeTruthy();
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
