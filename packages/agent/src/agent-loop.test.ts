import { EventLog, projectEvents } from "@attackgraph/core";
import { ReportBook } from "@attackgraph/reports";
import { RunState } from "@openai/agents";
import { describe, expect, it, vi } from "vitest";
import type { GraphToolStore } from "./graph-tools.js";
import {
  AgentControl,
  type AgentLoopSnapshot,
  type AgentRunOutcome,
  type AgentRunPort,
  type AgentRunRequest,
  type AgentTurn,
  BUDGET_REPLY_INSTRUCTION,
  createPauseAwareFilter,
  createTaskAgent,
  DEFAULT_CALL_TURNS,
  DEFAULT_RESUME_PROMPT,
  mergeAgentTurns,
  PAUSE_INSTRUCTION,
  SdkAgentRunner,
  SingleAgentLoop,
  summarizeValue,
  TurnCollector,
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

const success = (output = "完成"): AgentRunOutcome => ({
  output,
  serializedState: `state:${output}`,
});

describe("SingleAgentLoop", () => {
  it("runs to completion and stores the output and serialized state", async () => {
    const port = new FakeRunPort(async () => success());
    const loop = new SingleAgentLoop({ runner: port, prompt: "开始" });
    const result = await loop.start();

    expect(result.status).toBe("completed");
    expect(result.output).toBe("完成");
    expect(result.serializedState).toBe("state:完成");
    expect(port.calls[0]).toMatchObject({
      prompt: "开始",
      serializedState: undefined,
      // 一次模型调用有工具预算，耗尽后强制答复，避免无限工具链。
      maxTurns: DEFAULT_CALL_TURNS,
    });
  });

  it("forwards the live activity sink to the run port", async () => {
    const activities: string[] = [];
    const port = new FakeRunPort(async (request) => {
      request.onActivity?.({ kind: "tool_start", tool: "graph_add" });
      return success();
    });
    const loop = new SingleAgentLoop({
      runner: port,
      prompt: "开始",
      onActivity: (activity) => activities.push(activity.kind),
    });

    await loop.start();

    expect(activities).toEqual(["tool_start"]);
  });

  it("reports one structured turn with reasoning, tools and reply", async () => {
    const turns: AgentTurn[] = [];
    const port = new FakeRunPort(async () => ({
      output: "扫描完成",
      serializedState: "state:done",
      turn: {
        thoughts: ["先确认目标端口"],
        toolCalls: [{ name: "shell", inputSummary: '{"cmd":"nmap"}', outputSummary: "22/open" }],
        reply: "扫描完成",
      },
    }));
    const loop = new SingleAgentLoop({
      runner: port,
      prompt: "开始",
      onTurn: (turn) => turns.push(turn),
    });

    await loop.start();

    expect(turns).toHaveLength(1);
    expect(turns[0]).toEqual({
      thoughts: ["先确认目标端口"],
      toolCalls: [{ name: "shell", inputSummary: '{"cmd":"nmap"}', outputSummary: "22/open" }],
      reply: "扫描完成",
    });
  });

  it("merges every call of one execution into a single turn", async () => {
    const turns: AgentTurn[] = [];
    const port = new FakeRunPort(async (_request, call) =>
      call === 1
        ? {
            serializedState: "state:1",
            budgetExhausted: true,
            turn: {
              thoughts: ["先跑工具"],
              toolCalls: [{ name: "shell", inputSummary: "id", outputSummary: "root" }],
              reply: "",
            },
          }
        : {
            output: "已停止工具链",
            serializedState: "state:2",
            turn: { thoughts: [], toolCalls: [], reply: "已停止工具链" },
          },
    );
    const loop = new SingleAgentLoop({
      runner: port,
      prompt: "开始",
      onTurn: (turn) => turns.push(turn),
    });

    await loop.start();

    // 合并后的回合带过程，保持自己的气泡：只有纯答复的收尾才共享运行 turnId。
    expect(turns).toHaveLength(1);
    expect(turns[0]?.thoughts).toEqual(["先跑工具"]);
    expect(turns[0]?.toolCalls.map((call) => call.name)).toEqual(["shell"]);
    expect(turns[0]?.reply).toBe("已停止工具链");
    expect(turns[0]?.turnId).toBeUndefined();
  });

  it("tags an answer-only close with the run's turn id so it folds the run", async () => {
    const turns: AgentTurn[] = [];
    const port = new FakeRunPort(async () => ({
      output: "已完成",
      serializedState: "state:done",
      turn: { thoughts: [], toolCalls: [], reply: "已完成" },
    }));
    const loop = new SingleAgentLoop({
      runner: port,
      prompt: "开始",
      onTurn: (turn) => turns.push(turn),
    });

    await loop.start();

    expect(turns).toHaveLength(1);
    expect(typeof turns[0]?.turnId).toBe("string");
  });

  it("fills the turn reply from the outcome when the port omits it", async () => {
    const turns: AgentTurn[] = [];
    const port = new FakeRunPort(async () => ({
      output: "只有结论",
      serializedState: "state:done",
      turn: { thoughts: ["推理一段"], toolCalls: [], reply: "" },
    }));
    const loop = new SingleAgentLoop({
      runner: port,
      prompt: "开始",
      onTurn: (turn) => turns.push(turn),
    });

    await loop.start();

    expect(turns[0]?.reply).toBe("只有结论");
  });

  it("emits a turn for a tool-only call so the UI can show the process", async () => {
    const turns: AgentTurn[] = [];
    const port = new FakeRunPort(async () => ({
      output: "",
      serializedState: "state:tools",
      turn: {
        thoughts: [],
        toolCalls: [{ name: "graph_add", inputSummary: "{}", outputSummary: "N1" }],
        reply: "",
      },
    }));
    const loop = new SingleAgentLoop({
      runner: port,
      prompt: "开始",
      onTurn: (turn) => turns.push(turn),
    });

    const result = await loop.start();

    expect(result.status).toBe("completed");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.toolCalls).toHaveLength(1);
    expect(turns[0]?.reply).toBe("");
  });

  it("never fails the run when the turn sink throws", async () => {
    const port = new FakeRunPort(async () => ({
      output: "完成",
      serializedState: "state:done",
      turn: { thoughts: ["x"], toolCalls: [], reply: "完成" },
    }));
    const loop = new SingleAgentLoop({
      runner: port,
      prompt: "开始",
      onTurn: () => {
        throw new Error("mailbox full");
      },
    });

    const result = await loop.start();

    expect(result.status).toBe("completed");
    expect(result.output).toBe("完成");
  });

  it("forces a reply when a call burns through its tool budget", async () => {
    const port = new FakeRunPort(async (_request, call) => {
      if (call === 1) return { serializedState: "state:1", budgetExhausted: true };
      return success("已停止工具链，先回答操作者");
    });
    const loop = new SingleAgentLoop({
      runner: port,
      prompt: "开始",
      maxTurnsPerCall: 5,
    });

    const result = await loop.start();

    expect(port.calls).toHaveLength(2);
    expect(port.calls[1]?.prompt).toBe(BUDGET_REPLY_INSTRUCTION);
    expect(result.status).toBe("completed");
    expect(result.output).toBe("已停止工具链，先回答操作者");
  });

  it("pauses before the first run when requested while idle", async () => {
    const port = new FakeRunPort(async () => success());
    const loop = new SingleAgentLoop({ runner: port, prompt: "开始" });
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
    const loop = new SingleAgentLoop({ runner: port, prompt: "开始" });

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
    const loop = new SingleAgentLoop({ runner: port, prompt: "开始" });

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
    const loop = new SingleAgentLoop({ runner: port, prompt: "开始" });

    const result = await loop.start();
    expect(result.status).toBe("cancelled");
  });

  it("reports a run failure as error", async () => {
    const port = new FakeRunPort(async () => {
      throw new Error("模型返回了非法工具调用");
    });
    const loop = new SingleAgentLoop({ runner: port, prompt: "开始" });
    const result = await loop.start();

    expect(result.status).toBe("error");
    expect(result.error).toEqual({ code: "AGENT_ERROR", message: "模型返回了非法工具调用" });
  });

  it("only resumes from paused and only starts once at a time", async () => {
    const port = new FakeRunPort(async () => success());
    const loop = new SingleAgentLoop({ runner: port, prompt: "开始" });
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
      prompt: "开始",
      onSnapshot: (snapshot) => {
        statuses.push(snapshot.status);
        snapshots.push(snapshot);
      },
    });

    await loop.start();

    expect(statuses).toEqual(["running", "completed"]);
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

describe("TurnCollector", () => {
  it("pairs each tool output with the call that produced it", () => {
    const collector = new TurnCollector();
    collector.recordToolStart("shell", { cmd: "whoami" });
    collector.recordToolStart("graph_add", { title: "侦察" });
    collector.recordToolEnd("shell", "root");
    collector.recordToolEnd("graph_add", "N1");

    expect(collector.snapshot("").toolCalls).toEqual([
      { name: "shell", inputSummary: '{"cmd":"whoami"}', outputSummary: "root" },
      { name: "graph_add", inputSummary: '{"title":"侦察"}', outputSummary: "N1" },
    ]);
  });

  it("keeps an orphan output instead of dropping the fact", () => {
    const collector = new TurnCollector();
    collector.recordToolEnd("shell", "orphan");

    expect(collector.snapshot("").toolCalls).toEqual([
      { name: "shell", inputSummary: "", outputSummary: "orphan" },
    ]);
  });

  it("ignores blank reasoning and clips long payloads", () => {
    const collector = new TurnCollector();
    collector.recordThought("   ");
    collector.recordThought("  有效推理  ");
    collector.recordToolStart("shell", "x".repeat(2000));

    const turn = collector.snapshot("  回复  ");
    expect(turn.thoughts).toEqual(["有效推理"]);
    expect(turn.reply).toBe("回复");
    expect(turn.toolCalls[0]?.inputSummary.endsWith("…")).toBe(true);
  });

  it("summarizes structured and primitive inputs", () => {
    expect(summarizeValue({ a: 1 })).toBe('{"a":1}');
    expect(summarizeValue(undefined)).toBe("");
    expect(summarizeValue("  a\n\nb  ")).toBe("a b");
  });
});

describe("mergeAgentTurns", () => {
  it("dedupes thoughts and lets the last non-empty reply win", () => {
    const merged = mergeAgentTurns([
      { thoughts: ["一"], toolCalls: [], reply: "" },
      undefined,
      {
        thoughts: ["一", "二"],
        toolCalls: [{ name: "shell", inputSummary: "", outputSummary: "" }],
        reply: "草稿",
      },
      { thoughts: [], toolCalls: [], reply: "最终" },
    ]);

    expect(merged.thoughts).toEqual(["一", "二"]);
    expect(merged.toolCalls).toHaveLength(1);
    expect(merged.reply).toBe("最终");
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
      model: "gpt-4.1",
      store: new MemoryStore(),
    });

    expect(agent.name).toBe("评估任务");
    expect(agent.tools).toHaveLength(6);
    expect(agent.instructions).toContain("task-chain");
  });

  it("does not require a cross-chain receipt for taskAgents", () => {
    const agent = createTaskAgent({
      name: "auth 子任务",
      chain: "composer.auth",
      composerChain: "composer",
      targets: ["https://example.com"],
      model: "gpt-4.1",
      store: new MemoryStore(),
    });

    expect(agent.instructions).not.toContain("跨链回执");
    expect(agent.instructions).toContain("子 Agent 边界");
  });

  it("adds report tools when a report store is provided", () => {
    const agent = createTaskAgent({
      name: "评估任务",
      chain: "task-chain",
      targets: ["https://example.com"],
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

  it("pins a resumed state's turn budget to the current request", async () => {
    const agent = createTaskAgent({
      name: "评估任务",
      chain: "task-chain",
      targets: ["https://example.com"],
      model: "gpt-4.1",
      store: new MemoryStore(),
    });
    // The runner stages the resume prompt on the restored state; this stub only
    // needs the fields the adapter rewrites.
    const saved = {
      addInput: () => undefined,
      _currentTurn: 2,
      _maxTurns: 1,
    } as unknown as RunState<unknown, never>;
    saved._currentTurn = 2;
    saved._maxTurns = 1;
    const fromString = vi.spyOn(RunState, "fromString").mockResolvedValue(saved);
    try {
      const seen: { maxTurns?: number; budget?: unknown; turn?: unknown } = {};
      const runner = new SdkAgentRunner(agent, {
        runner: {
          run: async (_agent, input, options) => {
            seen.maxTurns = options.maxTurns;
            const state = input as { _maxTurns?: unknown; _currentTurn?: unknown };
            seen.budget = state._maxTurns;
            seen.turn = state._currentTurn;
            return { finalOutput: "完成", state: { toString: () => "next" } };
          },
        },
      });

      await runner.run({
        prompt: "继续",
        serializedState: "saved",
        inputFilter: createPauseAwareFilter(new AgentControl()),
        signal: new AbortController().signal,
        maxTurns: 3,
        control: new AgentControl(),
      });

      expect(seen).toEqual({ maxTurns: 3, budget: 3, turn: 0 });
    } finally {
      fromString.mockRestore();
    }
  });

  it("normalizes non-string output from the SDK runner", async () => {
    const agent = createTaskAgent({
      name: "评估任务",
      chain: "task-chain",
      targets: ["https://example.com"],
      model: "gpt-4.1",
      store: new MemoryStore(),
    });
    const runner = new SdkAgentRunner(agent, {
      runner: {
        run: async () => ({
          finalOutput: { ok: true },
          state: {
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
      serializedState: "serialized",
    });
  });
});
