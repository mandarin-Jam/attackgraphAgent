import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Prompter } from "./prompt.js";
import { type RunningServe, startServe } from "./serve.js";
import { runTaskCreate, type TaskCreateIo } from "./task-create.js";

let dir: string;
let servers: RunningServe[];
let out: string[];
let errOut: string[];

const io: TaskCreateIo = {
  out: (line) => out.push(line),
  err: (line) => errOut.push(line),
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-cli-task-"));
  servers = [];
  out = [];
  errOut = [];
});

afterEach(async () => {
  for (const server of servers) await server.close();
  await rm(dir, { recursive: true, force: true });
});

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function writeGlobalConfig(): Promise<string> {
  const path = join(dir, "config.yaml");
  await writeFile(
    path,
    [
      "profiles:",
      "  web-external:",
      "    budget: { max_usd: 30, max_turns: 400 }",
      "    concurrency: { max_agents: 4, max_sandboxes: 2 }",
      "limits:",
      "  max_concurrent_tasks: 2",
      "  max_total_agents: 8",
      "  max_total_sandboxes: 4",
      "",
    ].join("\n"),
    "utf8",
  );
  return path;
}

async function writeTaskYaml(): Promise<string> {
  const path = join(dir, "attackgraph-task.yaml");
  await writeFile(
    path,
    [
      "version: 1",
      "profile: web-external",
      "task:",
      "  name: yaml-name",
      "  targets: [https://yaml.example]",
      "  mode: single",
      "  model: yaml/model",
      "  budget: { max_usd: 12, max_turns: 180 }",
      "  concurrency: { max_agents: 5, max_sandboxes: 3 }",
      "  sandbox:",
      "    image: attackgraph/pentest:latest",
      "",
    ].join("\n"),
    "utf8",
  );
  return path;
}

async function startTestServer(): Promise<RunningServe> {
  const server = await startServe({
    port: 0,
    runsDir: join(dir, "runs"),
    globalConfigPath: join(dir, "missing-config.yaml"),
    vulnDbPath: join(dir, "attackgraph.db"),
    // Task creation immediately starts the agent loop; these tests only cover
    // CLI config merging and submission, so keep the runtime out of the path.
    executor: null,
  });
  servers.push(server);
  return server;
}

class FakePrompter implements Prompter {
  readonly seen: string[] = [];

  constructor(
    private readonly answers: {
      text?: Record<string, string>;
      targets?: string[];
      mode?: "single" | "multi";
      numbers?: Record<string, number>;
      confirm?: boolean;
    } = {},
  ) {}

  async text(label: string, defaultValue?: string): Promise<string> {
    this.seen.push(`${label}|${defaultValue ?? ""}`);
    return this.answers.text?.[label] ?? defaultValue ?? "";
  }

  async list(_label: string, defaults: string[]): Promise<string[]> {
    return this.answers.targets ?? defaults;
  }

  async choice<T extends string>(
    _label: string,
    _choices: readonly T[],
    defaultValue: T,
  ): Promise<T> {
    return (this.answers.mode as T | undefined) ?? defaultValue;
  }

  async number(label: string, defaultValue: number): Promise<number> {
    return this.answers.numbers?.[label] ?? defaultValue;
  }

  async confirm(): Promise<boolean> {
    return this.answers.confirm ?? true;
  }
}

describe("runTaskCreate", () => {
  it("merges YAML over profile over defaults and submits the task", async () => {
    const globalConfigPath = await writeGlobalConfig();
    await writeTaskYaml();
    const server = await startTestServer();

    const code = await runTaskCreate(
      {
        cwd: dir,
        configPath: "attackgraph-task.yaml",
        globalConfigPath,
        serverUrl: server.url,
        interactive: false,
        assumeYes: true,
      },
      io,
    );

    expect(code).toBe(0);
    const summary = out.join("\n");
    expect(summary).toContain("max_usd: 12");
    expect(summary).toContain("max_turns: 180");
    expect(summary).toContain("max_agents: 5");
    expect(summary).toContain("max_sandboxes: 3");
    expect(summary).toContain("image: attackgraph/pentest:latest");

    expect(server.service.listTasks()).toHaveLength(1);
    expect(server.service.listTasks()[0]).toMatchObject({
      name: "yaml-name",
      targets: ["https://yaml.example"],
      model: "yaml/model",
    });
    expect(out.some((line) => line.startsWith("任务已创建: "))).toBe(true);
  });

  it("lets interactive answers override YAML values", async () => {
    const globalConfigPath = await writeGlobalConfig();
    await writeTaskYaml();
    const server = await startTestServer();
    const prompter = new FakePrompter({
      text: { 任务名称: "cli-name", "模型（provider/model）": "cli/model" },
      targets: ["https://cli.example"],
      mode: "multi",
      numbers: {
        "预算上限（USD）": 7,
        最大轮次: 50,
        "并发 Agent 上限": 2,
        并发沙箱上限: 1,
      },
    });

    const code = await runTaskCreate(
      {
        cwd: dir,
        configPath: "attackgraph-task.yaml",
        globalConfigPath,
        serverUrl: server.url,
        interactive: true,
        prompter,
      },
      io,
    );

    expect(code, errOut.join("\n")).toBe(0);
    expect(prompter.seen).toContain("任务名称|yaml-name");
    const task = server.service.listTasks()[0];
    expect(task).toMatchObject({
      name: "cli-name",
      targets: ["https://cli.example"],
      mode: "multi",
      model: "cli/model",
    });
    const summary = out.join("\n");
    expect(summary).toContain("max_usd: 7");
    expect(summary).toContain("max_turns: 50");
    expect(summary).toContain("max_agents: 2");
  });

  it("cancels without submitting when the confirmation is declined", async () => {
    const globalConfigPath = await writeGlobalConfig();
    await writeTaskYaml();
    const server = await startTestServer();
    const prompter = new FakePrompter({ confirm: false });

    const code = await runTaskCreate(
      {
        cwd: dir,
        configPath: "attackgraph-task.yaml",
        globalConfigPath,
        serverUrl: server.url,
        interactive: true,
        prompter,
      },
      io,
    );

    expect(code).toBe(0);
    expect(out).toContain("已取消任务创建。");
    expect(server.service.listTasks()).toHaveLength(0);
  });

  it("explains that the service is not running", async () => {
    const globalConfigPath = await writeGlobalConfig();
    await writeTaskYaml();
    const port = await unusedPort();

    const code = await runTaskCreate(
      {
        cwd: dir,
        configPath: "attackgraph-task.yaml",
        globalConfigPath,
        serverUrl: `http://127.0.0.1:${port}`,
        interactive: false,
        assumeYes: true,
      },
      io,
    );

    expect(code).toBe(1);
    expect(errOut.join("\n")).toContain("请先运行");
    expect(errOut.join("\n")).toContain("attackgraph serve");
  });

  it("rejects an explicitly requested missing config file", async () => {
    const code = await runTaskCreate(
      {
        cwd: dir,
        configPath: "does-not-exist.yaml",
        globalConfigPath: join(dir, "missing-config.yaml"),
        serverUrl: "http://127.0.0.1:1",
        interactive: false,
        assumeYes: true,
      },
      io,
    );

    expect(code).toBe(1);
    expect(errOut.join("\n")).toContain("任务配置文件不存在");
  });
});
