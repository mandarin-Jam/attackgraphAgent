import { EventLog, projectEvents } from "@attackgraph/core";
import { ReportBook } from "@attackgraph/reports";
import { describe, expect, it } from "vitest";
import type { GraphToolStore } from "./graph-tools.js";
import {
  AgentControl,
  type AgentLoopSnapshot,
  type AgentRunOutcome,
  type AgentRunPort,
  type AgentRunRequest,
  BudgetTracker,
  createPauseAwareFilter,
  createTaskAgent,
  DEFAULT_RESUME_PROMPT,
  PAUSE_INSTRUCTION,
  SdkAgentRunner,
  SingleAgentLoop,
} from "./index.js";

class FakeRunPort implements AgentRunPort {
  readonly calls: AgentRunRequest[] = [];
  private readonly behaviour: (request: AgentRunRequest, call: number) => Promise<AgentRunOutcome>;

  constructor(behaviour: (request: AgentRunRequest, call: number) => Promise<AgentRunOutcome>) {
    this.behaviour = behaviour;
  }

  run(request: AgentRunRequest): Promise<AgentRunOutcome> {
    this.calls.push(request);
    return this.behaviour(request, this.calls.length);
  }
}

function budget(maxTurns = 10): BudgetTracker {
  return new BudgetTracker({ max_usd: 10, max_turns: maxTurns });
}

const success = (output = "完成"): AgentRunOutcome => ({
  output,
  usage: { inputTokens: 100, outputTokens: 20 },
  turns: 1,
  serializedState: `state:${output}`,
});

