import type { TaskRecord } from "@attackgraph/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AttackgraphApiClient, type IndexedVulnerability } from "./api/client.js";
import {
  type ChatClient as ChatApi,
  ChatPanel,
  type ChatReference,
} from "./components/ChatPanel.js";
import { PocPanel } from "./components/PocPanel.js";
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
  DEFAULT_SIDE_COLLAPSE,
  DEFAULT_TASK_VIEW,
  type OpenTab,
  type SideCollapseState,
  syncTabTitles,
  type TaskView,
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
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  /** 当前任务显示哪个视图（推理 / 资产），由标签栏控制。 */
  const [activeView, setActiveView] = useState<TaskView>(DEFAULT_TASK_VIEW);
  // 常驻对话区：引用与折叠状态放在 App，任务切换时不丢失。
  const [references, setReferences] = useState<ChatReference[]>([]);
  const [chatCollapsed, setChatCollapsed] = useState(false);
  const [collapsed, setCollapsed] = useState<SideCollapseState>(DEFAULT_SIDE_COLLAPSE);
  /** 整个左侧栏横向折叠，腾出全部宽度给主工作区。 */
  const [sidebarHidden, setSidebarHidden] = useState(false);
  /** 配置是整页视图，开启时顶掉主工作区的任务/首页内容。 */
  const [configOpen, setConfigOpen] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  /** 选中的漏洞：主区改为展示它的 PoC 文档。 */
  const [pocItem, setPocItem] = useState<IndexedVulnerability | null>(null);
  /** 配置里已选的默认模型，用于新建任务时预填。 */
  const [defaultModel, setDefaultModel] = useState<string>("");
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

  /**
   * 任务状态实时同步：订阅列表里每个任务的事件流。
   *
   * 之前只有 TaskDetail 订阅了「当前打开的任务」，导致侧栏右键菜单与
   * 底部状态栏在任务自行完成/暂停时停留在旧状态。
   */
  const watchIds = useMemo(
    () =>
      tasks
        .map((task) => task.id)
        .sort()
        .join(","),
    [tasks],
  );
  useEffect(() => {
    if (watchIds === "") return;
    const offs = watchIds.split(",").map((taskId) =>
      client.watchTask(taskId, (envelope) => {
        if (envelope.event !== "task.status") return;
        const payload = envelope.payload as { status?: unknown };
        if (typeof payload.status !== "string") return;
        setTasks((current) =>
          current.map((item) =>
            item.id === taskId && item.status !== payload.status
              ? { ...item, status: payload.status as TaskRecord["status"] }
              : item,
          ),
        );
      }),
    );
    return () => {
      for (const off of offs) off();
    };
  }, [client, watchIds]);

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
          // 单标签模式：深链也直接替换为这一个标签。
          setTabs([tabOf(task)]);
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
    // 单标签模式：打开任务时替换当前标签，不再累加新的标签页。
    const nextTab = tabOf(task);
    setTabs([nextTab]);
    setTasks((current) =>
      current.some((item) => item.id === task.id)
        ? current.map((item) => (item.id === task.id ? task : item))
        : [...current, task],
    );
    setActiveId(task.id);
    setCreating(false);
    // 打开任务时退出 PoC 视图，避免两套主区内容互相覆盖。
    setPocItem(null);
    setLinkError(null);
    window.history.pushState({}, "", taskHash(task.id));
  }, []);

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
  }, [client.listModels]);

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
              onRefreshTask={(taskId) => client.getTask(taskId)}
            />
          </SideSectionPane>

          <SideSectionPane
            section="vulns"
            collapsed={collapsed.vulns}
            state={collapsed}
            onToggle={(section) => setCollapsed((current) => toggleSection(current, section))}
          >
            <VulnPane client={client} onSelect={(item) => setPocItem(item)} />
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
              activeView={activeView}
              onSelectView={(_taskId, view) => setActiveView(view)}
              chatVisible={selected !== null}
              chatCollapsed={chatCollapsed}
              onToggleChat={() => setChatCollapsed((value) => !value)}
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
          ) : pocItem !== null ? (
            // 漏洞栏选中后，主区直接展示该条漏洞的 PoC 文档。
            <div className="poc-host">
              <PocPanel item={pocItem} onClose={() => setPocItem(null)} />
            </div>
          ) : selected !== null ? (
            <TaskDetail
              task={selected}
              client={client}
              view={activeView}
              onAddReference={(ref) =>
                setReferences((current) =>
                  current.some((item) => item.chain === ref.chain && item.nodeId === ref.nodeId)
                    ? current
                    : [...current, ref],
                )
              }
            />
          ) : (
            // 还没打开任务时，主区显示首页；新建任务走弹窗，不再占用主区。
            <div className="ide-main-home">
              <LandingPage client={client} onSelectTask={(task) => activateTask(task)} />
            </div>
          )}
        </main>

        {/* 对话区与左栏同为 ide-body 的列，顶部自然与活动栏齐平；收起时整列移除。 */}
        {selected !== null && !chatCollapsed && (
          <ChatPanel
            taskId={selected.id}
            api={client as unknown as ChatApi}
            references={references}
            onRemoveReference={(ref) =>
              setReferences((current) =>
                current.filter((item) => !(item.chain === ref.chain && item.nodeId === ref.nodeId)),
              )
            }
          />
        )}
      </div>

      <StatusBar
        taskName={selected?.name ?? null}
        taskStatus={selected?.status ?? null}
        streamState={null}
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
