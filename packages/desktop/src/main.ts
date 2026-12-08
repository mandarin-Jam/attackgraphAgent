import { join } from "node:path";
import { ATTACKGRAPH_EVENT_CHANNEL, type InvokeChannel, type InvokeResult } from "@attackgraph/ipc";
import {
  AppLogger,
  isIgnoredProcessWarning,
  type TaskService,
  toInvokeFailure,
} from "@attackgraph/server";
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
import { describePickedFiles, readFilesForUpload } from "./attachments.js";
import { FileConfigStore } from "./config-store.js";
import type { DataLayout } from "./data-dir.js";
import { defaultDataDir, ensureDataLayout } from "./data-dir.js";
import { defaultConfigDir } from "./global-config.js";
import {
  APP_ORIGIN,
  APP_SCHEME,
  defaultConfigPath,
  readUiAsset,
  ServerManager,
} from "./server-manager.js";
import { TtydManager } from "./ttyd.js";
import { DEFAULT_WINDOW_BOUNDS, MAIN_WINDOW_KEY, WindowStateStore } from "./windows.js";

/**
 * Electron 主进程。
 *
 * - 数据直接存放在操作系统的标准数据目录，没有工作区选择步骤。
 * - 后端跑在本进程内，界面通过 IPC 调用，不监听端口。
 * - 界面资源由 `app://bundle/` 协议提供。
 */

interface AppState {
  data: DataLayout | null;
  uiDir: string;
  mainWindow: BrowserWindow | null;
  windowState: WindowStateStore | null;
}

const state: AppState = {
  data: null,
  uiDir: "",
  mainWindow: null,
  windowState: null,
};

const service = new ServerManager();
let ttydManager: TtydManager | undefined;
let appLogger: AppLogger | undefined;
let uninstallLogHandlers: (() => void) | undefined;
let uninstallEarlyWarningFilter: (() => void) | undefined;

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

