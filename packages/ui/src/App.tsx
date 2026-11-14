import type { TaskRecord } from "@attackgraph/shared";
import { useCallback, useEffect, useMemo, useState } from "react";
import { AttackgraphApiClient } from "./api/client.js";
import { StatusBadge } from "./components/StatusBadge.js";
import { HomePage, type TaskOpenOptions } from "./pages/HomePage.js";
import { TaskDetail } from "./pages/TaskDetail.js";

/** Viewer shell: home workspace plus deep-linkable task detail. */

type HealthState = "checking" | "ok" | "down";

const TASK_HASH_PREFIX = "#/tasks/";
const DEFAULT_TITLE = "AttackGraph 工作台";

/** Read a task id from `#/tasks/<id>`, tolerating malformed or encoded input. */
export function parseTaskHash(hash: string): string | null {
  if (!hash.startsWith(TASK_HASH_PREFIX)) return null;
  const raw = hash.slice(TASK_HASH_PREFIX.length).trim();
  if (raw === "") return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function taskHash(taskId: string): string {
  return `${TASK_HASH_PREFIX}${encodeURIComponent(taskId)}`;
}

function clearHash(): void {
  window.history.pushState({}, "", `${window.location.pathname}${window.location.search}`);
}

export function App() {
  const client = useMemo(() => new AttackgraphApiClient(), []);
  const [health, setHealth] = useState<HealthState>("checking");
  const [selected, setSelected] = useState<TaskRecord | null>(null);
  const [detailOptions, setDetailOptions] = useState<TaskOpenOptions>({});
  const [linkError, setLinkError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    client
      .health()
      .then(() => {
        if (active) setHealth("ok");
      })
      .catch(() => {
        if (active) setHealth("down");
      });
    return () => {
      active = false;
    };
  }, [client]);

  // Keep the selected task in the URL so reloads and history navigation work.
  useEffect(() => {
    let active = true;
    const syncFromHash = (): void => {
      const taskId = parseTaskHash(window.location.hash);
      if (taskId === null) {
        setSelected(null);
        setDetailOptions({});
        setLinkError(null);
        return;
      }
      void client
        .getTask(taskId)
        .then((task) => {
          if (active) {
            setSelected(task);
            setDetailOptions({});
            setLinkError(null);
          }
        })
        .catch((reason: unknown) => {
          if (!active) return;
          setSelected(null);
          setLinkError(reason instanceof Error ? reason.message : String(reason));
        });
    };

    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => {
      active = false;
      window.removeEventListener("hashchange", syncFromHash);
    };
  }, [client]);

  useEffect(() => {
    document.title = selected === null ? DEFAULT_TITLE : `${selected.name} · AttackGraph`;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [selected]);

  const selectTask = useCallback((task: TaskRecord, options: TaskOpenOptions = {}) => {
    setSelected(task);
    setDetailOptions(options);
    setLinkError(null);
    window.history.pushState({}, "", taskHash(task.id));
  }, []);

  const backToHome = useCallback(() => {
    setSelected(null);
    setDetailOptions({});
    setLinkError(null);
    clearHash();
  }, []);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>

      <header className="app-header">
        <div className="app-brand">
          <span className="app-mark" aria-hidden="true" translate="no">
            AG
          </span>
          <div>
            <p className="app-eyebrow" translate="no">
              AttackGraph
            </p>
            <h1>工作台</h1>
          </div>
        </div>
        <span className={`health health-${health}`} role="status">
          {health === "checking" ? "连接中…" : health === "ok" ? "服务在线" : "服务不可达"}
        </span>
      </header>

      <div className="app-body">
        <nav className="app-sidebar" aria-label="视图">
          <div className="sidebar-section">
            <h2 className="sidebar-title">视图</h2>
            <button
              type="button"
              className={`nav-button${selected === null ? " nav-button-active" : ""}`}
              aria-current={selected === null ? "page" : undefined}
              onClick={backToHome}
            >
              主页
            </button>
          </div>

          {selected !== null && (
            <div className="sidebar-section">
              <h2 className="sidebar-title">当前任务</h2>
              <div className="sidebar-selection">
                <strong className="sidebar-selection-title" title={selected.name}>
                  {selected.name}
                </strong>
                <StatusBadge status={selected.status} pauseReason={selected.pauseReason} />
                <div className="sidebar-meta">
                  <span className="mono" title={selected.id}>
                    {selected.id}
                  </span>
                  <span>{selected.mode === "multi" ? "多 Agent" : "单 Agent"}</span>
                  <span>{selected.targets.length} 个目标</span>
                </div>
              </div>
            </div>
          )}

          <p className="sidebar-footnote">所有数据来自本机控制面，仅监听 loopback。</p>
        </nav>

        <main className="app-main" id="main" tabIndex={-1}>
          {linkError !== null && (
            <div className="alert alert-error" role="alert">
              {linkError}
            </div>
          )}
          {selected === null ? (
            <HomePage client={client} onSelectTask={selectTask} />
          ) : (
            <TaskDetail
              key={selected.id}
              task={selected}
              client={client}
              onBack={backToHome}
              {...(detailOptions.view === undefined ? {} : { initialView: detailOptions.view })}
              {...(detailOptions.vulnerabilityId === undefined
                ? {}
                : { initialVulnerabilityId: detailOptions.vulnerabilityId })}
            />
          )}
        </main>
      </div>
    </div>
  );
}
