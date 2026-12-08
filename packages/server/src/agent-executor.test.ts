import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type {
  DockerPort,
  SandboxContainer,
  SandboxContainerInfo,
  SandboxExec,
  SandboxInspect,
} from "@attackgraph/sandbox";
import type { TaskSpec } from "@attackgraph/shared";
import { RunContext } from "@openai/agents";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentTaskExecutor } from "./agent-executor.js";
import { TaskService } from "./task-service.js";
import { VulnIndex } from "./vuln-index.js";

/**
 * SVC-3 runtime wiring: TaskService drives the Agent loop through the
 * `TaskExecutor` seam. A fake run port replaces the model, so these tests are
 * deterministic and never touch the network or Docker.
 */

let root: string;
let service: TaskService | undefined;

const baseConfig: TaskSpec = {
  name: "runtime.example",
  targets: ["https://example.com"],
  model: "fake/model",
};

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-runtime-"));
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  await rm(root, { recursive: true, force: true });
});

function dockerFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = 1;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

class FakeExec implements SandboxExec {
  constructor(private readonly output = "ok\n") {}

  async start(): Promise<NodeJS.ReadableStream> {
    return Readable.from([dockerFrame(this.output)]);
  }

  async inspect(): Promise<{ ExitCode: number | null; Running: boolean }> {
    return { ExitCode: 0, Running: false };
  }
}

class FakeWorkspaceContainer implements SandboxContainer {
  readonly id = "container-workspace";
  readonly execCalls: Array<{ WorkingDir?: string }> = [];
  stopCalls = 0;
  removeCalls = 0;
  catalogJson = JSON.stringify({ version: 1, tools: [] });

  async start(): Promise<unknown> {
    return undefined;
  }

  async stop(): Promise<unknown> {
    this.stopCalls += 1;
    return undefined;
  }

  async remove(): Promise<unknown> {
    this.removeCalls += 1;
    return undefined;
  }

  async inspect(): Promise<SandboxInspect> {
    return {
      Id: this.id,
      Name: "/fake-workspace",
      State: { Status: "running", Running: true, ExitCode: 0, Pid: 1 },
    };
  }

  async exec(options: { WorkingDir?: string; Cmd?: string[] }): Promise<SandboxExec> {
    this.execCalls.push({
      ...(options.WorkingDir === undefined ? {} : { WorkingDir: options.WorkingDir }),
    });
    if (options.Cmd?.some((arg) => arg.includes("/opt/attackgraph/tools.json"))) {
      return new FakeExec(this.catalogJson);
    }
    return new FakeExec("ok\n");
  }

  async getArchive(): Promise<never> {
    throw new Error("not implemented");
  }

  async putArchive(): Promise<never> {
    throw new Error("not implemented");
  }
}

class FakeWorkspaceDocker implements DockerPort {
  readonly container = new FakeWorkspaceContainer();
  readonly createCalls: Array<Parameters<DockerPort["createContainer"]>[0]> = [];
  readonly networks: string[] = [];
  readonly networkOptions: Array<Parameters<NonNullable<DockerPort["createNetwork"]>>[0]> = [];

  async createNetwork(
    options: Parameters<NonNullable<DockerPort["createNetwork"]>>[0],
  ): Promise<Awaited<ReturnType<NonNullable<DockerPort["createNetwork"]>>>> {
    this.networks.push(options.Name ?? "network");
    this.networkOptions.push(options);
    return {
      id: "network-1",
      inspect: async () => ({
        Id: "network-1",
        Name: options.Name ?? "network",
      }),
      remove: async () => undefined,
    };
  }

  async createContainer(
    options: Parameters<DockerPort["createContainer"]>[0],
  ): Promise<SandboxContainer> {
    this.createCalls.push(options);
    return this.container;
  }

  getContainer(): SandboxContainer {
    return this.container;
  }

  async listContainers(): Promise<SandboxContainerInfo[]> {
    return [];
  }

  async ping(): Promise<unknown> {
    return "OK";
  }
}

