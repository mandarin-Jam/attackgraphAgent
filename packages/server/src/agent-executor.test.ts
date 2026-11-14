import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    mode: "single",
    model: "fake/model",
    budget: { max_usd: 10, max_turns: 5 },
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

describe("SVC-3 Agent runtime wiring", () => {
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

    const spec = JSON.parse(await readFile(join(task.runDir, "task-spec.json"), "utf8")) as {
      budget?: { max_turns?: number };
    };
    expect(spec.budget?.max_turns).toBe(5);

    const summary = await readFile(join(task.runDir, "task_summary.md"), "utf8");
    expect(summary).toContain("安全评估报告：runtime.example");
    expect((await service.reports(task.id)).summary).toContain("执行摘要");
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
    const executor = new AgentTaskExecutor({
      runnerFactory: (agent) => {
        toolNames = agent.tools.map((entry) => entry.name);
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
        mode: "multi",
        model: "fake/model",
        concurrency: { max_agents: 2, max_sandboxes: 1 },
        sandbox: { image: "fake-sandbox:latest", browser: true },
      },
    });

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");
    expect(toolNames).toEqual(
      expect.arrayContaining([
        "create_agent",
        "http_request",
        "run_command",
        "read_file",
        "write_file",
        "exec_command",
        "write_stdin",
        "read_output",
        "stop_process",
        "browser_navigate",
        "browser_click",
        "browser_type",
        "browser_content",
        "browser_screenshot",
        "capture_flag",
        "graph_add",
        "graph_status",
        "create_vulnerability_report",
      ]),
    );
  });

  it("captures flags through the runtime tool and persists artifacts", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: (agent) => ({
        run: async () => {
          const capture = agent.tools.find((entry) => entry.name === "capture_flag") as
            | { invoke: (context: RunContext, input: string) => Promise<unknown> }
            | undefined;
          expect(capture).toBeDefined();
          await capture?.invoke(
            new RunContext(),
            JSON.stringify({
              flag: "POCTF{runtime}",
              source: "http://lab/flag",
              evidence: "POCTF{runtime}",
            }),
          );
          return {
            output: "flag captured",
            turns: 1,
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        },
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");

    const flags = JSON.parse(await readFile(join(task.runDir, "flags.json"), "utf8")) as {
      flags: Array<{ value: string; node_id: string }>;
    };
    expect(flags.flags).toEqual([
      expect.objectContaining({ value: "POCTF{runtime}", node_id: "FLAG" }),
    ]);

    const graph = await service.graph(task.id, "root");
    expect(graph.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "FLAG", type: "milestone", title: "FLAG: POCTF{runtime}" }),
      ]),
    );

    const summary = await readFile(join(task.runDir, "task_summary.md"), "utf8");
    expect(summary).toContain("## 捕获 Flag");
    expect(summary).toContain("POCTF{runtime}");
  });

  it("records a budget violation as an error outcome", async () => {
    const executor = new AgentTaskExecutor({
      runnerFactory: () => ({
        run: async () => ({ turns: 9, usage: { inputTokens: 1, outputTokens: 1 } }),
      }),
    });
    service = new TaskService({ runsRoot: root, executor });
    await service.init();
    const task = await service.createTask(baseConfig);

    await service.resumeTask(task.id);
    await waitFor(() => service?.getTask(task.id).status === "completed");
    const record = service.getTask(task.id);
    expect(record.outcome).toBe("error");
    expect(record.errorSummary).toContain("预算");
    await waitFor(() => service?.isExecuting(task.id) === false);
  });
});
