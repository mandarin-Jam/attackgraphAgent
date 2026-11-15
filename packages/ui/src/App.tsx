import type { TaskRecord } from "@attackgraph/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AttackgraphApiClient } from "./api/client.js";
import { DocumentsPage } from "./pages/DocumentsPage.js";
import { HomePage, type TaskOpenOptions } from "./pages/HomePage.js";
import { LandingPage } from "./pages/LandingPage.js";
import { TaskDetail } from "./pages/TaskDetail.js";

/** Viewer shell: status rail, landing page, workbench sections, task detail. */

type HealthState = "checking" | "ok" | "down";

export type Section = "home" | "tasks" | "vulns" | "docs";

const TASK_HASH_PREFIX = "#/tasks/";
const DEFAULT_TITLE = "AttackGraph 工作台";

const SECTION_HASH: Readonly<Record<Section, string>> = Object.freeze({
  home: "#/",
  tasks: "#/tasks",
  vulns: "#/vulns",
  docs: "#/docs",
});

const NAV_ITEMS: readonly { section: Section; label: string }[] = Object.freeze([
  { section: "tasks", label: "任务" },
  { section: "vulns", label: "漏洞" },
  { section: "docs", label: "文档" },
]);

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

/** Map a non-detail hash to a top-level section; unknown hashes fall back home. */
export function parseSection(hash: string): Section {
  const normalized = hash.replace(/\/+$/, "");
  if (normalized === "#/tasks") return "tasks";
  if (normalized === "#/vulns") return "vulns";
  if (normalized === "#/docs") return "docs";
  return "home";
}

function taskHash(taskId: string): string {
  return `${TASK_HASH_PREFIX}${encodeURIComponent(taskId)}`;
}

export function App() {
  const client = useMemo(() => new AttackgraphApiClient(), []);
  const [health, setHealth] = useState<HealthState>("checking");
  const [selected, setSelected] = useState<TaskRecord | null>(null);
  const [detailOptions, setDetailOptions] = useState<TaskOpenOptions>({});
  const [linkError, setLinkError] = useState<string | null>(null);
  const [section, setSection] = useState<Section>(() => parseSection(window.location.hash));
  const progressRef = useRef<HTMLSpanElement>(null);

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

  // Keep the visible section and selected task in sync with the URL hash.
  useEffect(() => {
    let active = true;
    const syncFromHash = (): void => {
      const taskId = parseTaskHash(window.location.hash);
      if (taskId === null) {
        setSelected(null);
        setDetailOptions({});
        setLinkError(null);
        setSection(parseSection(window.location.hash));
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
    window.addEventListener("popstate", syncFromHash);
    return () => {
      active = false;
      window.removeEventListener("hashchange", syncFromHash);
      window.removeEventListener("popstate", syncFromHash);
    };
  }, [client]);

  useEffect(() => {
    document.title = selected === null ? DEFAULT_TITLE : `${selected.name} · AttackGraph`;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [selected]);

  // D-style status rail: the thin orange bar tracks page scroll progress.
  useEffect(() => {
    const update = (): void => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const ratio = max > 0 ? window.scrollY / max : 0;
      if (progressRef.current !== null) {
        progressRef.current.style.width = `${Math.min(100, Math.max(0, ratio * 100))}%`;
      }
    };
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(document.body);
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  const selectTask = useCallback((task: TaskRecord, options: TaskOpenOptions = {}) => {
    setSelected(task);
    setDetailOptions(options);
    setLinkError(null);
    window.history.pushState({}, "", taskHash(task.id));
  }, []);

  const goToSection = useCallback((next: Section) => {
    setSelected(null);
    setDetailOptions({});
    setLinkError(null);
    setSection(next);
    window.history.pushState({}, "", SECTION_HASH[next]);
  }, []);

  // Alt+Left and the back affordance return to the task list.
  const backToTasks = useCallback(() => {
    goToSection("tasks");
  }, [goToSection]);

  useEffect(() => {
    if (selected === null) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft") return;
      event.preventDefault();
      backToTasks();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [backToTasks, selected]);

  const activeSection: Section = selected === null ? section : "tasks";

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>

      <div className="app-ambient" aria-hidden="true">
        <span className="ambient-blob ambient-blob-a" />
        <span className="ambient-blob ambient-blob-b" />
        <span className="ambient-blob ambient-blob-c" />
      </div>

      <header className="app-header">
        <div className="app-header-inner">
          <a className="app-mark" href="#/" aria-label="返回首页" translate="no">
            AG
          </a>
          <span className="app-divider" aria-hidden="true" />
          <nav className="app-nav" aria-label="主导航">
            {NAV_ITEMS.map((item) => (
              <a
                key={item.section}
                className={`app-nav-link${activeSection === item.section ? " is-active" : ""}`}
                href={SECTION_HASH[item.section]}
                aria-current={activeSection === item.section ? "page" : undefined}
              >
                {item.label}
              </a>
            ))}
          </nav>
          <div className="app-header-meta">
            <span className={`health health-${health}`} role="status">
              {health === "checking" ? "连接中…" : health === "ok" ? "服务在线" : "服务不可达"}
            </span>
          </div>
        </div>
        <span className="progress-rail" ref={progressRef} aria-hidden="true" />
      </header>

      <main className="app-main" id="main" tabIndex={-1}>
        {linkError !== null && (
          <div className="alert alert-error" role="alert">
            {linkError}
          </div>
        )}
        {selected !== null ? (
          <TaskDetail
            key={selected.id}
            task={selected}
            client={client}
            {...(detailOptions.view === undefined ? {} : { initialView: detailOptions.view })}
            {...(detailOptions.vulnerabilityId === undefined
              ? {}
              : { initialVulnerabilityId: detailOptions.vulnerabilityId })}
          />
        ) : section === "home" ? (
          <LandingPage client={client} onSelectTask={selectTask} />
        ) : section === "docs" ? (
          <DocumentsPage />
        ) : (
          <HomePage
            key={section}
            client={client}
            onSelectTask={selectTask}
            initialView={section === "vulns" ? "vulnerabilities" : "tasks"}
            showViewTabs={false}
          />
        )}
      </main>
    </div>
  );
}