type InvokableTool = {
  invoke: (context: RunContext, input: string) => Promise<unknown>;
};

describe("SVC-3 Agent runtime wiring", () => {
  it("reaps managed containers and networks on startup", async () => {
    const calls: string[] = [];
    const docker = {
      ping: async () => {
        calls.push("ping");
        return "OK";
      },
      listContainers: async () => {
        calls.push("containers");
        return [];
      },
      listNetworks: async () => {
        calls.push("networks");
        return [];
      },
      getNetwork: () => ({
        id: "network",
        inspect: async () => ({ Id: "network", Name: "network" }),
        remove: async () => undefined,
      }),
    } as unknown as DockerPort;

    await new AgentTaskExecutor({ docker }).reap();

    expect(calls).toEqual(["ping", "containers", "networks"]);
  });

  it("skips reaping when Docker is unavailable", async () => {
    const calls: string[] = [];
    const docker = {
      ping: async () => {
        calls.push("ping");
        throw new Error("offline");
      },
      listContainers: async () => {
        calls.push("containers");
        return [];
      },
      listNetworks: async () => {
        calls.push("networks");
        return [];
      },
    } as unknown as DockerPort;

    await new AgentTaskExecutor({ docker }).reap();

    expect(calls).toEqual(["ping"]);
  });

  it("starts the loop on resume and persists graph, summary, and task spec", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: (_agent, request) => ({
        run: async () => {
          await request.store.append([
            {
              op: "node.add",
              data: { id: "N1", type: "action", status: "success", title: "完成侦察" },
              agent: "attackgraph",
            },
          ]);
          return {
            output: "assessment complete",
          };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    const graph = await service.graph(task.id, "composer");
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]?.title).toBe("完成侦察");

    const summary = await readFile(join(task.runDir, "task_summary.md"), "utf8");
    expect(summary).toContain("安全评估报告：runtime.example");
    expect((await service.reports(task.id)).summary).toContain("执行摘要");
  });

  it("guarantees a visible chat reply when the agent answers only on the graph", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: () => ({
        // A graph-only run: it records a node and then says nothing in the chat.
        // Like the SDK, the runner drives the model-input filter each turn.
        run: async (request) => {
          await request.inputFilter({
            modelData: { input: [], instructions: "SYSTEM" },
            agent: {} as never,
            context: undefined,
          });
          return { output: "{}", serializedState: "state" };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);
    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    // The operator asks a follow-up on a wait-state task; the loop wakes up but
    // only touches the graph. A deterministic fallback reply must still land.
    await service.postMessage(task.id, { from: "user", kind: "request", body: "进展如何？" });
    // The wake-up run starts, answers only the graph, and settles.
    await waitFor(() => service?.isExecuting(task.id) === true);
    await waitFor(() => service?.isExecuting(task.id) === false);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    const replies = (await service.messages(task.id, "composer")).filter(
      (message) => message.from === "composer" && message.to === "user",
    );
    expect(replies.length).toBeGreaterThan(0);
    expect(replies.at(-1)?.body).toContain("对话");
  });

  it("resolves model settings from the config store on every start", async () => {
    let reads = 0;
    const executor = new AgentTaskExecutor({
      configStore: {
        read: async () => ({}) as never,
        update: async () => ({}) as never,
        providerSettings: async () => {
          reads += 1;
          return { model: { provider: "deepseek", api_key: "k" } };
        },
      },
      runnerFactory: () => ({
        run: async () => ({
          output: "ok",
        }),
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();

    const first = await service.createTask(baseConfig);
    await service.resumeTask(first.id);
    await waitFor(() => service?.getTask(first.id).status === "completed");
    expect(reads).toBe(1);

    const second = await service.createTask(baseConfig);
    await service.resumeTask(second.id);
    await waitFor(() => service?.getTask(second.id).status === "completed");
    expect(reads).toBe(2);
  });

  it("records a missing model key from the live config as an error outcome", async () => {
    const executor = new AgentTaskExecutor({
      configStore: {
        read: async () => ({}) as never,
        update: async () => ({}) as never,
        providerSettings: async () => ({}),
      },
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();

    const task = await service.createTask(baseConfig);
    const started = await service.resumeTask(task.id);

    expect(started.status).toBe("completed");
    expect(started.outcome).toBe("error");
    expect(started.errorSummary).toMatch(/API Key/);
  });

  it("pauses at a checkpoint and can resume again", async () => {
    let runs = 0;
    const blocking: AgentTaskExecutor = new AgentTaskExecutor({
      runnerFactory: () => ({
        run: async (request) => {
          runs += 1;
          if (runs > 1) {
            return { output: "resumed" };
          }
          while (!request.control.pauseRequested && !request.control.cancelled) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return {};
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor: blocking });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.isExecuting(task.id) === true);
    const paused = await service.pauseTask(task.id);
    expect(paused.status).toBe("paused");
    await waitFor(() => service?.isExecuting(task.id) === false);
    expect(service.getTask(task.id).status).toBe("paused");

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");
  });

  it("keeps the sandbox across pause and reuses it on resume", async () => {
    const docker = new FakeWorkspaceDocker();
    let runs = 0;
    const executor = new AgentTaskExecutor({
      docker,
      runnerFactory: () => ({
        run: async (request) => {
          runs += 1;
          while (runs === 1 && !request.control.pauseRequested && !request.control.cancelled) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return { output: "done" };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      name: "runtime.pause-keeps-sandbox",
      targets: ["https://example.com"],
      model: "fake/model",
      sandbox: { image: "fake-sandbox:latest" },
    });

    await service.resumeTask(task.id);
    await waitFor(() => service?.isExecuting(task.id) === true);
    // Eager creation: the container exists before any tool call.
    expect(docker.createCalls).toHaveLength(1);

    await service.pauseTask(task.id);
    await waitFor(() => service?.isExecuting(task.id) === false);
    expect(service.getTask(task.id).status).toBe("paused");
    expect(docker.container.removeCalls).toBe(0);

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");
    // `completed` summarizes and waits for instructions, so the container stays.
    expect(docker.createCalls).toHaveLength(1);
    expect(docker.container.removeCalls).toBe(0);

    // Archive is the true end: it stops the session and releases the sandbox.
    await service.archiveTask(task.id);
    expect(service.getTask(task.id).status).toBe("archived");
    expect(docker.container.removeCalls).toBe(1);
  });

  it("releases paused sandboxes on shutdown and rebuilds them on resume", async () => {
    const docker = new FakeWorkspaceDocker();
    let runs = 0;
    const executor = new AgentTaskExecutor({
      docker,
      runnerFactory: () => ({
        run: async (request) => {
          runs += 1;
          while (runs === 1 && !request.control.pauseRequested && !request.control.cancelled) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return { output: "done" };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      name: "runtime.shutdown",
      targets: ["https://example.com"],
      model: "fake/model",
      sandbox: { image: "fake-sandbox:latest" },
    });

    await service.resumeTask(task.id);
    await waitFor(() => service?.isExecuting(task.id) === true);
    await service.pauseTask(task.id);
    await waitFor(() => service?.isExecuting(task.id) === false);
    expect(docker.createCalls).toHaveLength(1);
    expect(docker.container.removeCalls).toBe(0);

    // App exit: paused sandbox must be released, not leaked.
    await service.stop();
    service = undefined;
    expect(docker.container.removeCalls).toBe(1);

    // Next launch resume rebuilds container resources from scratch.
    const restarted = new TaskService({ runsRoot: root, executor });
    service = restarted;
    await restarted.init();
    await restarted.resumeTask(task.id);
    await waitFor(() => restarted.getTask(task.id).status === "completed");
    expect(docker.createCalls).toHaveLength(2);
    // A completed run keeps its rebuilt container until the task is archived.
    expect(docker.container.removeCalls).toBe(1);

    await restarted.stop();
    service = undefined;
  });

  it("aborts a run that never reaches a checkpoint so pause settles", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: () => ({
        run: async (request) => {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          request.signal.throwIfAborted();
          return {};
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.isExecuting(task.id) === true);
    expect((await service.pauseTask(task.id)).status).toBe("paused");
    await waitFor(() => service?.isExecuting(task.id) === false);
    expect(service.getTask(task.id).status).toBe("paused");
  });

  it("cancels the loop and discards the task", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: () => ({
        run: async (request) => {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          request.signal.throwIfAborted();
          return {};
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.isExecuting(task.id) === true);
    await service.cancelTask(task.id);
    // Cancel is terminal and discards the task: the loop stops and it is gone.
    await waitFor(() => service?.isExecuting(task.id) === false);
    expect(() => service?.getTask(task.id)).toThrow(/task not found/);
  });

  it("attaches multi-agent and sandbox tools to the runtime agent", async () => {
    let toolNames: string[] = [];
    let instructions = "";
    const docker = new FakeWorkspaceDocker();
    docker.container.catalogJson = JSON.stringify({
      version: 1,
      tools: [{ name: "image_echo", description: "Echo input from the image-declared toolset." }],
    });
    const executor = new AgentTaskExecutor({
      docker,
      runnerFactory: (agent) => {
        toolNames = agent.tools.map((entry) => entry.name);
        instructions = typeof agent.instructions === "string" ? agent.instructions : "";
        return {
          run: async () => ({
            output: "done",
          }),
        };
      },
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      name: "runtime.tools",
      targets: ["https://example.com"],
      model: "fake/model",
      sandbox: { image: "fake-sandbox:latest" },
    });

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "create_agent",
        "communicate",
        "exec_command",
        "write_stdin",
        "read_output",
        "stop_process",
        "graph_add",
        "graph_status",
        "create_vulnerability_report",
      ]),
    );
    // The host catalog is display only: it guides `exec_command`, it does not
    // add a host-invokable typed tool.
    expect(toolNames).not.toContain("image_echo");
    expect(instructions).toContain("image_echo");
    expect(instructions).toContain("Echo input from the image-declared toolset.");
  });

  it("mounts the per-task workspace into the container at /workspace", async () => {
    const docker = new FakeWorkspaceDocker();
    let taskId = "";
    const executor = new AgentTaskExecutor({
      docker,
      runnerFactory: (agent) => ({
        run: async () => {
          const tool = agent.tools.find((entry) => entry.name === "exec_command") as
            | InvokableTool
            | undefined;
          if (tool === undefined) throw new Error("missing exec_command");
          await tool.invoke(new RunContext(), JSON.stringify({ command: "pwd" }));
          return { output: "done" };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      name: "runtime.workspace",
      targets: ["https://example.com"],
      model: "fake/model",
      sandbox: { image: "fake-sandbox:latest" },
    });
    taskId = task.id;

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(taskId).status === "completed");

    const workspace = join(task.runDir, "workspace");
    await expect(access(workspace)).resolves.toBeUndefined();
    expect(docker.createCalls[0]?.WorkingDir).toBe("/workspace");
    expect(docker.createCalls[0]?.HostConfig).toMatchObject({
      Binds: [`${workspace.replace(/\\/g, "/")}:/workspace:rw`],
      NetworkMode: docker.networks[0],
    });
    expect(docker.networkOptions.at(-1)?.Internal).toBe(false);
    expect(
      (docker.createCalls[0]?.Env ?? []).some((entry) =>
        /^(?:https?_proxy|all_proxy|socks5_proxy)=/i.test(entry),
      ),
    ).toBe(false);
    expect(docker.container.execCalls[0]?.WorkingDir).toBe("/workspace");
  });

  it("persists agent-created vulnerabilities into the database", async () => {
    const index = new VulnIndex({ dbPath: join(root, "index.db") });
    const executor = new AgentTaskExecutor({
      runnerFactory: (agent) => ({
        run: async () => {
          const tool = agent.tools.find((entry) => entry.name === "create_vulnerability_report") as
            | InvokableTool
            | undefined;
          if (tool === undefined) throw new Error("missing create_vulnerability_report");
          await tool.invoke(
            new RunContext(),
            JSON.stringify({
              title: "登录接口 SQL 注入",
              description: "描述",
              impact: "攻击者可读取任意数据。",
              target: "https://example.com",
              technical_analysis: "分析",
              poc_description: "PoC",
              poc_script_code: "curl",
              remediation_steps: "参数化查询",
              evidence: "证据",
              assumptions: "",
              counterevidence: "",
              confidence: 0.9,
              severity_change_conditions: "",
              fix_effort: "low",
              cvss_breakdown: {
                attack_vector: "N",
                attack_complexity: "L",
                privileges_required: "N",
                user_interaction: "N",
                scope: "U",
                confidentiality: "H",
                integrity: "H",
                availability: "N",
              },
              endpoint: "/login",
              method: "POST",
              cwe: "CWE-89",
            }),
          );
          return { output: "done" };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor, vulnIndex: index });
    try {
      await service.init();
      const task = await service.createTask(baseConfig);

      // 订阅事件流：创建漏洞时必须推送 vulnerability.created，供 UI 实时刷新。
      const events: string[] = [];
      const off = service.hub.subscribe(task.id, {
        write: (event) => {
          events.push(event.event);
          return true;
        },
      });

      await service.resumeTask(task.id);
      await waitFor(() => service?.getTask(task.id).status === "completed");
      off();

      const listed = service.listVulnerabilities({ taskId: task.id });
      expect(listed.total).toBe(1);
      const detail = service.getVulnerability(listed.items[0]?.uid as string);
      expect(detail.taskId).toBe(task.id);
      expect(detail.vulnerability.title).toBe("登录接口 SQL 注入");
      expect(events).toContain("vulnerability.created");

      // 交付物落盘：vulnerabilities.json 与单条 .md 都应存在。
      const runDir = service.getTask(task.id).runDir;
      const json = JSON.parse(await readFile(join(runDir, "vulnerabilities.json"), "utf8"));
      expect(json.vulnerabilities).toHaveLength(1);
      await expect(
        access(join(runDir, "vulnerabilities", `${detail.vulnerability.id}.md`)),
      ).resolves.toBeUndefined();
    } finally {
      index.close();
    }
  });

  it("reads the tool catalog from the sandbox image", async () => {
    const docker = new FakeWorkspaceDocker();
    docker.container.catalogJson = JSON.stringify({
      version: 1,
      tools: [{ name: "nmap", description: "端口扫描" }],
    });
    let instructions = "";
    const executor = new AgentTaskExecutor({
      docker,
      runnerFactory: (agent) => {
        instructions = typeof agent.instructions === "string" ? agent.instructions : "";
        return {
          run: async () => ({
            output: "done",
          }),
        };
      },
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      name: "runtime.catalog",
      targets: ["https://example.com"],
      model: "fake/model",
      sandbox: { image: "fake-sandbox:latest" },
    });

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    // The sandbox container is created eagerly at task start; the catalog is
    // read from the image at /opt/attackgraph/tools.json.
    expect(docker.createCalls).toHaveLength(1);
    expect(instructions).toContain("`nmap`：端口扫描");
  });

  it("lists staged attachments in the agent prompt", async () => {
    const docker = new FakeWorkspaceDocker();
    let prompt = "";
    const executor = new AgentTaskExecutor({
      docker,
      runnerFactory: () => ({
        run: async (request) => {
          prompt = request.prompt;
          return { output: "done" };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      name: "runtime.attachments",
      targets: ["https://example.com"],
      model: "fake/model",
      sandbox: { image: "fake-sandbox:latest" },
    });
    await service.attachFiles({
      taskId: task.id,
      files: [{ name: "creds.txt", content: "user:admin", encoding: "utf8" }],
    });

    // createTask only registers the record; attach first, then start the loop.
    await service.startTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    expect(prompt).toContain("## 附件");
    expect(prompt).toContain("/workspace/attachments/creds.txt");
  });
});
