import type { ChainSummary } from "@attackgraph/core";
import type { TaskRecord } from "@attackgraph/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { StatusBadge } from "../components/StatusBadge.js";

/** UI-3: task detail with a chain list and persisted multi-canvas panes. */

export interface TaskDetailApi {
  chains(taskId: string): Promise<ChainSummary[]>;
  svgUrl(taskId: string, chain: string, revision?: number): string;
}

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
}

export function TaskDetail({ task, client, onBack, refreshIntervalMs = 10_000 }: TaskDetailProps) {
  const [chains, setChains] = useState<ChainSummary[]>([]);
  const [openChains, setOpenChains] = useState<string[]>(() =>
    readOpenChains(browserStorage(), task.id),
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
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
    writeOpenChains(browserStorage(), task.id, openChains);
  }, [openChains, task.id]);

  const toggleChain = (chain: ChainSummary): void => {
    setOpenChains((current) =>
      current.includes(chain.chain)
        ? current.filter((item) => item !== chain.chain)
        : [...current, chain.chain],
    );
  };

  const closeChain = (chain: string): void => {
    setOpenChains((current) => current.filter((item) => item !== chain));
  };

  const openSummaries = openChains
    .map((name) => chains.find((chain) => chain.chain === name))
    .filter((chain): chain is ChainSummary => chain !== undefined);

  return (
    <section className="task-detail" aria-labelledby="task-detail-title">
      <div className="section-heading">
        <div>
          <h2 id="task-detail-title">{task.name}</h2>
          <p className="section-hint mono">{task.id}</p>
        </div>
        <div className="heading-meta">
          <StatusBadge status={task.status} pauseReason={task.pauseReason} />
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
            <span className="muted small">{chains.length}</span>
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
                      onClick={() => toggleChain(chain)}
                    >
                      <span className="chain-item-title">{chain.title || chain.chain}</span>
                      <span className="chain-item-meta mono">{chain.chain}</span>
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

        <section className="canvas-panes" aria-label="已打开的画布">
          {openSummaries.length === 0 ? (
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
                      <h3>{chain.title || chain.chain}</h3>
                      <p className="muted small mono">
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
                  <div className="canvas-pane-body">
                    <img
                      src={client.svgUrl(task.id, chain.chain, chain.revision)}
                      alt={`${chain.title || chain.chain} 画布快照`}
                      loading="lazy"
                    />
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
