import type { TaskRecord } from "@attackgraph/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AttackgraphApiClient } from "./api/client.js";
import { ConfigPage } from "./ide/ConfigPage.js";
import { CreateTaskDialog } from "./ide/CreateTaskDialog.js";
import { desktopBridge } from "./ide/desktop-bridge.js";
import { SideSectionPane } from "./ide/SideSectionPane.js";
import { StatusBar } from "./ide/StatusBar.js";
import { TabBar } from "./ide/TabBar.js";
import type { TaskAction } from "./ide/TaskContextMenu.js";
import { TaskListPane } from "./ide/TaskListPane.js";
import { VulnPane } from "./ide/VulnPane.js";
import {
  closeTab,
  DEFAULT_SIDE_COLLAPSE,
  type OpenTab,
  openTab,
  type SideCollapseState,
  syncTabTitles,
  tabOf,
  toggleSection,
} from "./ide/workspace-state.js";
import { LandingPage } from "./pages/LandingPage.js";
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
  const [collapsed, setCollapsed] = useState<SideCollapseState>(DEFAULT_SIDE_COLLAPSE);
  /** 整个左侧栏横向折叠，腾出全部宽度给主工作区。 */
  const [sidebarHidden, setSidebarHidden] = useState(false);
  /** 配置是整页视图，开启时顶掉主工作区的任务/首页内容。 */
  const [configOpen, setConfigOpen] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  /** 配置里已选的默认模型，用于新建任务时预填。 */
  const [defaultModel, setDefaultModel] = useState<string>("");
  /**
   * 从漏洞列表点进某个任务时，需要直接落到报告视图并定位那条漏洞。
   * 切到其它任务时必须清空，否则会误开上一个任务的报告。
   */
  const [reportFor, setReportFor] = useState<{
    taskId: string;
    vulnerabilityId: string;
  } | null>(null);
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

  const activateTask = useCallback((task: TaskRecord, report?: { vulnerabilityId: string }) => {
    setTabs((current) => openTab(current, tabOf(task), task.id).tabs);
    setTasks((current) =>
      current.some((item) => item.id === task.id)
        ? current.map((item) => (item.id === task.id ? task : item))
        : [...current, task],
    );
    setActiveId(task.id);
    setCreating(false);
    setLinkError(null);
    // 只有明确要求看报告时才保留，普通切换一律回到画布。
    setReportFor(
      report === undefined ? null : { taskId: task.id, vulnerabilityId: report.vulnerabilityId },
    );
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

  // 桌面菜单「文件 → 新建任务」「配置 → 打开配置…」通过 preload 桥接过来；
  // 浏览器里没有该桥接，这段自然不生效。
  useEffect(() => {
    const bridge = desktopBridge();
    if (bridge === undefined) return;
    const offNew = bridge.onNewTask(() => {
      setCreating(true);
      // 打开弹窗前把默认模型拉回来预填，失败不影响手动输入。
      void client
        .listModels()
        .then((catalog) => {
          const first = catalog.models[0]?.value;
          if (first !== undefined) setDefaultModel((current) => current || first);
        })
        .catch(() => undefined);
    });
    const offConfig = bridge.onOpenConfig(() => {
      setConfigOpen(true);
    });
    return () => {
      offNew();
      offConfig();
    };
  }, []);

  /** 任务列表右键菜单触发的生命周期操作。 */
  const runTaskAction = useCallback(
    (task: TaskRecord, action: TaskAction) => {
      const method =
        action === "pause"
          ? client.pauseTask
          : action === "resume"
            ? client.resumeTask
            : client.cancelTask;
      if (method === undefined) return;
      void method
        .call(client, task.id)
        .then((next) => {
          // 就地替换，避免整表刷新导致列表闪动。
          setTasks((current) => current.map((item) => (item.id === next.id ? next : item)));
          setLinkError(null);
        })
        .catch((reason: unknown) => setLinkError(messageOf(reason)));
    },
    [client],
  );

  return (
    <div className={`ide-shell${sidebarHidden ? " is-sidebar-hidden" : ""}`}>
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>

      <div className="ide-body">
        <aside className="ide-sidebar" aria-label="任务与漏洞">
          <SideSectionPane
            section="tasks"
            collapsed={collapsed.tasks}
            state={collapsed}
            onToggle={(section) => setCollapsed((current) => toggleSection(current, section))}
            badge={tasks.length}
          >
            <TaskListPane
              tasks={tasks}
              activeTaskId={activeId}
              loading={tasksLoading}
              onOpen={activateTask}
              onAction={runTaskAction}
            />
          </SideSectionPane>

          <SideSectionPane
            section="vulns"
            collapsed={collapsed.vulns}
            state={collapsed}
            onToggle={(section) => setCollapsed((current) => toggleSection(current, section))}
          >
            <VulnPane
              client={client}
              onSelect={(item) => {
                const task = tasks.find((candidate) => candidate.id === item.taskId);
                if (task === undefined) return;
                activateTask(task, { vulnerabilityId: item.vulnerability.id });
              }}
            />
          </SideSectionPane>
        </aside>

        <main className="ide-main" id="main" tabIndex={-1}>
          <div className="ide-tabstrip">
            <button
              type="button"
              className="ide-sidebar-toggle"
              aria-label={sidebarHidden ? "展开侧边栏" : "收起侧边栏"}
              aria-expanded={!sidebarHidden}
              title={sidebarHidden ? "展开侧边栏" : "收起侧边栏"}
              onClick={() => setSidebarHidden((value) => !value)}
            >
              {sidebarHidden ? "»" : "«"}
            </button>
            <TabBar
              tabs={tabs}
              activeId={activeId}
              onActivate={(taskId) => {
                setActiveId(taskId);
                window.history.pushState({}, "", taskHash(taskId));
              }}
              onClose={handleCloseTab}
            />
          </div>
          {linkError !== null && (
            <div className="alert alert-error" role="alert">
              {linkError}
            </div>
          )}
          {configOpen ? (
            // 配置取代整个主工作区，返回时回到原来的任务/首页。
            <ConfigPage
              api={client}
              serverUrl={window.location.origin}
              onClose={() => setConfigOpen(false)}
            />
          ) : selected !== null ? (
            <TaskDetail
              key={`${selected.id}:${reportFor?.vulnerabilityId ?? ""}`}
              task={selected}
              client={client}
              {...(reportFor !== null && reportFor.taskId === selected.id
                ? {
                    initialView: "reports" as const,
                    initialVulnerabilityId: reportFor.vulnerabilityId,
                  }
                : {})}
            />
          ) : (
            // 还没打开任务时，主区显示首页；新建任务走弹窗，不再占用主区。
            <div className="ide-main-home">
              <LandingPage client={client} onSelectTask={(task) => activateTask(task)} />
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

      {creating && (
        <CreateTaskDialog
          api={client}
          defaultModel={defaultModel}
          onClose={() => setCreating(false)}
          onCreated={(task) => {
            setCreating(false);
            // 创建即启动：直接打开新任务的详情页。
            activateTask(task);
            void loadTasks().catch(() => undefined);
          }}
        />
      )}
    </div>
  );
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
