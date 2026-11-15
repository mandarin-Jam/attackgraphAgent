import type { ChainSummary } from "@attackgraph/core";
import type { GraphNode, TaskRecord, UserNodeAddInput } from "@attackgraph/shared";
import {
  type KeyboardEvent,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { NoteDiscussionApi } from "../api/client.js";
import { type EventSourceFactory, TaskStatusStream, type TaskStreamState } from "../api/sse.js";
import type { CanvasApi, CanvasNodeApi } from "../canvas/CanvasPane.js";
import { findCommunicationCounterpart, parseCanvasRef, type RefSource } from "../canvas/refs.js";
import { ReportPanel, type ReportPanelApi } from "../components/ReportPanel.js";
import { StatusBadge } from "../components/StatusBadge.js";

/** UI-3/UI-5/UI-6/UI-7: tabbed canvases, refs, reports, and live updates. */

/** React Flow dominates the bundle; load the canvas only when a tab is shown. */
const CanvasPane = lazy(() =>
  import("../canvas/CanvasPane.js").then((module) => ({ default: module.CanvasPane })),
);

export interface TaskDetailApi extends CanvasApi, ReportPanelApi, Partial<NoteDiscussionApi> {
  chains(taskId: string): Promise<ChainSummary[]>;
  taskStreamUrl?(taskId: string): string;
  pauseTask?(taskId: string): Promise<TaskRecord>;
  resumeTask?(taskId: string): Promise<TaskRecord>;
  cancelTask?(taskId: string): Promise<TaskRecord>;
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

export const ACTIVE_CHAIN_STORAGE_PREFIX = "attackgraph:active-chain:";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export function readActiveChain(storage: StorageLike | null, taskId: string): string | null {
  if (storage === null) return null;
  try {
    const raw = storage.getItem(`${ACTIVE_CHAIN_STORAGE_PREFIX}${taskId}`);
    return raw === null || raw === "" ? null : raw;
  } catch {
    return null;
  }
}

export function writeActiveChain(
  storage: StorageLike | null,
  taskId: string,
  chain: string | null,
): void {
  if (storage === null) return;
  try {
    storage.setItem(`${ACTIVE_CHAIN_STORAGE_PREFIX}${taskId}`, chain ?? "");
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

export type DetailView = "canvases" | "reports";

export interface TaskDetailProps {
  task: TaskRecord;
  client: TaskDetailApi;
  refreshIntervalMs?: number;
  /** Injectable EventSource factory; when omitted the browser global is used. */
  streamFactory?: EventSourceFactory;
  /** Initial view; used when opening a task directly from the vulnerability board. */
  initialView?: DetailView;
  /** Selects a vulnerability when the report view mounts. */
  initialVulnerabilityId?: string;
}

interface LiveTaskState {
  status: TaskRecord["status"];
  pauseReason?: string;
}

const VIEW_LABELS: Readonly<Record<DetailView, string>> = Object.freeze({
  canvases: "画布",
  reports: "报告",
});

function tabId(chain: string): string {
  return `canvas-tab-${encodeURIComponent(chain)}`;
}

function tabPanelId(chain: string): string {
  return `canvas-panel-${encodeURIComponent(chain)}`;
}

export function TaskDetail({
  task,
  client,
  refreshIntervalMs = 10_000,
  streamFactory,
  initialView = "canvases",
  initialVulnerabilityId,
}: TaskDetailProps) {
  const [chains, setChains] = useState<ChainSummary[]>([]);
  const [activeChain, setActiveChain] = useState<string | null>(() =>
    readActiveChain(browserStorage(), task.id),
  );
  const [view, setView] = useState<DetailView>(initialView);
  const [highlight, setHighlight] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [liveTask, setLiveTask] = useState<LiveTaskState>({
    status: task.status,
    ...(task.pauseReason === undefined ? {} : { pauseReason: task.pauseReason }),
  });
  const [streamState, setStreamState] = useState<TaskStreamState>("connecting");
  const [reportRefreshKey, setReportRefreshKey] = useState(0);
  const [actionBusy, setActionBusy] = useState(false);
  const activeRef = useRef(true);
  const refRequestRef = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const next = await client.chains(task.id);
      if (!activeRef.current) return;
      setChains(next);
      setActiveChain((current) =>
        current !== null && next.some((chain) => chain.chain === current)
          ? current
          : (next[0]?.chain ?? null),
      );
      setError(null);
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
    writeActiveChain(browserStorage(), task.id, activeChain);
  }, [activeChain, task.id]);

  const runTaskAction = useCallback(
    (action: "pause" | "resume" | "cancel") => {
      const method =
        action === "pause"
          ? client.pauseTask
          : action === "resume"
            ? client.resumeTask
            : client.cancelTask;
      if (method === undefined || actionBusy) return;
      setActionBusy(true);
      void method
        .call(client, task.id)
        .then((next) => {
          setLiveTask({
            status: next.status,
            ...(next.pauseReason === undefined ? {} : { pauseReason: next.pauseReason }),
          });
          setError(null);
          void refresh();
        })
        .catch((reason: unknown) => setError(messageOf(reason)))
        .finally(() => setActionBusy(false));
    },
    [actionBusy, client, refresh, task.id],
  );

  // Alt+1…9 mirrors the numbered canvas tabs (VSCode-style page switching).
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const match = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
      const raw = match?.[1] ?? (/^[1-9]$/.test(event.key) ? event.key : null);
      if (raw === null) return;
      const chain = chains[Number(raw) - 1];
      if (chain === undefined) return;
      event.preventDefault();
      setActiveChain(chain.chain);
      setView("canvases");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chains]);

  const openRef = useCallback(
    (ref: string, source?: RefSource) => {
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
      refRequestRef.current += 1;
      const request = refRequestRef.current;
      setActiveChain(parsed.chain);
      setView("canvases");

      if (parsed.node !== undefined) {
        const nodeId = parsed.node;
        setHighlight((current) => ({ ...current, [parsed.chain]: nodeId }));
        return;
      }

      setHighlight((current) => {
        const next: Record<string, string> = { ...current };
        delete next[parsed.chain];
        return next;
      });
      if (source === undefined) return;

      // A chain-only ref points at the communication node on the target
      // canvas, not just the canvas itself; resolve and focus that node.
      void client
        .graph(task.id, parsed.chain)
        .then((projection) => {
          if (refRequestRef.current !== request) return;
          const counterpart = findCommunicationCounterpart(projection, source);
          if (counterpart === undefined) return;
          setHighlight((current) => ({ ...current, [parsed.chain]: counterpart.id }));
        })
        .catch(() => {
          // Tab switching still succeeds; the target canvas reports its own load errors.
        });
    },
    [chains, client, task.id],
  );

  const selectChain = useCallback((chain: string) => {
    setActiveChain(chain);
    setView("canvases");
  }, []);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (chains.length === 0) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + delta + chains.length) % chains.length;
    const next = chains[nextIndex];
    if (next === undefined) return;
    selectChain(next.chain);
    const tabs =
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[nextIndex]?.focus();
  };

  const nodeApiFor = useCallback(
    (chain: string): CanvasNodeApi | undefined => {
      const create = client.createUserNode;
      if (create === undefined) return undefined;
      return {
        create: (input) => create.call(client, task.id, chain, input),
      };
    },
    [client, task.id],
  );

  const discussionApi = useMemo<NoteDiscussionApi | undefined>(() => {
    const start = client.startNoteDiscussion;
    const reply = client.replyNoteDiscussion;
    const end = client.endNoteDiscussion;
    if (start === undefined || reply === undefined || end === undefined) return undefined;
    return {
      startNoteDiscussion: start.bind(client),
      replyNoteDiscussion: reply.bind(client),
      endNoteDiscussion: end.bind(client),
    };
  }, [client]);

  const activeSummary = chains.find((chain) => chain.chain === activeChain) ?? null;
  const streamLabel = STREAM_LABELS[streamState];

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
          {streamLabel !== "" && (
            <span className={`stream-state stream-${streamState}`} role="status">
              {streamLabel}
            </span>
          )}
          {(client.pauseTask !== undefined ||
            client.resumeTask !== undefined ||
            client.cancelTask !== undefined) && (
            <fieldset className="row-actions task-actions" aria-label="任务控制">
              {client.pauseTask !== undefined && (
                <button
                  type="button"
                  className="button button-small"
                  disabled={actionBusy || liveTask.status !== "running"}
                  onClick={() => runTaskAction("pause")}
                >
                  暂停
                </button>
              )}
              {client.resumeTask !== undefined && (
                <button
                  type="button"
                  className="button button-small"
                  disabled={
                    actionBusy || (liveTask.status !== "pending" && liveTask.status !== "paused")
                  }
                  onClick={() => runTaskAction("resume")}
                >
                  恢复
                </button>
              )}
              {client.cancelTask !== undefined && (
                <button
                  type="button"
                  className="button button-small"
                  disabled={
                    actionBusy ||
                    (liveTask.status !== "pending" &&
                      liveTask.status !== "running" &&
                      liveTask.status !== "paused")
                  }
                  onClick={() => runTaskAction("cancel")}
                >
                  取消
                </button>
              )}
            </fieldset>
          )}
          <StatusBadge
            key={`${liveTask.status}:${liveTask.pauseReason ?? ""}`}
            status={liveTask.status}
            pauseReason={liveTask.pauseReason}
          />
        </div>
      </div>

      {error !== null && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {loading && chains.length === 0 ? (
        <p className="empty-hint" role="status">
          正在加载画布…
        </p>
      ) : chains.length === 0 ? (
        <div className="placeholder-panel">
          <h2>尚无画布</h2>
          <p>该任务尚未产生攻击图画布。</p>
        </div>
      ) : view === "reports" ? (
        <div className="report-tab-content">
          <ReportPanel
            taskId={task.id}
            client={client}
            refreshKey={reportRefreshKey}
            {...(initialVulnerabilityId === undefined ? {} : { initialVulnerabilityId })}
          />
        </div>
      ) : (
        <>
          <div className="chain-tabs-bar">
            <div className="chain-tabs" role="tablist" aria-label="任务画布">
              {chains.map((chain, index) => {
                const selected = chain.chain === activeChain;
                return (
                  <button
                    type="button"
                    role="tab"
                    id={tabId(chain.chain)}
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    className={`chain-tab${selected ? " chain-tab-active" : ""}`}
                    key={chain.chain}
                    title={`${chain.title || chain.chain}（Alt+${index + 1}）`}
                    onClick={() => selectChain(chain.chain)}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                  >
                    <span className="chain-tab-title">{chain.title || chain.chain}</span>
                    <span className="chain-tab-meta" title={`${chain.nodeCount} 个节点`}>
                      {chain.nodeCount} 节点
                    </span>
                    {index < 9 && (
                      <span className="chain-tab-shortcut" aria-hidden="true" translate="no">
                        {index + 1}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <span className="chain-tab-count" role="status">
              {chains.length} 个画布
            </span>
          </div>

          {activeSummary === null ? (
            <div className="placeholder-panel">
              <h2>选择任务画布</h2>
              <p>使用顶部标签或 Alt+1…9 切换画布。</p>
            </div>
          ) : (
            <article
              className="canvas-pane canvas-tabpanel"
              id={tabPanelId(activeSummary.chain)}
              role="tabpanel"
              aria-labelledby={tabId(activeSummary.chain)}
            >
              <Suspense
                fallback={
                  <p className="empty-hint canvas-message" role="status">
                    正在加载画布模块…
                  </p>
                }
              >
                <CanvasPane
                  taskId={task.id}
                  chain={activeSummary.chain}
                  title={activeSummary.title || activeSummary.chain}
                  revision={activeSummary.revision}
                  client={client}
                  nodeApi={nodeApiFor(activeSummary.chain)}
                  discussionApi={discussionApi}
                  onOpenRef={openRef}
                  highlightNodeId={highlight[activeSummary.chain]}
                />
              </Suspense>
            </article>
          )}
        </>
      )}
    </section>
  );
}
