import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
import type { ModelProviderSettings } from "@attackgraph/shared";
import { ApiClient, DEFAULT_SERVER_URL } from "./client.js";
import { DEFAULT_TOOLS_FILENAME, defaultConfigDir } from "./config.js";

export interface ServeOptions {
  port: number;
  host?: string;
  runsDir: string;
  /** Fixed global database; defaults to the per-user data directory. */
  vulnDbPath?: string;
  /** Per-user tool catalog override; defaults to `~/.config/attackgraph/tools.json`. */
  toolsFile?: string;
  /** Default toolset image from `~/.config/attackgraph/config.yaml`. */
  toolsetImage?: string;
  /** `model` block from `~/.config/attackgraph/config.yaml`. */
  modelConfig?: ModelProviderSettings;
  /** Built UI directory served from the same origin as `/api`. */
  uiDir?: string;
  /** Skill pack directory; defaults to `~/.config/attackgraph/skills`. */
  skillsDir?: string;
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
  skillsDir: string;
  uiDir?: string;
  close: () => Promise<void>;
}

/** Source-tree location of the built UI; missing builds fall back to API-only. */
export function defaultUiDir(): string | undefined {
  try {
    return fileURLToPath(new URL("../../ui/dist/web", import.meta.url));
  } catch {
    return undefined;
  }
}

async function presentUiDir(explicit: string | undefined): Promise<string | undefined> {
  const candidate = explicit === undefined ? defaultUiDir() : resolve(explicit);
  if (candidate === undefined) return undefined;
  try {
    await access(join(candidate, "index.html"));
    return candidate;
  } catch {
    if (explicit !== undefined) return candidate; // startup validation reports it
    return undefined;
  }
}

export function resolveRunsDir(cwd: string, requested?: string): string {
  return resolve(cwd, requested ?? process.env.ATTACKGRAPH_RUNS_DIR ?? "runs");
}

/** Per-user tool catalog shared by every task created by this server. */
export function resolveToolsFile(cwd: string, requested?: string): string {
  return requested === undefined
    ? join(defaultConfigDir(), DEFAULT_TOOLS_FILENAME)
    : resolve(cwd, requested);
}

/** Per-user skill directory; the only source of skill packs. */
export function resolveSkillsDir(cwd: string, requested?: string): string {
  return requested === undefined ? join(defaultConfigDir(), "skills") : resolve(cwd, requested);
}

/** Start the local control plane and verify it answers `/api/health`. */
export async function startServe(options: ServeOptions): Promise<RunningServe> {
  const cwd = options.cwd ?? process.cwd();
  const toolsFile = options.toolsFile ?? resolveToolsFile(cwd);
  const skillsDir = resolveSkillsDir(cwd, options.skillsDir);
  const uiDir = await presentUiDir(options.uiDir);

  const executor =
    options.executor === null
      ? undefined
      : (options.executor ??
        new AgentTaskExecutor({
          toolsFile,
          skillsDir,
          ...(options.toolsetImage === undefined ? {} : { toolsetImage: options.toolsetImage }),
          ...(options.modelConfig === undefined ? {} : { modelConfig: options.modelConfig }),
        }));
  const vulnDbPath = options.vulnDbPath ?? defaultVulnDbPath();
  const vulnIndex = new VulnIndex({ dbPath: vulnDbPath });
  const service = new TaskService({
    runsRoot: options.runsDir,
    vulnIndex,
    ...(executor === undefined
      ? {}
      : {
          executor,
          noteDiscussantFactory: createModelNoteDiscussantFactory(options.modelConfig),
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
      ...(uiDir === undefined ? {} : { uiDir }),
      ...(options.modelConfig === undefined ? {} : { modelConfig: options.modelConfig }),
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
    skillsDir,
    ...(uiDir === undefined ? {} : { uiDir }),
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
  /** Open the workbench in the default browser; optional for tests/headless. */
  openUrl?: (url: string) => void;
}

/** Best-effort desktop opener for Linux, macOS, and Windows. */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", url] };
  if (platform === "darwin") return { command: "open", args: [url] };
  return { command: "xdg-open", args: [url] };
}

/** Best-effort desktop opener; failures never block the server. */
export function openInBrowser(url: string): void {
  try {
    const { command, args } = browserCommand(url);
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // Headless environments simply do not get a browser window.
  }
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
    openUrl: openInBrowser,
  };
}

export interface RunServeOptions {
  port: number;
  host?: string;
  runsDir: string;
  vulnDbPath?: string;
  toolsFile?: string;
  uiDir?: string;
  skillsDir?: string;
  modelConfig?: ModelProviderSettings;
  cwd?: string;
  /** Open the workbench after startup; defaults to true when a UI is present. */
  open?: boolean;
}

/** CLI-1: long-running `attackgraph` entry point with graceful shutdown. */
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
  if (running.uiDir !== undefined) {
    io.out(`工作台: ${running.url}/`);
    const interactive = process.stdout.isTTY && process.env.CI === undefined;
    if (options.open !== false && interactive) io.openUrl?.(`${running.url}/`);
  } else {
    io.out("工作台: 未找到内置 UI，仅提供 /api（--ui-dir 可指定构建产物）");
  }
  io.out(`任务目录: ${running.runsDir}`);
  io.out(`工具目录: ${running.toolsFile}`);
  io.out(`技能目录: ${running.skillsDir}`);
  io.out(`漏洞库: ${running.vulnDbPath}`);
  io.out("按 Ctrl+C 停止服务。");

  const signal = await io.waitForSignal();
  io.out(`收到 ${signal}，正在停止 AttackGraph...`);
  await running.close();
  io.out("AttackGraph 已停止。");
  return 0;
}
