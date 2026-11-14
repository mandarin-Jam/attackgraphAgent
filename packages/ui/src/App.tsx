import type { TaskRecord } from "@attackgraph/shared";
import { useEffect, useMemo, useState } from "react";
import { AttackgraphApiClient } from "./api/client.js";
import { StatusBadge } from "./components/StatusBadge.js";
import { TaskConsole } from "./pages/TaskConsole.js";

type HealthState = "checking" | "ok" | "down";

export function App() {
  const client = useMemo(() => new AttackgraphApiClient(), []);
  const [health, setHealth] = useState<HealthState>("checking");
  const [selected, setSelected] = useState<TaskRecord | null>(null);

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

  return (
    <div className="app-shell">
      <header className="app-header">
        <div>
          <p className="app-eyebrow">AttackGraph</p>
          <h1>任务查看器</h1>
        </div>
        <span className={`health health-${health}`} role="status">
          {health === "checking" ? "连接中…" : health === "ok" ? "服务在线" : "服务不可达"}
        </span>
      </header>

      <div className="app-body">
        <nav className="app-sidebar" aria-label="视图">
          <h2>视图</h2>
          <button
            type="button"
            className={`nav-button${selected === null ? " nav-button-active" : ""}`}
            onClick={() => setSelected(null)}
          >
            任务控制台
          </button>
          {selected !== null && (
            <div className="sidebar-selection">
              <p className="muted small">当前任务</p>
              <strong>{selected.name}</strong>
              <StatusBadge status={selected.status} pauseReason={selected.pauseReason} />
            </div>
          )}
        </nav>

        <main className="app-main">
          {selected === null ? (
            <TaskConsole client={client} onSelectTask={setSelected} />
          ) : (
            <section className="placeholder-panel">
              <div className="section-heading">
                <div>
                  <h2>{selected.name}</h2>
                  <p className="section-hint mono">{selected.id}</p>
                </div>
                <button type="button" className="button" onClick={() => setSelected(null)}>
                  返回任务列表
                </button>
              </div>
              <p>任务画布与报告将在后续阶段接入。</p>
            </section>
          )}
        </main>
      </div>
    </div>
  );
}
