import type { ChainSummary } from "@attackgraph/core";
import type { GraphNode, GraphProjection, TaskRecord, UserNodeAddInput } from "@attackgraph/shared";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { type EventSourceFactory, TaskStatusStream, type TaskStreamState } from "../api/sse.js";
import type { CanvasApi, CanvasNodeApi } from "../canvas/CanvasPane.js";
import { type CrossChainRef, collectChainRefs, parseCanvasRef } from "../canvas/refs.js";
import { ReportPanel, type ReportPanelApi } from "../components/ReportPanel.js";
import { StatusBadge } from "../components/StatusBadge.js";

/** UI-3/UI-5/UI-6/UI-7: multi-canvas panes, overview, refs, reports, and live updates. */

/** React Flow dominates the bundle; load the canvas only when a pane opens. */
const CanvasPane = lazy(() =>
  import("../canvas/CanvasPane.js").then((module) => ({ default: module.CanvasPane })),
);

export interface TaskDetailApi extends CanvasApi, ReportPanelApi {
  chains(taskId: string): Promise<ChainSummary[]>;
  taskStreamUrl?(taskId: string): string;
  createUserNode?(
    taskId: string,
    chain: string,
    input: UserNodeAddInput,
  ): Promise<{ revision: number; node: GraphNode }>;
  setUserNodePosition?(
    taskId: string,
    chain: string,
    nodeId: string,
    position: { x: number; y: number },
  ): Promise<unknown>;
}

const STREAM_LABELS: Record<TaskStreamState, string> = {
  connecting: "实时连接中…",
  open: "",
  reconnecting: "实时连接中断，正在重连…",
  stopped: "",
};

export const OPEN_CHAINS_STORAGE_PREFIX = "attackgraph:open-chains:";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export function readOpenChains(storage: StorageLike | null, taskId: string): string[] {
  if (storage === null) return [];
  try {
    const raw = storage.getItem(`${OPEN_CHAINS_STORAGE_PREFIX}${taskId}`);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((value): value is string => typeof value === "string"))];
  } catch {
    return [];
  }
}

export function writeOpenChains(
  storage: StorageLike | null,
  taskId: string,
  chains: readonly string[],
): void {
  if (storage === null) return;
  try {
    storage.setItem(`${OPEN_CHAINS_STORAGE_PREFIX}${taskId}`, JSON.stringify(chains));
  } catch {
    // Storage may be disabled (private mode, quota); the UI still works in-memory.
  }
}

function browserStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface TaskDetailProps {
  task: TaskRecord;
  client: TaskDetailApi;
  onBack: () => void;
  refreshIntervalMs?: number;
  /** Injectable EventSource factory; when omitted the browser global is used. */
  streamFactory?: EventSourceFactory;
}

type DetailView = "canvases" | "overview" | "reports";

interface LiveTaskState {
  status: TaskRecord["status"];
  pauseReason?: string;
}

interface RefReturnState {
  view: DetailView;
  openChains: string[];
  highlight: Record<string, string>;
}

const VIEW_LABELS: Readonly<Record<DetailView, string>> = Object.freeze({
  canvases: "画布",
  overview: "总览",
  reports: "报告",
});

