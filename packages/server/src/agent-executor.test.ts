import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import type { TaskConfigFile } from "@attackgraph/shared";
import { RunContext } from "@openai/agents";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentTaskExecutor } from "./agent-executor.js";
import { TaskService } from "./task-service.js";

/**
 * SVC-3 runtime wiring: TaskService drives the Agent loop through the
 * `TaskExecutor` seam. A fake run port replaces the model, so these tests are
 * deterministic and never touch the network or Docker.
 */

let root: string;
let service: TaskService | undefined;

const baseConfig: TaskConfigFile = {
  version: 1,
  task: {
    name: "runtime.example",
    targets: ["https://example.com"],
    model: "fake/model",
  },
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

  async start(): Promise<unknown> {
    return undefined;
  }

  async stop(): Promise<unknown> {
    return undefined;
  }

  async remove(): Promise<unknown> {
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
            turns: 1,
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    const graph = await service.graph(task.id, "root");
    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]?.title).toBe("完成侦察");

    const summary = await readFile(join(task.runDir, "task_summary.md"), "utf8");
    expect(summary).toContain("安全评估报告：runtime.example");
    expect((await service.reports(task.id)).summary).toContain("执行摘要");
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
          turns: 1,
          usage: { inputTokens: 1, outputTokens: 1 },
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
            return { output: "resumed", turns: 1, usage: { inputTokens: 1, outputTokens: 1 } };
          }
          while (!request.control.pauseRequested && !request.control.cancelled) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          return { turns: 1, usage: { inputTokens: 1, outputTokens: 1 } };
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

  it("aborts a run that never reaches a checkpoint so pause settles", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: () => ({
        run: async (request) => {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          request.signal.throwIfAborted();
          return { turns: 1, usage: { inputTokens: 1, outputTokens: 1 } };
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

  it("cancels the loop when the task is cancelled", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: () => ({
        run: async (request) => {
          await new Promise<void>((resolve) => {
            request.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          request.signal.throwIfAborted();
          return { turns: 1 };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.isExecuting(task.id) === true);
    const cancelled = await service.cancelTask(task.id);
    expect(cancelled.status).toBe("cancelled");
    await waitFor(() => service?.isExecuting(task.id) === false);
    expect(service.getTask(task.id).status).toBe("cancelled");
  });

  it("attaches multi-agent and sandbox tools to the runtime agent", async () => {
    let toolNames: string[] = [];
    let instructions = "";
    const docker = new FakeWorkspaceDocker();
    const toolsFile = join(root, "tools.json");
    await writeFile(
      toolsFile,
      JSON.stringify({
        version: 1,
        tools: [{ name: "image_echo", description: "Echo input from the image-declared toolset." }],
      }),
    );
    const executor = new AgentTaskExecutor({
      docker,
      toolsFile,
      runnerFactory: (agent) => {
        toolNames = agent.tools.map((entry) => entry.name);
        instructions = typeof agent.instructions === "string" ? agent.instructions : "";
        return {
          run: async () => ({
            output: "done",
            turns: 1,
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        };
      },
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      version: 1,
      task: {
        name: "runtime.tools",
        targets: ["https://example.com"],
        model: "fake/model",
        sandbox: { image: "fake-sandbox:latest" },
      },
    });

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "create_agent",
        "communicate",
        "run_command",
        "read_file",
        "write_file",
        "exec_command",
        "write_stdin",
        "read_output",
        "stop_process",
        "graph_add",
        "graph_status",
        "create_vulnerability_report",
      ]),
    );
    // The host catalog is display only: it guides `run_command`, it does not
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
          const tool = agent.tools.find((entry) => entry.name === "run_command") as
            | InvokableTool
            | undefined;
          if (tool === undefined) throw new Error("missing run_command");
          await tool.invoke(new RunContext(), JSON.stringify({ command: "pwd" }));
          return { output: "done", turns: 1, usage: { inputTokens: 1, outputTokens: 1 } };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      version: 1,
      task: {
        name: "runtime.workspace",
        targets: ["https://example.com"],
        model: "fake/model",
        sandbox: { image: "fake-sandbox:latest" },
      },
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

  it("reads the host tool catalog without mounting it into the container", async () => {
    const docker = new FakeWorkspaceDocker();
    const toolsFile = join(root, "tools.json");
    let instructions = "";
    await writeFile(
      toolsFile,
      JSON.stringify({ version: 1, tools: [{ name: "nmap", description: "端口扫描" }] }),
    );
    const executor = new AgentTaskExecutor({
      docker,
      toolsFile,
      runnerFactory: (agent) => {
        instructions = typeof agent.instructions === "string" ? agent.instructions : "";
        return {
          run: async () => ({
            output: "done",
            turns: 1,
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        };
      },
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask({
      version: 1,
      task: {
        name: "runtime.catalog",
        targets: ["https://example.com"],
        model: "fake/model",
        sandbox: { image: "fake-sandbox:latest" },
      },
    });

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    // Reading the catalog must not require starting the sandbox or adding a bind.
    expect(docker.createCalls).toHaveLength(0);
    expect(instructions).toContain("`nmap`：端口扫描");
  });

  it("completes runs with many turns", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: () => ({
        run: async () => ({ turns: 9_999, usage: { inputTokens: 1, outputTokens: 1 } }),
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");
    const record = service.getTask(task.id);
    expect(record.outcome).toBe("success");
    await waitFor(() => service?.isExecuting(task.id) === false);
  });
});
