import type { TaskRecord } from "@attackgraph/shared";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError, AttackgraphApiClient, type IndexedVulnerability } from "./api/client.js";
import {
  type ChatClient as ChatApi,
  ChatPanel,
  type ChatReference,
} from "./components/ChatPanel.js";
import { OutputPanel } from "./components/OutputPanel.js";
import { ConfigPage } from "./ide/ConfigPage.js";
import { CreateTaskDialog } from "./ide/CreateTaskDialog.js";
import { desktopBridge } from "./ide/desktop-bridge.js";
import { SideSectionPane } from "./ide/SideSectionPane.js";
import { StatusBar } from "./ide/StatusBar.js";
import { TabBar } from "./ide/TabBar.js";
import type { TaskAction } from "./ide/TaskContextMenu.js";
import { taskStatusText } from "./ide/TaskContextMenu.js";
import { TaskListPane } from "./ide/TaskListPane.js";
import { useTheme } from "./ide/theme.js";
import { usePaneResize } from "./ide/usePaneResize.js";
import { VulnPane } from "./ide/VulnPane.js";
import {
  DEFAULT_SIDE_COLLAPSE,
  type OpenTab,
  type SideCollapseState,
  syncTabTitles,
  tabOf,
  toggleSection,
  visibleTasksForView,
} from "./ide/workspace-state.js";
import { isBenignRuntimeError } from "./logs/benign-errors.js";
import { configureLogSink, errorText, logError, logInfo } from "./logs/log-store.js";
import { LandingPage } from "./pages/LandingPage.js";
import { TaskDetail } from "./pages/TaskDetail.js";

/**
 * IDE 外壳：左侧活动栏 + 侧边栏，顶部标签页，主区为任务工作台。
 *
 * 主工作区就是 canvas + 常驻对话区（由 TaskDetail 提供），
 * 漏洞与报告作为侧边栏视图切换。
 */

const TASK_HASH_PREFIX = "#/tasks/";
const DEFAULT_TITLE = "AttackGraph 工作台";

