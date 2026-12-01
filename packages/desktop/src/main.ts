import { homedir } from "node:os";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
  shell,
} from "electron";
import { FileConfigStore } from "./config-store.js";
import { ServerManager } from "./server-manager.js";
import {
  createTaskWindowRegistry,
  DEFAULT_WINDOW_BOUNDS,
  decideTaskWindow,
  MAIN_WINDOW_KEY,
  WindowStateStore,
} from "./windows.js";
import { ensureWorkspace, type WorkspaceLayout, workspaceLayout } from "./workspace.js";

/**
 * Electron 主进程。
 *
 * - 首次启动让用户选一个工作目录，之后固定；`workspace.json` 是识别标志。
 * - 一个任务一个窗口；重复打开同一任务只聚焦已有窗口。
 * - 关闭任务窗口不会取消任务，后端继续运行。
 * - 所有窗口共用同一个本地 HTTP 服务。
 */

interface AppState {
  workspace: WorkspaceLayout | null;
  uiDir: string;
  mainWindow: BrowserWindow | null;
  windowState: WindowStateStore | null;
}

const state: AppState = {
  workspace: null,
  uiDir: "",
  mainWindow: null,
  windowState: null,
};

const service = new ServerManager();
const taskWindows = createTaskWindowRegistry();

function uiUrl(path = "/"): string {
  const base = service.url;
  if (base === null) throw new Error("服务尚未启动");
  return `${base}${path}`;
}

async function chooseWorkspace(): Promise<string | null> {
  const result = await dialog.showOpenDialog({
    title: "选择工作区目录",
    properties: ["openDirectory", "createDirectory"],
    buttonLabel: "使用此目录",
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

async function bootWorkspace(root: string): Promise<void> {
  const { layout } = await ensureWorkspace(root);
  state.workspace = layout;
  state.windowState = new WindowStateStore(layout.metaDir);
}

async function createMainWindow(): Promise<BrowserWindow> {
  const bounds =
    state.windowState === null ? undefined : await state.windowState.boundsFor(MAIN_WINDOW_KEY);
  const window = new BrowserWindow({
    ...(bounds ?? { width: 1440, height: 900 }),
    title: "AttackGraph",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(__dirname, "preload.cjs"),
    },
  });

  window.on("resize", rememberBounds(window, MAIN_WINDOW_KEY));
  window.on("move", rememberBounds(window, MAIN_WINDOW_KEY));
  window.on("closed", () => {
    state.mainWindow = null;
  });

  state.mainWindow = window;
  await window.loadURL(uiUrl("/"));
  return window;
}

function rememberBounds(window: BrowserWindow, key: string): () => void {
  let timer: NodeJS.Timeout | null = null;
  return () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      if (window.isDestroyed() || state.windowState === null) return;
      const size = window.getSize();
      const position = window.getPosition();
      const width = size[0] ?? DEFAULT_WINDOW_BOUNDS.width;
      const height = size[1] ?? DEFAULT_WINDOW_BOUNDS.height;
      const x = position[0];
      const y = position[1];
      void state.windowState.remember(key, {
        width,
        height,
        ...(x === undefined || y === undefined ? {} : { x, y }),
      });
    }, 400);
  };
}

/** Open (or focus) the window that shows one task. */
export async function openTaskWindow(taskId: string): Promise<void> {
  const decision = decideTaskWindow(taskWindows, taskId);
  if (decision.action === "focus") {
    taskWindows.get(taskId)?.focus();
    return;
  }

  const bounds = state.windowState === null ? undefined : await state.windowState.boundsFor(taskId);
  const window = new BrowserWindow({
    ...(bounds ?? { width: 1440, height: 900 }),
    title: `AttackGraph — ${taskId}`,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(__dirname, "preload.cjs"),
    },
  });

  taskWindows.register(taskId, window);
  window.on("resize", rememberBounds(window, taskId));
  window.on("move", rememberBounds(window, taskId));
  // Closing a task window only drops the view; the task keeps running.
  window.on("closed", () => taskWindows.unregister(taskId));

  await window.loadURL(uiUrl(`/#/tasks/${encodeURIComponent(taskId)}`));
}

/** 把菜单动作发给当前聚焦的窗口；没有窗口时退回主窗口。 */
function sendToFocused(channel: string): void {
  const target = BrowserWindow.getFocusedWindow() ?? state.mainWindow;
  target?.webContents.send(channel);
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: "文件",
      submenu: [
        {
          label: "新建任务",
          accelerator: "CmdOrCtrl+N",
          click: () => sendToFocused("attackgraph:new-task"),
        },
        { type: "separator" },
        {
          label: "打开工作区…",
          accelerator: "CmdOrCtrl+O",
          click: () => {
            void (async () => {
              const root = await chooseWorkspace();
              if (root === null) return;
              await bootWorkspace(root);
              await service.stop();
              await startBackend();
              await state.mainWindow?.loadURL(uiUrl("/"));
            })();
          },
        },
        {
          label: "打开工作区目录",
          click: () => {
            if (state.workspace !== null) void shell.openPath(state.workspace.root);
          },
        },
        { type: "separator" },
        { role: "quit", label: "退出" },
      ],
    },
    {
      label: "配置",
      submenu: [
        {
          label: "打开配置…",
          accelerator: "CmdOrCtrl+,",
          click: () => sendToFocused("attackgraph:open-config"),
        },
        { type: "separator" },
        {
          label: "打开配置文件",
          click: () => {
            // 逐用户配置；不存在时 openPath 会返回错误字符串，忽略即可。
            void shell.openPath(join(homedir(), ".config", "attackgraph", "config.yaml"));
          },
        },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload", label: "重新加载" },
        { role: "toggleDevTools", label: "开发者工具" },
        { type: "separator" },
        { role: "resetZoom", label: "重置缩放" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { type: "separator" },
        { role: "togglefullscreen", label: "全屏" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Start the backend for the current workspace. */
async function startBackend(): Promise<void> {
  if (state.workspace === null) return;
  const { startHttpServer, TaskService, VulnIndex } = await import("@attackgraph/server");
  await service.start({
    workspaceRoot: state.workspace.root,
    uiDir: state.uiDir,
    createService: (workspace) => {
      const vulnIndex = new VulnIndex({ dbPath: workspace.dbPath });
      return new TaskService({ runsRoot: workspace.tasksDir, vulnIndex });
    },
    // 让界面能读写真实的 ~/.config/attackgraph/config.yaml。
    configStore: new FileConfigStore(),
    startServer: (taskService, options) => startHttpServer(taskService, options),
  });
}

async function bootstrap(): Promise<void> {
  // 画布配色为暗色调校，桌面端固定暗色而不是跟随系统。
  nativeTheme.themeSource = "dark";
  // main.cjs 与打包后的 web/ 同级，都在 dist/ 下。
  state.uiDir = join(__dirname, "web");
  buildMenu();

  const requested = process.argv[2];
  const root = requested ?? (await chooseWorkspace());
  if (root === null) {
    app.quit();
    return;
  }

  await bootWorkspace(root);
  await startBackend();
  await createMainWindow();
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  void service.stop();
});

void app
  .whenReady()
  .then(bootstrap)
  .catch((reason: unknown) => {
    // Without this the failure surfaces as "Unhandled rejection object" and the
    // window never appears, which is impossible to debug from a terminal.
    console.error("[attackgraph] 启动失败:", reason);
    app.quit();
  });

/** Exposed for tests and future IPC wiring. */
export { state as __appState, workspaceLayout };