describe("SingleAgentLoop", () => {
  it("runs to completion and accounts turns and tokens", async () => {
    const port = new FakeRunPort(async () => success());
    const loop = new SingleAgentLoop({ runner: port, budget: budget(), prompt: "开始" });
    const result = await loop.start();

    expect(result.status).toBe("completed");
    expect(result.output).toBe("完成");
    expect(result.turns).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
    expect(result.serializedState).toBe("state:完成");
    expect(port.calls[0]).toMatchObject({
      prompt: "开始",
      serializedState: undefined,
      maxTurns: 10,
    });
  });

  it("pauses before the first run when requested while idle", async () => {
    const port = new FakeRunPort(async () => success());
    const loop = new SingleAgentLoop({ runner: port, budget: budget(), prompt: "开始" });
    expect(loop.requestPause()).toBe(true);

    const result = await loop.start();

    expect(result.status).toBe("paused");
    expect(result.statePresent).toBe(false);
    expect(port.calls).toHaveLength(0);
  });

  it("pauses at a checkpoint during the run and keeps the serialized state", async () => {
    const control = new AgentControl();
    const port = new FakeRunPort(async (request) => {
      control.requestPause();
      expect(request.control.pauseRequested).toBe(true);
      return success("已暂停");
    });
    const loop = new SingleAgentLoop({
      runner: port,
      budget: budget(),
      prompt: "开始",
      control,
    });

    const result = await loop.start();

    expect(result.status).toBe("paused");
    expect(result.serializedState).toBe("state:已暂停");
    expect(result.statePresent).toBe(true);
    expect(loop.snapshot().status).toBe("paused");
  });

  it("resumes a paused loop from the saved state with the resume prompt", async () => {
    const control = new AgentControl();
    let call = 0;
    const port = new FakeRunPort(async () => {
      call += 1;
      if (call === 1) control.requestPause();
      return success(call === 1 ? "第一阶段" : "完成");
    });
    const loop = new SingleAgentLoop({
      runner: port,
      budget: budget(),
      prompt: "开始",
      control,
    });

    const paused = await loop.start();
    expect(paused.status).toBe("paused");
    expect(port.calls[0]?.signal.aborted).toBe(true);

    const resumed = await loop.resume();

    expect(resumed.status).toBe("completed");
    expect(port.calls).toHaveLength(2);
    expect(port.calls[1]).toMatchObject({
      prompt: DEFAULT_RESUME_PROMPT,
      serializedState: "state:第一阶段",
    });
    expect(port.calls[1]?.control.pauseRequested).toBe(false);
    expect(port.calls[1]?.signal.aborted).toBe(false);
  });

  it("cancels during a run and aborts the in-flight signal", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const port = new FakeRunPort(async () => {
      await gate;
      return success();
    });
    const loop = new SingleAgentLoop({ runner: port, budget: budget(), prompt: "开始" });

    const running = loop.start();
    expect(loop.requestCancel("用户取消")).toBe(true);
    expect(port.calls[0]?.signal.aborted).toBe(true);
    release?.();

    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(loop.snapshot().status).toBe("cancelled");
  });

  it("aborts an in-flight run on pause but reports paused", async () => {
    const port = new FakeRunPort(async (request) => {
      await new Promise<void>((resolve) => {
        request.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      request.signal.throwIfAborted();
      return success();
    });
    const loop = new SingleAgentLoop({ runner: port, budget: budget(), prompt: "开始" });

    const running = loop.start();
    expect(loop.requestPause()).toBe(true);
    expect(port.calls[0]?.signal.aborted).toBe(true);

    const result = await running;
    expect(result.status).toBe("paused");
    expect(loop.snapshot().status).toBe("paused");
  });

  it("maps an aborted run to cancelled", async () => {
    const port = new FakeRunPort(async () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    });
    const loop = new SingleAgentLoop({ runner: port, budget: budget(), prompt: "开始" });

    const result = await loop.start();
    expect(result.status).toBe("cancelled");
  });

  it("reports a run failure as error", async () => {
    const port = new FakeRunPort(async () => {
      throw new Error("模型返回了非法工具调用");
    });
    const loop = new SingleAgentLoop({ runner: port, budget: budget(), prompt: "开始" });
    const result = await loop.start();

    expect(result.status).toBe("error");
    expect(result.error).toEqual({ code: "AGENT_ERROR", message: "模型返回了非法工具调用" });
  });

  it("stops when the turn budget is exhausted", async () => {
    const port = new FakeRunPort(async () => ({ ...success(), turns: 2 }));
    const loop = new SingleAgentLoop({ runner: port, budget: budget(1), prompt: "开始" });
    const result = await loop.start();

    expect(result.status).toBe("error");
    expect(result.error?.message).toContain("最大轮次");
  });

  it("does not call the runner when no turns remain", async () => {
    const tracker = budget(1);
    tracker.recordTurn();
    const port = new FakeRunPort(async () => success());
    const loop = new SingleAgentLoop({ runner: port, budget: tracker, prompt: "开始" });
    const result = await loop.start();

    expect(result.status).toBe("error");
    expect(result.error?.code).toBe("MAX_TURNS");
    expect(port.calls).toHaveLength(0);
  });

  it("only resumes from paused and only starts once at a time", async () => {
    const port = new FakeRunPort(async () => success());
    const loop = new SingleAgentLoop({ runner: port, budget: budget(), prompt: "开始" });
    await expect(loop.resume()).rejects.toThrow(/paused/);
    await loop.start();
    await expect(loop.start()).rejects.toThrow(/已结束/);
  });

  it("emits snapshots through the full lifecycle", async () => {
    const statuses: string[] = [];
    const snapshots: AgentLoopSnapshot[] = [];
    const port = new FakeRunPort(async () => success());
    const loop = new SingleAgentLoop({
      runner: port,
      budget: budget(),
      prompt: "开始",
      onSnapshot: (snapshot) => {
        statuses.push(snapshot.status);
        snapshots.push(snapshot);
      },
    });

    await loop.start();

    expect(statuses).toEqual(["running", "completed"]);
    expect(snapshots[1]?.budget.turns).toBe(1);
  });
});

