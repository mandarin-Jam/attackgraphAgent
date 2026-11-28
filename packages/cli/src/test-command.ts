import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TaskConfigFile, TaskRecord } from "@attackgraph/shared";
import { defaultVulnDbPath } from "@attackgraph/server";
import { bootstrap } from "./bootstrap.js";
import { ApiClient } from "./client.js";
import { resolveRunsDir, startServe, type RunningServe } from "./serve.js";

/**
 * `attackgraph test` is intentionally parameter-free:
 * - start the bundled Web CTF fixture;
 * - start an ephemeral local control plane;
 * - pick a usable model from the configured provider;
 * - create one demo task;
 * - stop the fixture and control plane when the task reaches a terminal state.
 */

const DEMO_FLAG = "POCTF{l4b_acceptance}";
const DEMO_TARGET_HOST = "host.docker.internal";
const TASK_TIMEOUT_MS = 20 * 60_000;

function findLabScript(): string {
  const candidates: string[] = [];
  // Release launcher sets this absolute path because esbuild CJS has no import.meta.url.
  if (process.env.ATTACKGRAPH_TEST_LAB !== undefined) {
    candidates.push(process.env.ATTACKGRAPH_TEST_LAB);
  }
  // Source tree / compiled CLI package; import.meta.url is absent in the CJS bundle.
  try {
    candidates.push(fileURLToPath(new URL("../../../fixtures/web-ctf-lab/server.mjs", import.meta.url)));
  } catch {
    // Ignore; the release launcher supplies an absolute path.
  }
  try {
    candidates.push(fileURLToPath(new URL("./web-ctf-lab.mjs", import.meta.url)));
  } catch {
    // Ignore; the release launcher supplies an absolute path.
  }
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error("内置 Web CTF 靶场缺失；请重新安装 attackgraph");
  }
  return found;
}

function startLab(): Promise<{ child: ChildProcess; url: string; port: string }> {
  const child = spawn(process.execPath, [findLabScript()], {
    env: {
      ...process.env,
      CTF_PORT: "0",
      // Docker Desktop / host-gateway can reach this address.
      CTF_BIND: "0.0.0.0",
      CTF_FLAG: DEMO_FLAG,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("内置靶场启动超时"));
    }, 10_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const match = output.match(/listening on (http:\/\/[^\s]+)/);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        const url = match[1];
        const port = new URL(url).port;
        resolve({ child, url, port });
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`内置靶场提前退出（code=${code}）\n${output.trim()}`));
    });
  });
}

async function stopLab(child: ChildProcess | undefined): Promise<void> {
  if (child === undefined || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise<void>((resolve) => child.once("exit", () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function chooseModel(serverUrl: string, provider: string): Promise<string> {
  const preferred: Record<string, readonly string[]> = {
    deepseek: ["deepseek/deepseek-flash", "deepseek/deepseek-chat"],
    openai: ["openai/gpt-4o-mini", "openai/gpt-4.1-mini"],
  };
  const candidates = preferred[provider] ?? [];

  try {
    const response = await fetch(`${serverUrl}/api/models`, { signal: AbortSignal.timeout(10_000) });
    if (response.ok) {
      const catalog = (await response.json()) as {
        models?: Array<{ value?: unknown; provider?: unknown }>;
      };
      const values = (catalog.models ?? [])
        .filter((model) => model.provider === provider && typeof model.value === "string")
        .map((model) => model.value as string);
      for (const model of candidates) {
        if (values.includes(model)) return model;
      }
      if (values[0] !== undefined) return values[0];
    }
  } catch {
    // Model discovery is best effort; use the provider default below.
  }

  const fallback = candidates[0];
  if (fallback !== undefined) return fallback;
  throw new Error(
    `无法为 provider ${provider} 自动选择模型；请在全局配置中提供可用模型后重试`,
  );
}

async function waitForTask(
  serverUrl: string,
  taskId: string,
  out: (line: string) => void,
): Promise<TaskRecord> {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  let lastStatus = "";
  while (Date.now() < deadline) {
    const response = await fetch(`${serverUrl}/api/tasks/${encodeURIComponent(taskId)}`);
    if (!response.ok) throw new Error(`查询任务失败：HTTP ${response.status}`);
    const task = (await response.json()) as TaskRecord;
    if (task.status !== lastStatus) {
      lastStatus = task.status;
      out(`任务状态：${task.status}`);
    }
    if (task.status === "completed" || task.status === "cancelled") return task;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("等待演示任务结束超时");
}

export interface TestCommandDependencies {
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
  configDir?: string;
}

export async function runTestCommand(deps: TestCommandDependencies): Promise<number> {
  let lab: ChildProcess | undefined;
  let running: RunningServe | undefined;
  try {
    deps.out("启动内置 Web CTF 靶场...");
    const labInfo = await startLab();
    lab = labInfo.child;
    deps.out(`靶场已启动：${labInfo.url}`);

    const prepared = await bootstrap({
      ...(deps.configDir === undefined ? {} : { configDir: deps.configDir }),
      interactive: false,
      out: deps.out,
      err: deps.err,
    });
    if (prepared.model === undefined) {
      deps.err("未配置模型 API Key，无法运行演示；请先运行 attackgraph 完成配置。");
      return 1;
    }
    if (prepared.toolsetImage === undefined) {
      deps.err("未配置 sandbox.image，演示无法执行命令；请先在全局配置中设置沙箱镜像。");
      return 1;
    }

    deps.out("启动临时 AttackGraph 服务...");
    running = await startServe({
      port: 0,
      runsDir: resolveRunsDir(deps.cwd),
      vulnDbPath: defaultVulnDbPath(),
      toolsetImage: prepared.toolsetImage,
      modelConfig: prepared.model,
      skillsDir: prepared.skillsDir,
      cwd: deps.cwd,
      ...(process.env.ATTACKGRAPH_UI_DIR === undefined
        ? {}
        : { uiDir: process.env.ATTACKGRAPH_UI_DIR }),
    });
    deps.out(`服务已启动：${running.url}`);

    const model = await chooseModel(running.url, prepared.model.provider);
    const config: TaskConfigFile = {
      version: 1,
      task: {
        name: "web-ctf-lab-demo",
        targets: [`http://${DEMO_TARGET_HOST}:${labInfo.port}`],
        model,
        description:
          "本地 Web CTF 演示靶场。读取 /robots.txt，尝试登录、后台命令入口和下载接口；取得 flag 并写入攻击图。",
        sandbox: {
          image: prepared.toolsetImage,
          extra_hosts: [`${DEMO_TARGET_HOST}:host-gateway`],
        },
      },
    };

    const client = new ApiClient(running.url);
    const record = await client.createTask(config);
    deps.out(`任务已创建：${record.id}`);
    deps.out(`运行目录：${record.runDir}`);
    if (running.uiDir !== undefined) {
      deps.out(`工作台：${running.url}/#/tasks/${encodeURIComponent(record.id)}`);
    }

    const task = await waitForTask(running.url, record.id, deps.out);
    deps.out(`演示任务结束：${task.status}`);
    try {
      const summary = await readFile(join(record.runDir, "task_summary.md"), "utf8");
      if (summary.trim().length > 0) {
        deps.out("\n--- task_summary.md ---\n");
        deps.out(summary.trim());
      }
    } catch {
      // The summary is best effort; task status is the source of truth.
    }
    return 0;
  } finally {
    await stopLab(lab);
    await running?.close().catch(() => undefined);
    deps.out("靶场服务已停止");
  }
}
