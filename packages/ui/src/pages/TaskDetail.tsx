import type { ChainSummary } from "@attackgraph/core";
import type { AttackgraphEventEnvelope, TaskAssetView } from "@attackgraph/ipc";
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
import { AssetPanel, type AssetPanelApi } from "../components/AssetPanel.js";
import { type ChatClient, ChatPanel, type ChatReference } from "../components/ChatPanel.js";

/** UI-3/UI-5/UI-6/UI-7: tabbed canvases, refs, reports, and live updates. */

/** 实时通道状态：IPC 订阅建立后即稳定，不会重连。 */
export type TaskStreamState = "connecting" | "open" | "stopped";

/** React Flow dominates the bundle; load the canvas only when a tab is shown. */
const CanvasPane = lazy(() =>
  import("../canvas/CanvasPane.js").then((module) => ({ default: module.CanvasPane })),
);

export interface TaskDetailApi extends CanvasApi {
  chains(taskId: string): Promise<ChainSummary[]>;
  /** 任务资产视图（从攻击图推导）。 */
  assets?(taskId: string): Promise<TaskAssetView>;
  /** 订阅任务实时事件（IPC 推送）；返回取消订阅函数。 */
  watchTask?(taskId: string, handler: (envelope: AttackgraphEventEnvelope) => void): () => void;
  pauseTask?(taskId: string): Promise<TaskRecord>;
  resumeTask?(taskId: string): Promise<TaskRecord>;
  cancelTask?(taskId: string): Promise<TaskRecord>;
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

/** 任务级顶层标签：推理（攻击图）与资产。 */
export type TaskTab = "reasoning" | "assets";

export const TASK_TAB_LABELS: Readonly<Record<TaskTab, string>> = Object.freeze({
  reasoning: "推理",
  assets: "资产",
});

const TASK_TAB_ORDER: readonly TaskTab[] = ["assets", "reasoning"];

/** 任务打开时默认展示的标签。 */
export const DEFAULT_TASK_TAB: TaskTab = "assets";

/** 每个任务各自记住自己停在哪个标签，切换任务时随之切换。 */
const ACTIVE_TABS = new Map<string, TaskTab>();

export function readActiveTab(taskId: string): TaskTab {
  return ACTIVE_TABS.get(taskId) ?? DEFAULT_TASK_TAB;
}

export function writeActiveTab(taskId: string, tab: TaskTab): void {
  ACTIVE_TABS.set(taskId, tab);
}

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

export interface TaskDetailProps {
  task: TaskRecord;
  client: TaskDetailApi;
  refreshIntervalMs?: number;
}

function tabId(chain: string): string {
  return `canvas-tab-${encodeURIComponent(chain)}`;
}

function tabPanelId(chain: string): string {
  return `canvas-panel-${encodeURIComponent(chain)}`;
}

export function TaskDetail({ task, client, refreshIntervalMs = 10_000 }: TaskDetailProps) {
  const [references, setReferences] = useState<ChatReference[]>([]);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [chains, setChains] = useState<ChainSummary[]>([]);
  const [activeChain, setActiveChain] = useState<string | null>(() =>
    readActiveChain(browserStorage(), task.id),
  );
  // 标签与任务绑定：按 task.id 分别记忆，切任务时恢复各自的位置。
  const [activeTab, setActiveTab] = useState<TaskTab>(() => readActiveTab(task.id));
  /** 资产页首次加载后上报的总数；null 表示还没拿到。 */
  const [assetTotal, setAssetTotal] = useState<number | null>(null);
  /** 用户在本任务里手动选过标签，则不再自动回落。 */
  const userPickedTabRef = useRef(false);
  const [assetRefreshKey, setAssetRefreshKey] = useState(0);
  const [highlight, setHighlight] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [streamState, setStreamState] = useState<TaskStreamState>("connecting");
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
    if (client.watchTask === undefined) {
      setStreamState("stopped");
      return;
    }
    setStreamState("connecting");
    const off = client.watchTask(task.id, (envelope) => {
      // 首帧到达即认为通道已通。
      setStreamState("open");
      // 图有新版本时资产也会变，顺手让资产页重取一次快照。
      if (envelope.event === "graph.revision") setAssetRefreshKey((value) => value + 1);
      void refresh();
    });
    return () => {
      off();
      setStreamState("stopped");
    };
  }, [client, refresh, task.id]);

  useEffect(() => {
    writeActiveChain(browserStorage(), task.id, activeChain);
  }, [activeChain, task.id]);

  // 任务切换时重新读取该任务自己的标签状态。
  useEffect(() => {
    setActiveTab(readActiveTab(task.id));
    setAssetTotal(null);
    userPickedTabRef.current = false;
  }, [task.id]);

  /**
   * 新任务还没有资产时，停在空白的资产页没有意义：
   * 自动回落到推理，等资产出现后再由用户自己切回去。
   */
  useEffect(() => {
    if (activeTab !== "assets" || userPickedTabRef.current) return;
    if (assetTotal !== 0) return;
    setActiveTab("reasoning");
    writeActiveTab(task.id, "reasoning");
  }, [activeTab, assetTotal, task.id]);

  const selectTab = useCallback(
    (tab: TaskTab) => {
      userPickedTabRef.current = true;
      setActiveTab(tab);
      writeActiveTab(task.id, tab);
    },
    [task.id],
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

  const chatClient = client as unknown as ChatClient;

  const addReference = useCallback((ref: ChatReference) => {
    setReferences((current) =>
      current.some((item) => item.chain === ref.chain && item.nodeId === ref.nodeId)
        ? current
        : [...current, ref],
    );
  }, []);

  const removeReference = useCallback((ref: ChatReference) => {
    setReferences((current) =>
      current.filter((item) => !(item.chain === ref.chain && item.nodeId === ref.nodeId)),
    );
  }, []);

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

      <div className="task-tabs" role="tablist" aria-label="任务视图">
        {TASK_TAB_ORDER.map((tab) => (
          <button
            type="button"
            key={tab}
            role="tab"
            aria-selected={activeTab === tab}
            tabIndex={activeTab === tab ? 0 : -1}
            className={`task-tab${activeTab === tab ? " task-tab-active" : ""}`}
            onClick={() => selectTab(tab)}
          >
            {TASK_TAB_LABELS[tab]}
          </button>
        ))}
      </div>

      {activeTab === "assets" ? (
        client.assets === undefined ? (
          <p className="ide-pane-hint">当前客户端不支持资产视图。</p>
        ) : (
          <div className="task-tab-panel">
            <AssetPanel
              taskId={task.id}
              client={client as AssetPanelApi}
              refreshKey={assetRefreshKey}
              onLoaded={setAssetTotal}
            />
          </div>
        )
      ) : loading && chains.length === 0 ? (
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
                  onReferenceNode={addReference}
                  onOpenRef={openRef}
                  highlightNodeId={highlight[activeSummary.chain]}
                />
              </Suspense>
            </article>
          )}
        </>
      )}

      {chatClient !== undefined && (
        <ChatPanel
          taskId={task.id}
          api={chatClient}
          references={references}
          onRemoveReference={removeReference}
          onSent={() => setReferences([])}
          collapsed={chatCollapsed}
          onToggleCollapse={() => setChatCollapsed((value) => !value)}
        />
      )}
    </section>
  );
}
