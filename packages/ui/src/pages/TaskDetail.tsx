import type { ChainSummary } from "@attackgraph/core";
import type { AttackgraphEventEnvelope } from "@attackgraph/ipc";
import type { TaskRecord } from "@attackgraph/shared";
import {
  type KeyboardEvent,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { CanvasApi } from "../canvas/CanvasPane.js";
import { findCommunicationCounterpart, parseCanvasRef, type RefSource } from "../canvas/refs.js";
import { errorText, logError } from "../logs/log-store.js";

/** UI-3/UI-5/UI-6/UI-7: tabbed canvases, refs, reports, and live updates. */

/** 实时通道状态：IPC 订阅建立后即稳定，不会重连。 */
export type TaskStreamState = "connecting" | "open" | "stopped";

/** Bridge to the chat panel, owned by `TaskDetail`. */
export interface TaskDetailChatHandle {
  /** Reveal this message and visually mark it for a short while. */
  revealMessage: (messageId: string) => void;
}

/** React Flow dominates the bundle; load the canvas only when a tab is shown. */
const CanvasPane = lazy(() =>
  import("../canvas/CanvasPane.js").then((module) => ({ default: module.CanvasPane })),
);

export interface TaskDetailApi extends CanvasApi {
  chains(taskId: string): Promise<ChainSummary[]>;
  /** 订阅任务实时事件（IPC 推送）；返回取消订阅函数。 */
  watchTask?(taskId: string, handler: (envelope: AttackgraphEventEnvelope) => void): () => void;
  pauseTask?(taskId: string): Promise<TaskRecord>;
  resumeTask?(taskId: string): Promise<TaskRecord>;
  cancelTask?(taskId: string): Promise<void>;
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

/** 任务运行时长；超过 1 小时显示 `H:MM:SS`，否则 `MM:SS`。 */
export function formatRunTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

export interface TaskDetailProps {
  task: TaskRecord;
  client: TaskDetailApi;
  refreshIntervalMs?: number;
  /**
   * Chat column the canvas can point at. Both are optional so the page still
   * works standalone (tests, embeds without a chat panel).
   */
  chat?: TaskDetailChatHandle;
  onOpenChat?: () => void;
}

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
  chat,
  onOpenChat,
}: TaskDetailProps) {
  const [chains, setChains] = useState<ChainSummary[]>([]);
  const [activeChain, setActiveChain] = useState<string | null>(() =>
    readActiveChain(browserStorage(), task.id),
  );
  const [highlight, setHighlight] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<TaskStreamState>("connecting");
  const [now, setNow] = useState(() => Date.now());
  const activeRef = useRef(true);
  const refRequestRef = useRef(0);

  // 运行中的任务每秒刷新一次已运行时长；终态使用 endedAt，不再跳动。
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the clock on task switch
  useEffect(() => {
    setNow(Date.now());
    if (task.status !== "running") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [task.id, task.status]);

  const startedAtMs = Date.parse(task.createdAt);
  const endedAtMs = task.endedAt === undefined ? Number.NaN : Date.parse(task.endedAt);
  const elapsedMs = Number.isFinite(startedAtMs)
    ? Math.max(0, (Number.isFinite(endedAtMs) ? endedAtMs : now) - startedAtMs)
    : 0;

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
      logError("task", errorText(reason));
      if (activeRef.current) setError(messageOf(reason));
    } finally {
      if (activeRef.current) setLoading(false);
    }
  }, [client, task.id]);

  // 任务以 error 结束时在输出栏留痕；事件流可能因订阅时机错过，这里兜底。
  useEffect(() => {
    if (task.outcome !== "error") return;
    logError("task", `任务 ${task.id} 失败：${task.errorSummary ?? "未知错误"}`);
  }, [task.id, task.outcome, task.errorSummary]);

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
    if (client.watchTask === undefined) {
      setStreamState("stopped");
      return;
    }
    setStreamState("connecting");
    const off = client.watchTask(task.id, (envelope) => {
      // 首帧到达即认为通道已通。
      setStreamState("open");
      // 节点增删改立即重绘画布，其余事件（消息/活动）由各自面板处理。
      if (envelope.event === "graph.revision") {
        void refresh();
      }
    });
    return () => {
      off();
      setStreamState("stopped");
    };
  }, [client, refresh, task.id]);

  useEffect(() => {
    writeActiveChain(browserStorage(), task.id, activeChain);
  }, [activeChain, task.id]);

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
  }, []);

  /**
   * Canvas → chat: a clicked node names the message it was produced in. Make
   * sure the chat column is there, then let the panel reveal that message.
   */
  const openMessage = useCallback(
    (messageId: string) => {
      onOpenChat?.();
      chat?.revealMessage(messageId);
    },
    [chat, onOpenChat],
  );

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

  const activeSummary = chains.find((chain) => chain.chain === activeChain) ?? null;
  const streamLabel = STREAM_LABELS[streamState];

  return (
    <section className="task-detail" aria-label={task.name} aria-busy={loading}>
      {streamLabel !== "" && (
        <p className="stream-state stream-notice" role="status">
          {streamLabel}
        </p>
      )}

      {error !== null && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {task.outcome === "error" && (
        <div className="alert alert-error" role="alert">
          任务因错误结束
          {task.errorSummary === undefined ? "。" : `：${task.errorSummary}`}
        </div>
      )}

      {loading && chains.length === 0 ? (
        <p className="empty-hint" role="status">
          正在加载画布…
        </p>
      ) : chains.length === 0 ? (
        <div className="placeholder-panel">
          <h2>尚无推理画布</h2>
          <p>该任务尚未产生攻击图画布。</p>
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
            <span className="chain-tab-runtime" role="status" title="任务已运行时间">
              运行 {formatRunTime(elapsedMs)}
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
                  onOpenRef={openRef}
                  highlightNodeId={highlight[activeSummary.chain]}
                  onOpenMessage={openMessage}
                />
              </Suspense>
            </article>
          )}
        </>
      )}
    </section>
  );
}
