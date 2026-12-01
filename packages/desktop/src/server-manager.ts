import { join } from "node:path";
import type { ConfigStore, StartedHttpServer, TaskService } from "@attackgraph/server";
import { ensureWorkspace, type WorkspaceLayout } from "./workspace.js";

/**
 * 内嵌服务：Electron 主进程直接拉起本地 HTTP 服务，渲染进程照旧走 HTTP/SSE。
 *
 * 端口用 0 交给内核分配，避免与用户机器上已占用的端口冲突。
 * 服务实例由调用方注入，桌面壳不依赖 server 的内部装配细节。
 */

export interface StartHttpServerOptions {
  host?: string;
  port?: number;
  uiDir?: string;
  /** 配置读写端点；桌面端总会注入。 */
  configStore?: ConfigStore;
}

export interface ServerManagerOptions {
  /** Workspace root chosen by the user. */
  workspaceRoot: string;
  /** Built UI directory bundled with the app. */
  uiDir?: string;
  /** Creates the task service for the given workspace. */
  createService: (workspace: WorkspaceLayout) => TaskService;
  /** 配置存储；由主进程注入，使 `/api/config` 可读写真实 config.yaml。 */
  configStore?: ConfigStore;
  /** Thin wrapper over `startHttpServer`, injected so tests can stub it. */
  startServer: (
    service: TaskService,
    options: StartHttpServerOptions,
  ) => Promise<StartedHttpServer>;
}

export interface RunningService {
  server: StartedHttpServer;
  workspace: WorkspaceLayout;
  url: string;
}

export class ServerManager {
  private running: RunningService | null = null;

  get current(): RunningService | null {
    return this.running;
  }

  get url(): string | null {
    return this.running?.url ?? null;
  }

  /** Start the backend for one workspace; a second call is a no-op. */
  async start(options: ServerManagerOptions): Promise<RunningService> {
    if (this.running !== null) return this.running;

    const { layout } = await ensureWorkspace(options.workspaceRoot);
    const service = options.createService(layout);
    // init() 负责从 runs/ 载入既有任务并做重启恢复；
    // 漏掉它会让已存在的任务在重启后从列表里消失。
    await service.init();
    const server = await options.startServer(service, {
      host: "127.0.0.1",
      port: 0,
      ...(options.uiDir === undefined ? {} : { uiDir: options.uiDir }),
      ...(options.configStore === undefined ? {} : { configStore: options.configStore }),
    });

    this.running = { server, workspace: layout, url: server.url };
    return this.running;
  }

  async stop(): Promise<void> {
    const running = this.running;
    if (running === null) return;
    this.running = null;
    await running.server.close();
  }
}

/** Where the packaged UI lives relative to the built main process. */
export function defaultUiDir(mainDir: string): string {
  return join(mainDir, "..", "web");
}
