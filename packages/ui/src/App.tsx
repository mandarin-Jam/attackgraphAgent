import type { TaskRecord } from "@attackgraph/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AttackgraphApiClient } from "./api/client.js";
import { ActivityBar, SideBar } from "./ide/ActivityBar.js";
import { AssetPane } from "./ide/AssetPane.js";
import { StatusBar } from "./ide/StatusBar.js";
import { TabBar } from "./ide/TabBar.js";
import { TaskListPane } from "./ide/TaskListPane.js";
import {
  ACTIVITY_LABELS,
  type ActivityView,
  closeTab,
  type OpenTab,
  openTab,
  syncTabTitles,
  tabOf,
} from "./ide/workspace-state.js";
import { DocumentsPage } from "./pages/DocumentsPage.js";
import { HomePage } from "./pages/HomePage.js";
import { TaskDetail } from "./pages/TaskDetail.js";

/**
 * IDE 外壳：左侧活动栏 + 侧边栏，顶部标签页，主区为任务工作台。
 *
 * 主工作区就是 canvas + 常驻对话区（由 TaskDetail 提供），
 * 资产 / 漏洞 / 总结书作为侧边栏视图切换。
 */

type HealthState = "checking" | "ok" | "down";

const TASK_HASH_PREFIX = "#/tasks/";
const DEFAULT_TITLE = "AttackGraph 工作台";

/** 读 `#/tasks/<id>` 里的任务 id，容忍编码与非法的输入。 */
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

