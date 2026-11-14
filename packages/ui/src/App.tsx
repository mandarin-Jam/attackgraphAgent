import { useEffect, useState } from "react";
import { AttackgraphApiClient } from "./api/client.js";

type HealthState = "checking" | "ok" | "down";

export function App() {
  const [health, setHealth] = useState<HealthState>("checking");

  useEffect(() => {
    const client = new AttackgraphApiClient();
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
  }, []);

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
        <nav className="app-sidebar" aria-label="任务画布">
          <h2>任务</h2>
          <p className="empty-hint">任务列表将在任务控制台中加载。</p>
        </nav>

        <main className="app-main">
          <section className="placeholder-panel">
            <h2>只读任务画布</h2>
            <p>选择任务后可并排查看多个任务画布，并跟随 SSE 实时刷新。</p>
          </section>
        </main>
      </div>
    </div>
  );
}
