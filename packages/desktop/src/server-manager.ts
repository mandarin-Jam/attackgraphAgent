import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, normalize, relative, resolve, sep } from "node:path";
import type { ConfigStore } from "@attackgraph/server";
import { createIpcBridge, type IpcBridge, type TaskService } from "@attackgraph/server";
import { type GlobalConfig, toModelProviderSettings } from "@attackgraph/shared";
import { ensureWorkspace, type WorkspaceLayout } from "./workspace.js";

/**
 * 内嵌服务：Electron 主进程在本进程里直接装配 TaskService，
 * 渲染进程通过 IPC 调用，不再监听任何端口。
 *
 * 界面静态资源改由自定义 `app://` 协议从磁盘读取，
 * 既不占用端口，也让渲染进程跑在可比对的来源下（而非 file://）。
 */

export const APP_SCHEME = "app";
export const APP_ORIGIN = `${APP_SCHEME}://bundle`;

export interface ServerManagerOptions {
  /** Workspace root chosen by the user. */
  workspaceRoot: string;
  /** Built UI directory bundled with the app. */
  uiDir?: string;
  /** Creates the task service for the given workspace. */
  createService: (workspace: WorkspaceLayout) => TaskService;
  /** 配置存储；由主进程注入，使 config 通道可读写真实 config.yaml。 */
  configStore?: ConfigStore;
}

export interface RunningService {
  bridge: IpcBridge;
  service: TaskService;
  workspace: WorkspaceLayout;
}

export class ServerManager {
  private running: RunningService | null = null;

  get current(): RunningService | null {
    return this.running;
  }

  get bridge(): IpcBridge | null {
    return this.running?.bridge ?? null;
  }

  /** Start the backend for one workspace; a second call is a no-op. */
  async start(options: ServerManagerOptions): Promise<RunningService> {
    if (this.running !== null) return this.running;

    const { layout } = await ensureWorkspace(options.workspaceRoot);
    const service = options.createService(layout);
    // init() 负责从 runs/ 载入既有任务并做重启恢复；
    // 漏掉它会让已存在的任务在重启后从列表里消失。
    await service.init();

    const modelConfig = await loadModelConfig(options.configStore);
    const bridge = createIpcBridge({
      service,
      ...(options.configStore === undefined ? {} : { configStore: options.configStore }),
      ...(modelConfig === undefined ? {} : { modelConfig }),
    });

    this.running = { bridge, service, workspace: layout };
    return this.running;
  }

  async stop(): Promise<void> {
    const running = this.running;
    if (running === null) return;
    this.running = null;
    await running.service.stop();
  }
}

async function loadModelConfig(
  store: ConfigStore | undefined,
): Promise<ReturnType<typeof toModelProviderSettings>> {
  if (store === undefined) return undefined;
  const config: GlobalConfig | undefined = await store.providerSettings();
  return toModelProviderSettings(config?.model);
}

/** Where the packaged UI lives relative to the built main process. */
export function defaultUiDir(mainDir: string): string {
  return join(mainDir, "..", "web");
}

const MIME: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
});

function mimeOf(path: string): string {
  const dot = path.lastIndexOf(".");
  const ext = dot === -1 ? "" : path.slice(dot).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

async function statFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * 把 `/assets/x.js` 这类请求映射到 UI 目录，越界路径一律拒绝。
 * 无扩展名的路径回退到 index.html，满足单页应用的前端路由。
 */
export async function readUiAsset(
  uiDir: string,
  requestPath: string,
): Promise<{ body: Buffer; mime: string } | null> {
  const root = resolve(uiDir);
  const raw = requestPath.split("?")[0]?.split("#")[0] ?? "/";
  let clean: string;
  try {
    clean = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const isRoot = clean === "" || clean === "/";
  const target = normalize(join(root, isRoot ? "index.html" : clean));
  const inside = relative(root, target);
  if (inside.startsWith("..") || inside.startsWith(sep) || inside === "") return null;

  if (await statFile(target)) {
    return { body: await readFile(target), mime: mimeOf(target) };
  }
  if (!isRoot && !clean.split("/").pop()?.includes(".")) {
    const fallback = join(root, "index.html");
    if (await statFile(fallback)) {
      return { body: await readFile(fallback), mime: MIME[".html"] ?? "text/html" };
    }
  }
  return null;
}

/** 主进程可用的配置文件路径，供「打开配置文件」使用。 */
export function defaultConfigPath(): string {
  return join(homedir(), ".config", "attackgraph", "config.yaml");
}