export function App() {
  const client = useMemo(() => new AttackgraphApiClient(), []);
  const [health, setHealth] = useState<HealthState>("checking");
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<ActivityView>("tasks");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [showDocs, setShowDocs] = useState(false);
  const [assets, setAssets] = useState<unknown>(null);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [assetsError, setAssetsError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const activeRef = useRef(true);

  const loadTasks = useCallback(async (): Promise<TaskRecord[]> => {
    const list = await client.listTasks();
    if (activeRef.current) {
      setTasks(list);
      setTabs((current) => syncTabTitles(current, list));
    }
    return list;
  }, [client]);

  useEffect(() => {
    activeRef.current = true;
    void client
      .health()
      .then(() => {
        if (activeRef.current) setHealth("ok");
      })
      .catch(() => {
        if (activeRef.current) setHealth("down");
      });
    void loadTasks()
      .catch((reason: unknown) => {
        if (activeRef.current) setLinkError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setTasksLoading(false);
      });
    return () => {
      activeRef.current = false;
    };
  }, [client, loadTasks]);

  // URL 只记录当前激活的任务，刷新后据此恢复标签。
  useEffect(() => {
    let active = true;
    const syncFromHash = (): void => {
      const taskId = parseTaskHash(window.location.hash);
      if (taskId === null) return;
      void client
        .getTask(taskId)
        .then((task) => {
          if (!active) return;
          // 深链或新建的任务可能不在列表里，先并入再激活，
          // 否则 selected 会一直为 null、主区停在占位页。
          setTasks((current) =>
            current.some((item) => item.id === task.id)
              ? current.map((item) => (item.id === task.id ? task : item))
              : [...current, task],
          );
          setTabs((current) => openTab(current, tabOf(task), taskId).tabs);
          setActiveId(taskId);
          setLinkError(null);
        })
        .catch((reason: unknown) => {
          if (active) setLinkError(messageOf(reason));
        });
    };

    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => {
      active = false;
      window.removeEventListener("hashchange", syncFromHash);
    };
  }, [client]);

  const selected = useMemo(
    () => tasks.find((task) => task.id === activeId) ?? null,
    [tasks, activeId],
  );

  useEffect(() => {
    document.title = selected === null ? DEFAULT_TITLE : `${selected.name} · AttackGraph`;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [selected]);

  const activateTask = useCallback((task: TaskRecord) => {
    setTabs((current) => openTab(current, tabOf(task), task.id).tabs);
    setTasks((current) =>
      current.some((item) => item.id === task.id)
        ? current.map((item) => (item.id === task.id ? task : item))
        : [...current, task],
    );
    setActiveId(task.id);
    setShowDocs(false);
    setCreating(false);
    setLinkError(null);
    window.history.pushState({}, "", taskHash(task.id));
  }, []);

  const handleCloseTab = useCallback(
    (taskId: string) => {
      const result = closeTab(tabs, taskId, activeId);
      setTabs(result.tabs);
      setActiveId(result.activeId);
      window.history.pushState({}, "", result.activeId === null ? "#/" : taskHash(result.activeId));
    },
    [activeId, tabs],
  );

  // 资产面板按激活任务拉取，切任务即刷新。
  useEffect(() => {
    if (selected === null || activeView !== "assets") {
      setAssets(null);
      setAssetsError(null);
      return;
    }
    let active = true;
    setAssetsLoading(true);
    void client
      .assets(selected.id)
      .then((payload) => {
        if (active) {
          setAssets(payload);
          setAssetsError(null);
        }
      })
      .catch((reason: unknown) => {
        if (active) setAssetsError(messageOf(reason));
      })
      .finally(() => {
        if (active) setAssetsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeView, client, selected]);

  return (
    <div className="ide-shell">
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>

      <header className="ide-titlebar">
        <span className="ide-brand" translate="no">
          AttackGraph
        </span>
        <TabBar
          tabs={tabs}
          activeId={activeId}
          onActivate={(taskId) => {
            setActiveId(taskId);
            setShowDocs(false);
            window.history.pushState({}, "", taskHash(taskId));
          }}
          onClose={handleCloseTab}
        />
        <button
          type="button"
          className={`ide-docs-button${showDocs ? " is-active" : ""}`}
          onClick={() => setShowDocs((value) => !value)}
          title="文档"
        >
          ?
        </button>
      </header>

      <div className="ide-body">
        <ActivityBar
          active={activeView}
          onSelect={(view) => {
            setActiveView(view);
            setShowDocs(false);
          }}
          health={health}
        />

        {activeView === "tasks" ? (
          <SideBar
            title={ACTIVITY_LABELS.tasks}
            footer={
              <div className="ide-sidebar-actions">
                <button
                  type="button"
                  className="button button-small"
                  onClick={() => setCreating(true)}
                >
                  ＋ 新建
                </button>
                <button
                  type="button"
                  className="button button-small"
                  onClick={() => void loadTasks()}
                >
                  刷新
                </button>
              </div>
            }
          >
            <TaskListPane
              tasks={tasks}
              activeTaskId={activeId}
              loading={tasksLoading}
              onOpen={activateTask}
            />
          </SideBar>
        ) : activeView === "assets" ? (
          <SideBar title={ACTIVITY_LABELS.assets}>
            <AssetPane assets={assets} loading={assetsLoading} error={assetsError} />
          </SideBar>
        ) : (
          <SideBar title={ACTIVITY_LABELS[activeView]}>
            <div className="ide-pane ide-pane-embed">
              <HomePage
                client={client}
                onSelectTask={activateTask}
                initialView={activeView === "vulns" ? "vulnerabilities" : "tasks"}
                showViewTabs={false}
              />
            </div>
          </SideBar>
        )}

        <main className="ide-main" id="main" tabIndex={-1}>
          {linkError !== null && (
            <div className="alert alert-error" role="alert">
              {linkError}
            </div>
          )}
          {showDocs ? (
            <DocumentsPage />
          ) : selected !== null ? (
            <TaskDetail key={selected.id} task={selected} client={client} />
          ) : creating ? (
            <div className="ide-create">
              <HomePage
                client={client}
                onSelectTask={activateTask}
                initialView="tasks"
                showViewTabs={false}
              />
            </div>
          ) : (
            <div className="placeholder-panel">
              <h2>没有打开的任务</h2>
              <p>从左侧任务列表选择一个任务，即可进入画布与对话区。</p>
            </div>
          )}
        </main>
      </div>

      <StatusBar
        taskName={selected?.name ?? null}
        taskStatus={selected?.status ?? null}
        streamState={null}
        health={health}
        tabCount={tabs.length}
      />
    </div>
  );
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