async function bootData(): Promise<void> {
  const layout = await ensureDataLayout(defaultDataDir());
  state.data = layout;
  state.windowState = new WindowStateStore(layout.uiStateDir);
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
      webviewTag: true,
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

/**
 * 先处理只有主进程能做、涉及宿主文件系统的通道，其余交给服务端 IPC 桥。
 * 附件读取放在这里，服务端因此只接收内容和文件名，不接收宿主路径。
 */
async function dispatchInMain(channel: string, input: unknown): Promise<unknown> {
  if (channel === "attackgraph:attachments:pick") {
    const options: Parameters<typeof dialog.showOpenDialog>[0] = {
      title: "选择附件",
      buttonLabel: "添加",
      properties: ["openFile", "multiSelections"],
    };
    const result = await dialog.showOpenDialog(options);
    return result.canceled ? [] : describePickedFiles(result.filePaths);
  }

  if (channel === "attackgraph:tasks:attach") {
    const payload = input as { taskId?: unknown; paths?: unknown };
    if (typeof payload?.taskId !== "string" || !Array.isArray(payload.paths)) {
      throw new Error("附件参数无效");
    }
    const paths = payload.paths.filter((path): path is string => typeof path === "string");
    const files = await readFilesForUpload(paths);
    const bridge = service.bridge;
    if (bridge === null) throw new Error("服务尚未就绪");
    return bridge.invoke("attackgraph:tasks:attach", { taskId: payload.taskId, files } as never);
  }

  const bridge = service.bridge;
  if (bridge === null) {
    throw Object.assign(new Error("服务尚未就绪"), { code: "NOT_FOUND" });
  }
  return bridge.invoke(channel as InvokeChannel, input as never);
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
        const value = await dispatchInMain(channel, input);
        return { ok: true, value } satisfies InvokeResult<unknown>;
      } catch (error) {
        const failure = toInvokeFailure(error);
        appLogger?.error("ipc", `${String(channel)} 失败：${failure.message} [${failure.code}]`);
        return { ok: false, error: failure } satisfies InvokeResult<never>;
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

  ipcMain.handle("attackgraph:open-config-file", async () => {
    const path = defaultConfigPath();
    await shell.openPath(path);
    return { path };
  });

  ipcMain.handle("attackgraph:data:root", () => ({ root: state.data?.root ?? "" }));

  ipcMain.handle("attackgraph:set-theme", (_event, mode: "light" | "dark") => {
    if (mode !== "light" && mode !== "dark") return { ok: false };
    nativeTheme.themeSource = mode;
    // 同步窗口底色，避免主题切换时出现白色闪烁。
    const background = mode === "light" ? "#f3f1ed" : "#0a0a0a";
    for (const window of BrowserWindow.getAllWindows()) {
      window.setBackgroundColor(background);
    }
    return { ok: true };
  });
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
        {
          label: "归档任务",
          accelerator: "CmdOrCtrl+Shift+A",
          click: () => sendToFocused("attackgraph:archived-tasks"),
        },
        { type: "separator" },
        { role: "quit", label: "退出" },
      ],
    },
    {
      label: "配置",
      accelerator: "CmdOrCtrl+,",
      click: () => sendToFocused("attackgraph:open-config"),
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

/** Start the backend over the OS data directory. */
async function startBackend(): Promise<void> {
  if (state.data === null) return;
  const { AgentTaskExecutor, TaskService, VulnIndex, installProcessLogHandlers } = await import(
    "@attackgraph/server"
  );
  appLogger = new AppLogger({ dir: join(state.data.root, "logs"), source: "main" });
  appLogger.loadFromFile();
  uninstallLogHandlers = installProcessLogHandlers(appLogger, {});
  // 过渡期过滤器让位：此后所有警告（除上游噪声外）都写入 app.log。
  uninstallEarlyWarningFilter?.();
  uninstallEarlyWarningFilter = undefined;
  appLogger.info("main", `应用启动（${process.platform} ${app.getVersion()}）`);
  const configStore = new FileConfigStore();
  const configDir = defaultConfigDir();
  const ttydName = process.platform === "win32" ? "ttyd.exe" : "ttyd";
  const ttyd = new TtydManager({
    binaryPath: app.isPackaged ? join(process.resourcesPath, ttydName) : join(__dirname, ttydName),
    ...(process.env.ATTACKGRAPH_DOCKER_CLI === undefined
      ? {}
      : { dockerCli: process.env.ATTACKGRAPH_DOCKER_CLI }),
  });
  let taskService: TaskService | undefined;
  ttydManager = ttyd;

  await service.start({
    dataRoot: state.data.root,
    createService: (layout) => {
      const vulnIndex = new VulnIndex({ dbPath: layout.dbPath });
      // 没有 executor 时 startTask 只会把状态改成 running 然后什么也不做，
      // 任务会永远停在「运行中」而没有任何事件。
      // 传入 configStore 而不是快照配置：配置页保存后无需重启即可生效。
      const executor = new AgentTaskExecutor({
        configStore,
        skillsDir: join(configDir, "skills"),
      });
      taskService = new TaskService({
        runsRoot: layout.tasksDir,
        vulnIndex,
        executor,
        ...(appLogger === undefined ? {} : { logger: appLogger }),
      });
      return taskService;
    },
    // 让界面能读写真实的 config.yaml。
    configStore,
    ...(appLogger === undefined ? {} : { logger: appLogger }),
    extra: {
      "attackgraph:sandbox-terminal:open": async (input) => {
        const taskId = (input as { taskId?: unknown }).taskId;
        if (typeof taskId !== "string" || taskId === "") throw new Error("taskId 必填");
        if (taskService === undefined) throw new Error("服务尚未就绪");
        const target = await taskService.sandboxShellTarget(taskId);
        return ttyd.open(taskId, target.containerId);
      },
      "attackgraph:sandbox-terminal:close": async (input) => {
        const taskId = (input as { taskId?: unknown }).taskId;
        if (typeof taskId !== "string" || taskId === "") throw new Error("taskId 必填");
        return { closed: ttyd.close(taskId) };
      },
    },
  });
}

/**
 * 日志器创建之前的早期警告同样需要过滤：`app.whenReady()` 之前 Electron
 * 就会发出 `fs.Stats` 之类的上游弃用通知，此时还没有 app.log 可写。
 */
function installEarlyWarningFilter(): () => void {
  const onWarning = (warning: Error): void => {
    if (isIgnoredProcessWarning(warning.message)) return;
    // 其余警告原样交给默认处理（打印到 stderr），保持原有可见性。
    process.stderr.write(`${warning.name}: ${warning.message}\n`);
  };
  process.on("warning", onWarning);
  return () => process.off("warning", onWarning);
}

async function bootstrap(): Promise<void> {
  uninstallEarlyWarningFilter = installEarlyWarningFilter();
  // 初始主题跟随系统；渲染端切换后会通过 attackgraph:set-theme 覆盖。
  nativeTheme.themeSource = "system";
  // main.cjs 与打包后的 web/ 同级，都在 dist/ 下。
  state.uiDir = join(__dirname, "web");
  buildMenu();

  protocol.handle(APP_SCHEME, handleAppProtocol);
  registerIpcHandlers();

  await bootData();
  await startBackend();
  await createMainWindow();
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  appLogger?.info("main", "应用退出");
  ttydManager?.closeAll();
  uninstallLogHandlers?.();
  uninstallEarlyWarningFilter?.();
  void service.stop();
});

void app
  .whenReady()
  .then(bootstrap)
  .catch((reason: unknown) => {
    // Without this the failure surfaces as "Unhandled rejection object" and the
    // window never appears, which is impossible to debug from a terminal.
    const message = reason instanceof Error ? reason.message : String(reason);
    appLogger?.error("main", `启动失败：${message}`);
    console.error("[attackgraph] 启动失败:", reason);
    app.quit();
  });

export { dataLayout, defaultDataDir } from "./data-dir.js";
/** Exposed for tests and future IPC wiring. */
export { state as __appState };