describe("createPauseAwareFilter", () => {
  const args = () => ({
    modelData: { input: [], instructions: "BASE" },
    agent: {} as never,
    context: undefined,
  });

  it("leaves instructions unchanged while running", async () => {
    const filter = createPauseAwareFilter(new AgentControl());
    const output = await filter(args());
    expect(output.instructions).toBe("BASE");
  });

  it("appends the pause instruction once a pause is requested", async () => {
    const control = new AgentControl();
    const filter = createPauseAwareFilter(control);
    control.requestPause();

    const output = await filter(args());
    expect(output.instructions).toContain("BASE");
    expect(output.instructions).toContain(PAUSE_INSTRUCTION);
  });

  it("composes a base filter and keeps its identity flag", async () => {
    const control = new AgentControl();
    const base = (({ modelData }: { modelData: { input: never[]; instructions: string } }) => ({
      ...modelData,
      instructions: `${modelData.instructions}+GRAPH`,
    })) as never;
    (base as { preserveInputIdentity?: boolean }).preserveInputIdentity = true;

    const filter = createPauseAwareFilter(control, base);
    const output = await filter(args());
    expect(output.instructions).toBe("BASE+GRAPH");
    expect(filter.preserveInputIdentity).toBe(true);
  });
});

describe("SDK wiring", () => {
  class MemoryStore implements GraphToolStore {
    readonly chain = "task-chain";
    readonly agent = "tester";
    private readonly log = new EventLog({ chain: this.chain, agent: this.agent });

    projection() {
      return projectEvents(this.log.getEvents(), { chain: this.chain, agent: this.agent });
    }

    async append() {
      return { revision: 0 };
    }
  }

  it("builds a task agent with the shared prompt and graph tools", () => {
    const agent = createTaskAgent({
      name: "评估任务",
      chain: "task-chain",
      targets: ["https://example.com"],
      mode: "single",
      model: "gpt-4.1",
      store: new MemoryStore(),
    });

    expect(agent.name).toBe("评估任务");
    expect(agent.tools).toHaveLength(6);
    expect(agent.instructions).toContain("task-chain");
  });

  it("adds the cross-chain receipt requirement for subagents", () => {
    const agent = createTaskAgent({
      name: "auth 子任务",
      chain: "root.auth",
      parentChain: "root",
      targets: ["https://example.com"],
      mode: "multi",
      model: "gpt-4.1",
      store: new MemoryStore(),
    });

    expect(agent.instructions).toContain("跨链回执");
    expect(agent.instructions).toContain("`root`");
  });

  it("adds report tools when a report store is provided", () => {
    const agent = createTaskAgent({
      name: "评估任务",
      chain: "task-chain",
      targets: ["https://example.com"],
      mode: "single",
      model: "gpt-4.1",
      store: new MemoryStore(),
      reports: new ReportBook(),
    });

    expect(agent.tools.map((definition) => definition.name)).toEqual([
      "graph_add",
      "graph_update",
      "graph_summary",
      "graph_link",
      "graph_observe",
      "graph_status",
      "create_vulnerability_report",
      "list_vulnerability_reports",
      "get_vulnerability_report",
    ]);
  });

  it("normalizes non-string output from the SDK runner", async () => {
    const agent = createTaskAgent({
      name: "评估任务",
      chain: "task-chain",
      targets: ["https://example.com"],
      mode: "single",
      model: "gpt-4.1",
      store: new MemoryStore(),
    });
    const runner = new SdkAgentRunner(agent, {
      runner: {
        run: async () => ({
          finalOutput: { ok: true },
          state: {
            usage: { inputTokens: 5, outputTokens: 2, requests: 1 },
            toString: () => "serialized",
          },
        }),
      },
    });

    const outcome = await runner.run({
      prompt: "开始",
      serializedState: undefined,
      inputFilter: createPauseAwareFilter(new AgentControl()),
      signal: new AbortController().signal,
      maxTurns: 3,
      control: new AgentControl(),
    });

    expect(outcome).toEqual({
      output: '{"ok":true}',
      usage: { inputTokens: 5, outputTokens: 2 },
      turns: 1,
      serializedState: "serialized",
    });
  });
});