/** Markdown 渲染器体积较大，仅在打开漏洞详情时按需加载。 */
const PocPanel = lazy(() =>
  import("./components/PocPanel.js").then((module) => ({ default: module.PocPanel })),
);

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
  const theme = useTheme();
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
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
  /** 底部输出栏；Ctrl+J 切换。 */
  const [outputCollapsed, setOutputCollapsed] = useState(false);
  /** 选中的漏洞：主区改为展示它的 PoC 文档。 */
  const [pocItem, setPocItem] = useState<IndexedVulnerability | null>(null);
  /** 漏洞列表刷新令牌：任务删除/取消后递增，驱动 VulnPane 重新拉取。 */
  const [vulnsRefreshKey, setVulnsRefreshKey] = useState(0);
  /** 归档视图：只显示已归档任务及其漏洞，只读 + 可删除。 */
  const [archivedView, setArchivedView] = useState(false);
  /** 当前任务的 agent（chain）列表，供对话区 `@` 定向发送使用。 */
  const [agentNames, setAgentNames] = useState<string[]>([]);
  const activeRef = useRef(true);
  /** 已见到的任务状态，用于只在真正变化时记一条输出。 */
  const lastStatusRef = useRef(new Map<string, string>());
  /** 左右两栏可拖动放缩，宽度写进根元素的 CSS 变量。 */
  const sideResize = usePaneResize({
    initial: 280,
    limits: { min: 180, max: 560 },
    cssVar: "--side-width",
  });
  const chatResize = usePaneResize({
    initial: 340,
    limits: { min: 240, max: 720 },
    invert: true,
    cssVar: "--chat-width",
  });

  useEffect(() => {
    configureLogSink(client);
    return () => configureLogSink(undefined);
  }, [client]);

  useEffect(() => {
    logInfo("ui", "AttackGraph 工作台已启动");
    const onError = (event: ErrorEvent): void => {
      if (isBenignRuntimeError(event.message)) return;
      logError("runtime", event.message);
    };
    const onRejection = (event: PromiseRejectionEvent): void => {
      const message = errorText(event.reason);
      if (isBenignRuntimeError(message)) return;
      logError("runtime", message);
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  // Ctrl+J（macOS 上 Cmd+J）折叠/展开底部输出栏，与 VS Code 一致。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      if (event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "j") return;
      event.preventDefault();
      setOutputCollapsed((value) => !value);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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
        logError("tasks", errorText(reason));
        if (activeRef.current) setLinkError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setTasksLoading(false);
      });
    return () => {
      activeRef.current = false;
    };
  }, [loadTasks]);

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
        const payload = envelope.payload as {
          status?: unknown;
          outcome?: unknown;
          errorSummary?: unknown;
          endedAt?: unknown;
        };
        if (typeof payload.status !== "string") return;

        const previous = lastStatusRef.current.get(taskId);
        if (previous === undefined) {
          lastStatusRef.current.set(taskId, payload.status);
        } else if (previous !== payload.status) {
          lastStatusRef.current.set(taskId, payload.status);
          if (payload.outcome === "error") {
            const detail =
              typeof payload.errorSummary === "string" ? payload.errorSummary : "未知错误";
            logError("task", `任务 ${taskId} 失败：${detail}`);
          } else {
            logInfo("task", `任务 ${taskId} 状态：${taskStatusText(payload.status)}`);
          }
        }

        setTasks((current) =>
          current.map((item) => {
            if (item.id !== taskId) return item;
            const next: TaskRecord = {
              ...item,
              status: payload.status as TaskRecord["status"],
              outcome:
                typeof payload.outcome === "string"
                  ? (payload.outcome as TaskRecord["outcome"])
                  : undefined,
              errorSummary:
                typeof payload.errorSummary === "string" ? payload.errorSummary : undefined,
              endedAt: typeof payload.endedAt === "string" ? payload.endedAt : undefined,
            };
            const changed =
              item.status !== next.status ||
              item.outcome !== next.outcome ||
              item.errorSummary !== next.errorSummary ||
              item.endedAt !== next.endedAt;
            return changed ? next : item;
          }),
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
          logError("task", errorText(reason));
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

  /** 归档视图只显示已归档任务；普通视图隐藏已归档任务。 */
  const visibleTasks = useMemo(
    () => visibleTasksForView(tasks, archivedView),
    [tasks, archivedView],
  );

  const selected = useMemo(
    () => visibleTasks.find((task) => task.id === activeId) ?? null,
    [visibleTasks, activeId],
  );

  /** 对话区只在有可操作任务时存在；首页/归档视图/收起时整列不渲染。 */
  const chatOpen = selected !== null && selected.status !== "archived" && !chatCollapsed;

  useEffect(() => {
    document.title = selected === null ? DEFAULT_TITLE : `${selected.name} · AttackGraph`;
    return () => {
      document.title = DEFAULT_TITLE;
    };
  }, [selected]);

  // 对话区 `@agent` 需要当前任务的活跃 agent（chain）列表；随任务切换重新拉取。
  useEffect(() => {
    const taskId = selected?.id;
    if (taskId === undefined) {
      setAgentNames([]);
      return;
    }
    let active = true;
    void client
      .chains(taskId)
      .then((summaries) => {
        if (active) setAgentNames(summaries.map((summary) => summary.chain));
      })
      .catch(() => {
        if (active) setAgentNames([]);
      });
    return () => {
      active = false;
    };
  }, [client, selected?.id]);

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
    });
    const offConfig = bridge.onOpenConfig(() => {
      setConfigOpen(true);
    });
    const offArchived = bridge.onArchivedTasks?.(() => {
      // 切换归档视图：进入时清掉当前选中任务与 PoC，避免展示被隐藏的任务。
      setArchivedView((value) => !value);
      setActiveId(null);
      setPocItem(null);
      setCreating(false);
      setLinkError(null);
    });
    return () => {
      offNew();
      offConfig();
      offArchived?.();
    };
  }, []);

  /** 任务列表右键菜单触发的生命周期操作。 */
  const runTaskAction = useCallback(
    (task: TaskRecord, action: TaskAction) => {
      // 从列表与标签里同时移除已消失的任务，避免继续请求。
      const dropTask = (log: string): void => {
        setTasks((current) => current.filter((item) => item.id !== task.id));
        setTabs((current) => current.filter((tab) => tab.taskId !== task.id));
        setActiveId((current) => (current === task.id ? null : current));
        // 该任务绑定的漏洞已随任务删除；清掉指向它的报告，并刷新漏洞列表。
        setPocItem((current) => (current?.taskId === task.id ? null : current));
        setVulnsRefreshKey((key) => key + 1);
        setLinkError(null);
        logInfo("task", log);
      };

      // 归档任务只读：除删除外不允许其它生命周期操作。
      if (task.status === "archived" && action !== "delete") return;

      if (action === "delete") {
        void client
          .deleteTask(task.id)
          .then(() => dropTask(`已删除任务 ${task.name}（${task.id}）`))
          .catch((reason: unknown) => {
            logError("task", errorText(reason));
            setLinkError(messageOf(reason));
          });
        return;
      }

      // 取消即终态：服务端删除任务，界面同步移除。
      if (action === "cancel") {
        void client
          .cancelTask(task.id)
          .then(() => dropTask(`已取消任务 ${task.name}（${task.id}）`))
          .catch((reason: unknown) => {
            logError("task", errorText(reason));
            setLinkError(messageOf(reason));
          });
        return;
      }

      const method =
        action === "pause"
          ? client.pauseTask
          : action === "resume"
            ? client.resumeTask
            : client.archiveTask;
      if (method === undefined) return;
      void method
        .call(client, task.id)
        .then((next) => {
          // 就地替换，避免整表刷新导致列表闪动。
          setTasks((current) => current.map((item) => (item.id === next.id ? next : item)));
          setLinkError(null);
        })
        .catch((reason: unknown) => {
          logError("task", errorText(reason));
          setLinkError(messageOf(reason));
        });
    },
    [client],
  );

  return (
    <div className={`ide-shell${sidebarHidden ? " is-sidebar-hidden" : ""}`}>
      <a className="skip-link" href="#main">
        跳到主要内容
      </a>

      <div className={`ide-body${chatOpen ? "" : " is-chat-hidden"}`}>
        <aside className="ide-sidebar" aria-label="任务与漏洞">
          <SideSectionPane
            section="tasks"
            collapsed={collapsed.tasks}
            state={collapsed}
            onToggle={(section) => setCollapsed((current) => toggleSection(current, section))}
            badge={visibleTasks.length}
          >
            <TaskListPane
              tasks={visibleTasks}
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
            {archivedView && selected === null ? (
              <p className="ide-pane-hint">选择一个归档任务，查看它绑定的漏洞。</p>
            ) : (
              <VulnPane
                client={client}
                taskId={selected?.id ?? null}
                refreshKey={vulnsRefreshKey}
                onSelect={(item) => {
                  void client
                    .getVulnerability(item.uid)
                    .then((detail) => setPocItem(detail))
                    .catch((reason: unknown) => {
                      logError("vulnerability", errorText(reason));
                      setLinkError(messageOf(reason));
                      // 漏洞已随任务删除（列表项陈旧）：刷新列表让它消失。
                      if (reason instanceof ApiClientError && reason.code === "NOT_FOUND") {
                        setVulnsRefreshKey((key) => key + 1);
                      }
                    });
                }}
              />
            )}
          </SideSectionPane>
        </aside>

        {!sidebarHidden && (
          <hr
            className={`ide-splitter ide-splitter-left${sideResize.dragging ? " is-dragging" : ""}`}
            aria-orientation="vertical"
            aria-label="调整侧边栏宽度"
            onPointerDown={sideResize.onPointerDown}
          />
        )}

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
              chatVisible={selected !== null && selected.status !== "archived"}
              chatCollapsed={chatCollapsed}
              onToggleChat={() => setChatCollapsed((value) => !value)}
              onBackFromArchived={
                archivedView
                  ? () => {
                      setArchivedView(false);
                      setActiveId(null);
                      setPocItem(null);
                      setLinkError(null);
                    }
                  : undefined
              }
            />
          </div>
          {linkError !== null && (
            <div className="alert alert-error" role="alert">
              {linkError}
            </div>
          )}
          {configOpen ? (
            // 配置取代整个主工作区，返回时回到原来的任务/首页。
            <ConfigPage api={client} onClose={() => setConfigOpen(false)} />
          ) : pocItem !== null ? (
            // 漏洞栏选中后，主区直接展示该条漏洞的 PoC 文档。
            <div className="poc-host">
              <Suspense
                fallback={
                  <p className="empty-hint canvas-message" role="status">
                    正在加载漏洞详情…
                  </p>
                }
              >
                <PocPanel item={pocItem} onClose={() => setPocItem(null)} />
              </Suspense>
            </div>
          ) : selected !== null ? (
            <TaskDetail
              task={selected}
              client={client}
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
              <LandingPage />
            </div>
          )}
        </main>

        {/* 对话区与左栏同为 ide-body 的列，顶部自然与活动栏齐平；收起时整列移除。 */}
        {chatOpen && selected !== null && (
          <>
            <hr
              className={`ide-splitter ide-splitter-right${chatResize.dragging ? " is-dragging" : ""}`}
              aria-orientation="vertical"
              aria-label="调整对话区宽度"
              onPointerDown={chatResize.onPointerDown}
            />
            <ChatPanel
              taskId={selected.id}
              api={client as unknown as ChatApi}
              references={references}
              agents={agentNames}
              onRemoveReference={(ref) =>
                setReferences((current) =>
                  current.filter(
                    (item) => !(item.chain === ref.chain && item.nodeId === ref.nodeId),
                  ),
                )
              }
            />
          </>
        )}
      </div>

      <OutputPanel
        collapsed={outputCollapsed}
        onToggle={() => setOutputCollapsed((value) => !value)}
        taskId={selected?.id ?? null}
        sandbox={client}
      />

      <StatusBar
        taskName={selected?.name ?? null}
        taskStatus={selected?.status ?? null}
        streamState={null}
        tabCount={tabs.length}
        theme={theme.mode}
        onToggleTheme={theme.toggle}
      />

      {creating && (
        <CreateTaskDialog
          api={client}
          onClose={() => setCreating(false)}
          onCreated={(task) => {
            setCreating(false);
            logInfo("task", `已创建任务 ${task.name}（${task.id}）`);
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
