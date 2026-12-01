import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ATTACKGRAPH_EVENT_CHANNEL, type InvokeChannel, type InvokeResult } from "@attackgraph/ipc";
import { toInvokeFailure } from "@attackgraph/server";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  type MenuItemConstructorOptions,
  nativeTheme,
  protocol,
  shell,
} from "electron";
import { FileConfigStore } from "./config-store.js";
import {
  APP_ORIGIN,
  APP_SCHEME,
  defaultConfigPath,
  readUiAsset,
  ServerManager,
} from "./server-manager.js";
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
 * - 后端跑在本进程内，界面通过 IPC 调用，不监听端口。
 * - 界面资源由 `app://bundle/` 协议提供。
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

/** 主进程里的静态资源需要显式登记为「安全、支持 fetch」的协议。 */
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

function uiUrl(path = "/"): string {
  return `${APP_ORIGIN}${path}`;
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

/** 把事件信封广播给所有窗口，由各自的订阅者按 taskId 过滤。 */
function broadcastEvent(envelope: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    window.webContents.send(ATTACKGRAPH_EVENT_CHANNEL, envelope);
  }
}

/** 注册所有 IPC 请求通道：入参校验与业务分发都在 `createIpcBridge` 里。 */
function registerIpcHandlers(): void {
  ipcMain.handle(
    "attackgraph:invoke",
    async (_event, channel: string, input: unknown): Promise<unknown> => {
      const bridge = service.bridge;
      if (bridge === null) {
        return {
          ok: false,
          error: { __attackgraphError: true, code: "NOT_FOUND", message: "服务尚未就绪" },
        } satisfies InvokeResult<never>;
      }
      try {
        const value = await bridge.invoke(channel as InvokeChannel, input as never);
        return { ok: true, value } satisfies InvokeResult<unknown>;
      } catch (error) {
        return { ok: false, error: toInvokeFailure(error) } satisfies InvokeResult<never>;
      }
    },
  );

  ipcMain.handle("attackgraph:watch", async (_event, taskId: string): Promise<{ ok: boolean }> => {
    const bridge = service.bridge;
    if (bridge === null) return { ok: false };
    try {
      await bridge.watch(taskId, broadcastEvent);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle("attackgraph:assets:refresh", async (_event, taskId: string) => {
    const bridge = service.bridge;
    if (bridge === null) return null;
    return bridge.invoke("attackgraph:task:refresh-assets", { taskId });
  });

  ipcMain.handle("attackgraph:open-config-file", async () => {
    const path = defaultConfigPath();
    await shell.openPath(path);
    return { path };
  });

  ipcMain.handle("attackgraph:workspace:root", () => ({ root: state.workspace?.root ?? "" }));
}

/** `app://bundle/...` → 磁盘上的 dist/web。 */
async function handleAppProtocol(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const asset = await readUiAsset(state.uiDir, url.pathname);
  if (asset === null) {
    return new Response("Not Found", { status: 404 });
  }
  return new Response(new Uint8Array(asset.body), {
    status: 200,
    headers: { "content-type": asset.mime, "cache-control": "no-store" },
  });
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
              await service.stop();
              await bootWorkspace(root);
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
          label: "配置",
          accelerator: "CmdOrCtrl+,",
          click: () => sendToFocused("attackgraph:open-config"),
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
  const { TaskService, VulnIndex } = await import("@attackgraph/server");
  await service.start({
    workspaceRoot: state.workspace.root,
    uiDir: state.uiDir,
    createService: (workspace) => {
      const vulnIndex = new VulnIndex({ dbPath: workspace.dbPath });
      return new TaskService({ runsRoot: workspace.tasksDir, vulnIndex });
    },
    // 让界面能读写真实的 ~/.config/attackgraph/config.yaml。
    configStore: new FileConfigStore(),
  });
}

async function bootstrap(): Promise<void> {
  // 画布配色为暗色调校，桌面端固定暗色而不是跟随系统。
  nativeTheme.themeSource = "dark";
  // main.cjs 与打包后的 web/ 同级，都在 dist/ 下。
  state.uiDir = join(__dirname, "web");
  buildMenu();

  protocol.handle(APP_SCHEME, handleAppProtocol);
  registerIpcHandlers();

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
export { pathToFileURL, state as __appState, workspaceLayout };
