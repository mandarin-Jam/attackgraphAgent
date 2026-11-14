// @vitest-environment jsdom
import type { ChainSummary } from "@attackgraph/core";
import type { GraphNode, GraphProjection, TaskRecord } from "@attackgraph/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventSourceLike, MessageEventLike } from "../api/sse.js";
import {
  OPEN_CHAINS_STORAGE_PREFIX,
  readOpenChains,
  TaskDetail,
  type TaskDetailApi,
  writeOpenChains,
} from "./TaskDetail.js";

vi.mock("../canvas/CanvasPane.js", () => ({
  CanvasPane: ({ chain, highlightNodeId }: { chain: string; highlightNodeId?: string }) => (
    <div data-testid="canvas-pane" data-highlight={highlightNodeId ?? ""}>
      {chain}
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
    artifacts: vi.fn(async (taskId: string) => ({ taskId, artifacts: [] })),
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

describe("open-chain persistence", () => {
  it("reads and writes a de-duplicated chain list", () => {
    const storage = {
      value: null as string | null,
      getItem: () => storage.value,
      setItem: (_key: string, next: string) => {
        storage.value = next;
      },
    };

    expect(readOpenChains(storage, TASK_ID)).toEqual([]);
    writeOpenChains(storage, TASK_ID, ["root", "sub", "root"]);
    expect(storage.value).toBe('["root","sub","root"]');
    expect(readOpenChains(storage, TASK_ID)).toEqual(["root", "sub"]);
    expect(readOpenChains(null, TASK_ID)).toEqual([]);
  });

  it("ignores malformed persisted values", () => {
    localStorage.setItem(`${OPEN_CHAINS_STORAGE_PREFIX}${TASK_ID}`, "{not-json");
    expect(readOpenChains(localStorage, TASK_ID)).toEqual([]);
    localStorage.setItem(`${OPEN_CHAINS_STORAGE_PREFIX}${TASK_ID}`, '{"chain":"root"}');
    expect(readOpenChains(localStorage, TASK_ID)).toEqual([]);
  });
});

describe("TaskDetail", () => {
  it("lists chains and opens multiple canvas panes", async () => {
    const api = fakeApi([
      chain(),
      chain({ chain: "sub-1", title: "子任务 A", agent: "sub", revision: 7, summaryCount: 0 }),
    ]);
    render(
      <TaskDetail
        task={task()}
        client={api}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
      />,
    );

    const rootButton = await screen.findByRole("button", { name: /^主画布/ });
    const subButton = screen.getByRole("button", { name: /^子任务 A/ });
    expect(rootButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(rootButton);
    fireEvent.click(subButton);

    expect(screen.getByRole("button", { name: /^主画布/ }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getAllByRole("article")).toHaveLength(2);
    expect((await screen.findAllByTestId("canvas-pane")).map((pane) => pane.textContent)).toEqual([
      "root",
      "sub-1",
    ]);

    expect(readOpenChains(localStorage, TASK_ID)).toEqual(["root", "sub-1"]);
  });

  it("restores open panes from localStorage and closes them", async () => {
    writeOpenChains(localStorage, TASK_ID, ["root"]);
    render(
      <TaskDetail
        task={task()}
        client={fakeApi([chain()])}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
      />,
    );

    expect(await screen.findByTestId("canvas-pane")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "关闭画布 主画布" }));

    expect(screen.queryByTestId("canvas-pane")).toBeNull();
    expect(readOpenChains(localStorage, TASK_ID)).toEqual([]);
  });

  it("drops persisted chains that no longer exist", async () => {
    writeOpenChains(localStorage, TASK_ID, ["root", "gone"]);
    render(
      <TaskDetail
        task={task()}
        client={fakeApi([chain()])}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
      />,
    );

    await screen.findAllByTestId("canvas-pane");
    expect(readOpenChains(localStorage, TASK_ID)).toEqual(["root"]);
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("shows an overview and follows cross-chain refs into a highlighted pane", async () => {
    const api = fakeApi([chain(), chain({ chain: "sub-1", title: "子任务 A", revision: 7 })], {
      root: projection("root", [graphNode({ id: "N1", title: "移交凭据", refs: ["sub-1/N3"] })]),
      "sub-1": projection("sub-1", [graphNode({ id: "N3" })]),
    });
    render(
      <TaskDetail
        task={task()}
        client={api}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
      />,
    );

    await screen.findByRole("button", { name: /^主画布/ });
    fireEvent.click(screen.getByRole("button", { name: "总览" }));

    expect(await screen.findByRole("region", { name: "任务总览" })).toBeTruthy();
    const refButton = await screen.findByRole("button", { name: "↗ sub-1/N3" });
    expect(screen.queryByTestId("canvas-pane")).toBeNull();

    fireEvent.click(refButton);

    const pane = await screen.findByTestId("canvas-pane");
    expect(pane.textContent).toBe("sub-1");
    expect(pane.getAttribute("data-highlight")).toBe("N3");
    expect(screen.getByRole("button", { name: "画布" }).getAttribute("aria-pressed")).toBe("true");
    expect(readOpenChains(localStorage, TASK_ID)).toEqual(["sub-1"]);
  });

  it("applies live status, graph revision, and artifact events with reconnect state", async () => {
    const sources: FakeEventSource[] = [];
    const api = fakeApi([chain()]);
    render(
      <TaskDetail
        task={task()}
        client={api}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
        streamFactory={(url) => {
          const source = new FakeEventSource(url);
          sources.push(source);
          return source;
        }}
      />,
    );

    await screen.findByRole("button", { name: /^主画布/ });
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

  it("switches to the report view", async () => {
    const api: TaskDetailApi = {
      ...fakeApi([chain()]),
      reports: vi.fn(async () => ({ summary: "任务完成", vulnerabilities: [] })),
    };
    render(
      <TaskDetail
        task={task()}
        client={api}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
      />,
    );

    await screen.findByRole("button", { name: /^主画布/ });
    fireEvent.click(screen.getByRole("button", { name: "报告" }));

    expect(await screen.findByText("任务完成")).toBeTruthy();
    expect(screen.getByRole("region", { name: "任务总结" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "报告" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("reports refs that point at a missing chain", async () => {
    const api = fakeApi([chain()], {
      root: projection("root", [graphNode({ refs: ["ghost/N1"] })]),
    });
    render(
      <TaskDetail
        task={task()}
        client={api}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
      />,
    );

    await screen.findByRole("button", { name: /^主画布/ });
    fireEvent.click(screen.getByRole("button", { name: "总览" }));
    fireEvent.click(await screen.findByRole("button", { name: "↗ ghost/N1" }));

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "找不到目标画布：ghost");
    expect(screen.queryByTestId("canvas-pane")).toBeNull();
  });

  it("shows empty states and surfaces chain errors", async () => {
    const empty = render(
      <TaskDetail
        task={task()}
        client={fakeApi([])}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
      />,
    );

    expect(await screen.findByText(/尚未产生画布/)).toBeTruthy();
    expect(screen.getByText(/选择任务画布/)).toBeTruthy();
    empty.unmount();

    const failing: TaskDetailApi = {
      ...fakeApi([]),
      chains: vi.fn(async () => {
        throw new Error("加载失败");
      }),
    };
    render(
      <TaskDetail
        task={task()}
        client={failing}
        onBack={() => undefined}
        refreshIntervalMs={1_000_000}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "加载失败");
  });

  it("calls onBack from the header action", async () => {
    const onBack = vi.fn();
    render(
      <TaskDetail
        task={task()}
        client={fakeApi([])}
        onBack={onBack}
        refreshIntervalMs={1_000_000}
      />,
    );

    await waitFor(() => expect(screen.getByText(/尚未产生画布/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "返回任务列表" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
