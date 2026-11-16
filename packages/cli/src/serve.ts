import { join, resolve } from "node:path";
import {
  AgentTaskExecutor,
  createModelNoteDiscussantFactory,
  defaultVulnDbPath,
  type StartedHttpServer,
  startHttpServer,
  type TaskExecutor,
  TaskService,
  VulnIndex,
} from "@attackgraph/server";
import { ApiClient, DEFAULT_SERVER_URL } from "./client.js";
import { defaultGlobalConfigPath, loadGlobalConfig } from "./config.js";

export interface ServeOptions {
  port: number;
  host?: string;
  runsDir: string;
  globalConfigPath?: string;
  /** Fixed global database; defaults to the per-user data directory. */
  vulnDbPath?: string;
  /** Working-directory tool catalog override; defaults to `.attackgraph/tools.json`. */
  toolsFile?: string;
  cwd?: string;
  /** Test seam; defaults to the real Agent runtime. */
  executor?: TaskExecutor | null;
}

export interface RunningServe {
  service: TaskService;
  http: StartedHttpServer;
  url: string;
  runsDir: string;
  vulnDbPath: string;
  toolsFile: string;
  close: () => Promise<void>;
}

export function resolveRunsDir(cwd: string, requested?: string): string {
  return resolve(cwd, requested ?? process.env.ATTACKGRAPH_RUNS_DIR ?? "runs");
}

/** Working-directory tool catalog shared by every task created by this server. */
export function resolveToolsFile(cwd: string, requested?: string): string {
  return resolve(cwd, requested ?? join(".attackgraph", "tools.json"));
}

/** Start the local control plane and verify it answers `/api/health`. */
export async function startServe(options: ServeOptions): Promise<RunningServe> {
  const globalConfigPath = options.globalConfigPath ?? defaultGlobalConfigPath();
  const global = await loadGlobalConfig(globalConfigPath);
  const toolsFile = options.toolsFile ?? resolveToolsFile(options.cwd ?? process.cwd());

  const executor =
    options.executor === null
      ? undefined
      : (options.executor ?? new AgentTaskExecutor({ limits: global.limits, toolsFile }));
  const vulnDbPath = options.vulnDbPath ?? defaultVulnDbPath();
  const vulnIndex = new VulnIndex({ dbPath: vulnDbPath });
  const service = new TaskService({
    runsRoot: options.runsDir,
    limits: global.limits,
    vulnIndex,
    ...(executor === undefined
      ? {}
      : {
          executor,
          noteDiscussantFactory: createModelNoteDiscussantFactory(),
        }),
  });
  try {
    await service.init();
  } catch (error) {
    vulnIndex.close();
    throw error;
  }

  let http: StartedHttpServer;
  try {
    http = await startHttpServer(service, {
      port: options.port,
      ...(options.host === undefined ? {} : { host: options.host }),
    });
  } catch (error) {
    await service.stop();
    vulnIndex.close();
    throw error;
  }

  try {
    await new ApiClient(http.url).health();
  } catch (error) {
    await http.close();
    await service.stop();
    vulnIndex.close();
    throw error;
  }

  return {
    service,
    http,
    url: http.url,
    runsDir: options.runsDir,
    vulnDbPath,
    toolsFile,
    close: async () => {
      await service.stop();
      const closed = http.close();
      http.server.closeAllConnections();
      await closed;
      vulnIndex.close();
    },
  };
}

export function describeServeError(error: unknown, host: string, port: number): string {
  const code = (error as NodeJS.ErrnoException).code;
  switch (code) {
    case "EADDRINUSE":
      return `端口 ${port} 已被占用（${host}）。请使用 --port 指定其他端口，或停止占用该端口的进程。`;
    case "EACCES":
      return `没有权限监听 ${host}:${port}。请换用 >= 1024 的端口，或调整系统权限。`;
    case "EADDRNOTAVAIL":
      return `无法绑定地址 ${host}。服务仅支持 loopback 地址（127.0.0.1）。`;
    default:
      return error instanceof Error ? error.message : String(error);
  }
}

export interface ServeIo {
  out: (line: string) => void;
  err: (line: string) => void;
  waitForSignal: () => Promise<NodeJS.Signals>;
}

export function defaultServeIo(): ServeIo {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    waitForSignal: () =>
      new Promise((resolve) => {
        const handler = (signal: NodeJS.Signals) => {
          process.removeListener("SIGINT", handler);
          process.removeListener("SIGTERM", handler);
          resolve(signal);
        };
        process.once("SIGINT", handler);
        process.once("SIGTERM", handler);
      }),
  };
}

export interface RunServeOptions {
  port: number;
  host?: string;
  runsDir: string;
  globalConfigPath?: string;
  vulnDbPath?: string;
  toolsFile?: string;
  cwd?: string;
}

/** CLI-1: long-running `attackgraph serve` entry point with graceful shutdown. */
export async function runServe(
  options: RunServeOptions,
  io: ServeIo = defaultServeIo(),
): Promise<number> {
  const host = options.host ?? new URL(DEFAULT_SERVER_URL).hostname;
  io.out(`正在启动 AttackGraph 本地后端（${host}:${options.port}）...`);

  let running: RunningServe;
  try {
    running = await startServe({ ...options, host });
  } catch (error) {
    io.err(`启动失败: ${describeServeError(error, host, options.port)}`);
    return 1;
  }

  io.out(`AttackGraph 已就绪: ${running.url}`);
  io.out(`任务目录: ${running.runsDir}`);
  io.out(`工具目录覆盖: ${running.toolsFile}`);
  io.out(`漏洞库: ${running.vulnDbPath}`);
  io.out("按 Ctrl+C 停止服务。");

  const signal = await io.waitForSignal();
  io.out(`收到 ${signal}，正在停止 AttackGraph...`);
  await running.close();
  io.out("AttackGraph 已停止。");
  return 0;
}