export function TaskDetail({
  task,
  client,
  onBack,
  refreshIntervalMs = 10_000,
  streamFactory,
}: TaskDetailProps) {
  const [chains, setChains] = useState<ChainSummary[]>([]);
  const [openChains, setOpenChains] = useState<string[]>(() =>
    readOpenChains(browserStorage(), task.id),
  );
  const [view, setView] = useState<DetailView>("canvases");
  const [highlight, setHighlight] = useState<Record<string, string>>({});
  const [refStack, setRefStack] = useState<RefReturnState[]>([]);
  const [overviewRefs, setOverviewRefs] = useState<CrossChainRef[]>([]);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [liveTask, setLiveTask] = useState<LiveTaskState>({
    status: task.status,
    ...(task.pauseReason === undefined ? {} : { pauseReason: task.pauseReason }),
  });
  const [streamState, setStreamState] = useState<TaskStreamState>("connecting");
  const [reportRefreshKey, setReportRefreshKey] = useState(0);
  const activeRef = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await client.chains(task.id);
      if (!activeRef.current) return;
      setChains(next);
      setError(null);
      setOpenChains((current) => {
        const available = new Set(next.map((chain) => chain.chain));
        const filtered = current.filter((chain) => available.has(chain));
        return filtered.length === current.length ? current : filtered;
      });
    } catch (reason) {
      if (activeRef.current) setError(messageOf(reason));
    } finally {
      if (activeRef.current) setLoading(false);
    }
  }, [client, task.id]);

  useEffect(() => {
    activeRef.current = true;
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, refreshIntervalMs);
    return () => {
      activeRef.current = false;
      clearInterval(timer);
    };
  }, [refresh, refreshIntervalMs]);

  useEffect(() => {
    if (streamFactory === undefined && typeof EventSource === "undefined") {
      setStreamState("stopped");
      return;
    }
    const stream = new TaskStatusStream(task.id, {
      ...(client.taskStreamUrl === undefined ? {} : { streamUrl: client.taskStreamUrl(task.id) }),
      ...(streamFactory === undefined ? {} : { eventSourceFactory: streamFactory }),
      onStatus: (event) => {
        setLiveTask({
          status: event.status,
          ...(event.pauseReason === undefined ? {} : { pauseReason: event.pauseReason }),
        });
        void refresh();
      },
      onGraphRevision: () => {
        void refresh();
      },
      onArtifactReady: () => {
        setReportRefreshKey((value) => value + 1);
      },
      onStateChange: setStreamState,
    });
    stream.start();
    return () => stream.stop();
  }, [client, refresh, streamFactory, task.id]);

  useEffect(() => {
    writeOpenChains(browserStorage(), task.id, openChains);
  }, [openChains, task.id]);

  useEffect(() => {
    if (view !== "overview" || chains.length === 0) return;
    let active = true;
    setOverviewLoading(true);
    void Promise.all(
      chains.map(async (summary) => {
        try {
          return await client.graph(task.id, summary.chain);
        } catch {
          return null;
        }
      }),
    ).then((projections) => {
      if (!active) return;
      setOverviewRefs(
        collectChainRefs(projections.filter((item): item is GraphProjection => item !== null)),
      );
      setOverviewLoading(false);
    });
    return () => {
      active = false;
    };
  }, [view, chains, client, task.id]);

  const toggleChain = (chain: ChainSummary): void => {
    setOpenChains((current) =>
      current.includes(chain.chain)
        ? current.filter((item) => item !== chain.chain)
        : [...current, chain.chain],
    );
  };

  const closeChain = (chain: string): void => {
    setOpenChains((current) => current.filter((item) => item !== chain));
    setHighlight((current) => {
      if (!(chain in current)) return current;
      const next = { ...current };
      delete next[chain];
      return next;
    });
  };

  /** UI-5: follow a cross-canvas ref, opening or focusing the target pane. */
  const openRef = useCallback(
    (ref: string) => {
      const parsed = parseCanvasRef(ref);
      if (parsed === null) {
        setError(`无效的画布引用：${ref}`);
        return;
      }
      if (!chains.some((summary) => summary.chain === parsed.chain)) {
        setError(`找不到目标画布：${parsed.chain}`);
        return;
      }
      setError(null);
      setRefStack((current) => [
        ...current.slice(-9),
        { view, openChains: [...openChains], highlight: { ...highlight } },
      ]);
      setOpenChains((current) =>
        current.includes(parsed.chain) ? current : [...current, parsed.chain],
      );
      setHighlight((current) => {
        const next = { ...current };
        if (parsed.node === undefined) delete next[parsed.chain];
        else next[parsed.chain] = parsed.node;
        return next;
      });
      setView("canvases");
    },
    [chains, view, openChains, highlight],
  );

  const nodeApiFor = useCallback(
    (chain: string): CanvasNodeApi | undefined => {
      const create = client.createUserNode;
      const move = client.setUserNodePosition;
      if (create === undefined || move === undefined) return undefined;
      return {
        create: (input) => create.call(client, task.id, chain, input),
        move: (nodeId, position) => move.call(client, task.id, chain, nodeId, position),
      };
    },
    [client, task.id],
  );

  const goBack = useCallback(() => {
    const previous = refStack[refStack.length - 1];
    if (previous === undefined) return;
    setView(previous.view);
    setOpenChains(previous.openChains);
    setHighlight(previous.highlight);
    setRefStack((current) => current.slice(0, -1));
  }, [refStack]);

  const openSummaries = openChains
    .map((name) => chains.find((chain) => chain.chain === name))
    .filter((chain): chain is ChainSummary => chain !== undefined);

  const streamLabel = STREAM_LABELS[streamState];
  const viewLabel =
    view === "reports" ? "报告视图" : view === "overview" ? "任务总览" : "已打开的画布";

  return (
    <section className="task-detail" aria-labelledby="task-detail-title" aria-busy={loading}>
      <div className="section-heading">
        <div>
          <h2 id="task-detail-title" title={task.name}>
            {task.name}
          </h2>
          <p className="section-hint mono" title={task.id} translate="no">
            {task.id}
          </p>
        </div>
        <div className="heading-meta">
          <fieldset className="view-toggle" aria-label="视图切换">
            {(Object.keys(VIEW_LABELS) as DetailView[]).map((item) => (
              <button
                type="button"
                className="button button-small"
                key={item}
                aria-pressed={view === item}
                onClick={() => setView(item)}
              >
                {VIEW_LABELS[item]}
              </button>
            ))}
          </fieldset>
          {refStack.length > 0 && (
            <button
              type="button"
              className="button button-small"
              onClick={goBack}
              title="回到跳转前的画布视图"
            >
              ← 返回上一画布
            </button>
          )}
          {streamLabel !== "" && (
            <span className={`stream-state stream-${streamState}`} role="status">
              {streamLabel}
            </span>
          )}
          <StatusBadge
            key={`${liveTask.status}:${liveTask.pauseReason ?? ""}`}
            status={liveTask.status}
            pauseReason={liveTask.pauseReason}
          />
          <button type="button" className="button" onClick={onBack}>
            返回任务列表
          </button>
        </div>
      </div>

      {error !== null && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      <div className="detail-grid">
        <aside className="chain-list" aria-label="任务画布">
          <div className="chain-list-heading">
            <h3>任务画布</h3>
            <span className="chain-count">{chains.length}</span>
          </div>
          {loading ? (
            <p className="empty-hint" role="status">
              正在加载画布…
            </p>
          ) : chains.length === 0 ? (
            <p className="empty-hint">该任务尚未产生画布。</p>
          ) : (
            <ul className="chain-items">
              {chains.map((chain) => {
                const open = openChains.includes(chain.chain);
                return (
                  <li key={chain.chain}>
                    <button
                      type="button"
                      className={`chain-item${open ? " chain-item-active" : ""}`}
                      aria-pressed={open}
                      title={`${open ? "关闭" : "打开"}画布 ${chain.title || chain.chain}`}
                      onClick={() => toggleChain(chain)}
                    >
                      <span className="chain-item-title">{chain.title || chain.chain}</span>
                      <span className="chain-item-meta mono" translate="no">
                        {chain.chain}
                      </span>
                      <span className="chain-item-meta">
                        {chain.agent || "unknown"} · {chain.nodeCount} 节点 · {chain.edgeCount} 边 ·
                        rev {chain.revision}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        <section
          className={view === "canvases" ? "canvas-panes" : "canvas-overview"}
          aria-label={viewLabel}
        >
          {view === "reports" ? (
            <ReportPanel taskId={task.id} client={client} refreshKey={reportRefreshKey} />
          ) : view === "overview" ? (
            overviewLoading ? (
              <p className="empty-hint" role="status">
                正在加载总览…
              </p>
            ) : chains.length === 0 ? (
              <p className="empty-hint">该任务尚未产生画布。</p>
            ) : (
              <div className="overview-grid">
                {chains.map((summary) => {
                  const outgoing = overviewRefs.filter((ref) => ref.from === summary.chain);
                  return (
                    <article className="overview-card" key={summary.chain}>
                      <header className="overview-card-header">
                        <div>
                          <h3 title={summary.title || summary.chain}>
                            {summary.title || summary.chain}
                          </h3>
                          <p className="muted small mono" translate="no">
                            {summary.chain}
                          </p>
                        </div>
                        <button
                          type="button"
                          className="button button-small"
                          onClick={() => toggleChain(summary)}
                        >
                          打开画布
                        </button>
                      </header>
                      <p className="overview-meta">
                        {summary.agent || "unknown"} · {summary.nodeCount} 节点 ·{" "}
                        {summary.edgeCount} 边 · {summary.summaryCount} 个总结 · rev{" "}
                        {summary.revision}
                      </p>
                      <div className="overview-refs">
                        <span className="muted small">跨画布引用</span>
                        {outgoing.length === 0 ? (
                          <p className="muted small">无</p>
                        ) : (
                          outgoing.map((ref) => (
                            <button
                              type="button"
                              className="ref-chip"
                              key={`${ref.from}-${ref.ref}`}
                              title={`来自 ${ref.sourceNode} ${ref.sourceTitle}`}
                              onClick={() => openRef(ref.ref)}
                            >
                              ↗ {ref.ref}
                            </button>
                          ))
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )
          ) : openSummaries.length === 0 ? (
            <div className="placeholder-panel">
              <h2>选择任务画布</h2>
              <p>点击左侧画布可并排打开多个窗格；打开状态会保存在当前浏览器。</p>
            </div>
          ) : (
            <div className={`canvas-grid canvas-grid-${Math.min(openSummaries.length, 3)}`}>
              {openSummaries.map((chain) => (
                <article className="canvas-pane" key={chain.chain}>
                  <header className="canvas-pane-header">
                    <div>
                      <h3 title={chain.title || chain.chain}>{chain.title || chain.chain}</h3>
                      <p className="muted small mono" translate="no">
                        {chain.chain} · rev {chain.revision} · {chain.summaryCount} 个总结
                      </p>
                    </div>
                    <button
                      type="button"
                      className="button button-small"
                      aria-label={`关闭画布 ${chain.title || chain.chain}`}
                      onClick={() => closeChain(chain.chain)}
                    >
                      关闭
                    </button>
                  </header>
                  <Suspense
                    fallback={
                      <p className="empty-hint canvas-message" role="status">
                        正在加载画布模块…
                      </p>
                    }
                  >
                    <CanvasPane
                      taskId={task.id}
                      chain={chain.chain}
                      revision={chain.revision}
                      client={client}
                      nodeApi={nodeApiFor(chain.chain)}
                      onOpenRef={openRef}
                      highlightNodeId={highlight[chain.chain]}
                    />
                  </Suspense>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
