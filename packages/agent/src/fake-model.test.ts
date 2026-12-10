import { EventLog, type NewEventInput, projectEvents } from "@attackgraph/core";
import { ReportBook } from "@attackgraph/reports";
import {
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  Usage,
} from "@openai/agents";
import { describe, expect, it } from "vitest";
import {
  createCreateAgentTool,
  createTaskAgent,
  type GraphToolStore,
  LoopTaskAgentExecutor,
  MultiAgentCoordinator,
  SdkAgentRunner,
  SingleAgentLoop,
} from "./index.js";

/**
 * AGT-8: drive the real `@openai/agents` Runner through a scripted fake model.
 * No network access or API key is involved; every model turn is deterministic.
 */

class MemoryGraphStore implements GraphToolStore {
  readonly chain: string;
  readonly agent: string;
  private readonly log: EventLog;

  constructor(chain = "task-chain", agent = "tester") {
    this.chain = chain;
    this.agent = agent;
    this.log = new EventLog({ chain, agent });
  }

  projection() {
    return projectEvents(this.log.getEvents(), { chain: this.chain, agent: this.agent });
  }

  async append(inputs: readonly NewEventInput[]) {
    const result = this.log.append(inputs);
    return { revision: result.revision, duplicates: result.duplicates };
  }
}

type Step = { calls: Array<{ name: string; args: Record<string, unknown> }> } | { text: string };

class ScriptedModel implements Model {
  readonly requests: ModelRequest[] = [];
  private cursor = 0;

  constructor(private readonly steps: readonly Step[]) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const step = this.steps[this.cursor];
    this.cursor += 1;
    if (step === undefined) throw new Error("fake model script exhausted");

    const usage = new Usage({
      requests: 1,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    });
    if ("text" in step) {
      return {
        usage,
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: step.text }],
          },
        ],
      };
    }
    return {
      usage,
      output: step.calls.map((call, index) => ({
        type: "function_call" as const,
        callId: `call-${this.cursor}-${index}`,
        name: call.name,
        arguments: JSON.stringify(call.args),
      })),
    };
  }

  /**
   * The runner streams internally; replay the scripted step as protocol events
   * so the same script drives both paths.
   */
  // @ts-expect-error the scripted protocol events only satisfy the shape at runtime.
  async *getStreamedResponse(
    request: ModelRequest,
  ): AsyncIterable<{ type: string; [key: string]: unknown }> {
    const response = await this.getResponse(request);
    const called = calledProbe(response.output);
    // Drive the real Chat Completions protocol: the SDK builds tool calls from
    // delta chunks, never from the final body.
    const chunks: unknown[] = [];
    for (const item of response.output) {
      if (item.type === "message" && typeof item.content !== "string") {
        const text = item.content
          .map((part: { type: string; text?: string }) =>
            part.type === "output_text" ? (part.text ?? "") : "",
          )
          .join("");
        if (text.length > 0) chunks.push({ choices: [{ index: 0, delta: { content: text } }] });
      }
      if (item.type === "function_call") {
        chunks.push({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: chunks.length,
                    id: item.callId,
                    type: "function",
                    function: { name: item.name, arguments: item.arguments },
                  },
                ],
              },
            },
          ],
        });
      }
    }
    chunks.push({
      choices: [{ index: 0, delta: {}, finish_reason: called ? "tool_calls" : "stop" }],
    });
    for (const chunk of chunks) yield { type: "model", event: chunk };
    yield {
      type: "response_done",
      response: {
        id: `resp-${this.requests.length}`,
        usage: response.usage,
        output: response.output.map((item) =>
          item.type === "message" ? { ...item, status: "completed" } : item,
        ),
        choices: [{ index: 0, finish_reason: called ? "tool_calls" : "stop" }],
      },
    };
  }
}

function calledProbe(output: readonly object[]): boolean {
  return output.some((item) => (item as { type?: string }).type === "function_call");
}

function draft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "登录接口 SQL 注入",
    description: "登录接口将用户名直接拼接进 SQL 查询，存在注入。",
    impact: "攻击者可绕过认证并读取任意数据库内容。",
    target: "https://example.com",
    technical_analysis: "username 参数未参数化，构造 `' OR '1'='1` 即可认证绕过。",
    poc_description: "向 /login 提交恶意 username。",
    poc_script_code: "curl -d \"username=' OR '1'='1&password=x\" https://example.com/login",
    remediation_steps: "使用参数化查询，并对输入做白名单校验。",
    evidence: "响应状态码 302 且返回 Set-Cookie: session=...",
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
    ...overrides,
  };
}

function setup(steps: readonly Step[]) {
  const graph = new MemoryGraphStore();
  const reports = new ReportBook([], { now: () => new Date("2026-11-14T00:00:00.000Z") });
  const model = new ScriptedModel(steps);
  const provider: ModelProvider = { getModel: () => model as unknown as Model };
  const agent = createTaskAgent({
    name: "评估任务",
    chain: graph.chain,
    targets: ["https://example.com"],
    model: "fake-model",
    store: graph,
    reports,
  });
  const runner = new SdkAgentRunner(agent, { modelProvider: provider, tracingDisabled: true });
  const loop = new SingleAgentLoop({
    runner,
    prompt: "开始评估",
  });
  return { graph, reports, model, loop };
}

describe("fake-model integration (AGT-8)", () => {
  it("runs a composer and a generic task agent on independent chains", async () => {
    const composerStore = new MemoryGraphStore("composer", "composer");
    const stores = new Map<string, MemoryGraphStore>([["composer", composerStore]]);
    const model = new ScriptedModel([
      {
        calls: [
          {
            name: "create_agent",
            args: { name: "recon", task: "确认目标是否开放 443" },
          },
        ],
      },
      {
        calls: [
          {
            name: "graph_add",
            args: {
              nodes: [
                {
                  type: "fact",
                  status: "success",
                  title: "443 开放",
                  lines: ["nmap"],
                },
              ],
            },
          },
        ],
      },
      { text: "子任务完成" },
      {
        calls: [
          {
            name: "graph_add",
            args: {
              nodes: [
                {
                  type: "fact",
                  status: "success",
                  title: "父任务收到结果",
                  lines: ["443"],
                },
              ],
            },
          },
        ],
      },
      { text: "主任务完成" },
    ]);
    const provider: ModelProvider = { getModel: () => model as unknown as Model };
    const executor = new LoopTaskAgentExecutor({
      task: { targets: ["https://example.com"] },
      model: "fake-model",
      modelProvider: provider,
      storeFor: (context) => {
        const store = new MemoryGraphStore(context.chain, context.agent);
        stores.set(context.chain, store);
        return store;
      },
    });
    const coordinator = new MultiAgentCoordinator({ parentStore: composerStore, executor });
    const rootAgent = createTaskAgent({
      name: "composer",
      chain: composerStore.chain,
      targets: ["https://example.com"],
      model: "fake-model",
      store: composerStore,
      skillCatalog: [],
      extraTools: [createCreateAgentTool(coordinator)],
    });
    const loop = new SingleAgentLoop({
      runner: new SdkAgentRunner(rootAgent, { modelProvider: provider, tracingDisabled: true }),
      prompt: "开始评估",
      projection: () => composerStore.projection(),
    });

    const result = await loop.start();

    expect(result.status).toBe("completed");
    // 跨链回执已移除：task agent 链只保留自身产物（无自动 communication 节点）。
    expect(
      stores
        .get("composer.recon")
        ?.projection()
        .nodes.map((node) => node.type),
    ).toEqual(["fact"]);
    // 父链由 create_agent 写入一条指向子链的 communication 结果节点（UI 跳转依据）。
    expect(composerStore.projection().nodes.map((node) => node.type)).toEqual([
      "communication",
      "fact",
    ]);
    expect(composerStore.projection().nodes[0]?.refs).toEqual(["composer.recon"]);
    expect(JSON.stringify(model.requests)).toContain("子任务完成");
  });

  it("runs graph and report tools end to end without a real API call", async () => {
    const { graph, reports, model, loop } = setup([
      {
        calls: [
          {
            name: "graph_add",
            args: {
              nodes: [
                {
                  type: "fact",
                  status: "success",
                  title: "发现登录接口",
                  lines: ["POST /login 接受 username/password"],
                },
              ],
            },
          },
        ],
      },
      { calls: [{ name: "create_vulnerability_report", args: draft() }] },
      {
        calls: [
          { name: "list_vulnerability_reports", args: { severity: "critical" } },
          { name: "get_vulnerability_report", args: { id: "sql" } },
        ],
      },
      {
        calls: [
          {
            name: "graph_summary",
            args: { title: "评估完成", lines: ["确认 1 个高危 SQL 注入"] },
          },
        ],
      },
      { text: "评估完成：已记录 1 个漏洞。" },
    ]);

    const result = await loop.start();

    expect(result.status).toBe("completed");
    expect(result.output).toBe("评估完成：已记录 1 个漏洞。");

    const projection = graph.projection();
    expect(projection.nodes.map((node) => node.type)).toEqual(["fact", "milestone"]);
    expect(projection.edges).toHaveLength(1);
    expect(projection.edges[0]).toMatchObject({ from: "F1", to: "M1" });

    const stored = reports.all();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      id: "sql",
      severity: "critical",
      cvss_score: 9.1,
      endpoint: "/login",
      method: "POST",
      cwe: "CWE-89",
      created_at: "2026-11-14T00:00:00.000Z",
    });

    // The model observed the real tool results on the next request.
    const transcript = JSON.stringify(model.requests);
    const unescaped = transcript.replaceAll('\\"', '"');
    expect(transcript).toContain("登录接口 SQL 注入");
    expect(unescaped).toContain('"severity":"critical"');
    expect(unescaped).toContain('"found":true');
    expect(model.requests).toHaveLength(5);
  });

  it("returns the existing report when the model repeats a finding", async () => {
    const { reports, model, loop } = setup([
      { calls: [{ name: "create_vulnerability_report", args: draft() }] },
      {
        calls: [
          {
            name: "create_vulnerability_report",
            args: draft({ title: "重复上报：登录注入" }),
          },
        ],
      },
      { text: "已完成。" },
    ]);

    const result = await loop.start();

    expect(result.status).toBe("completed");
    expect(reports.all()).toHaveLength(1);
    expect(JSON.stringify(model.requests).replaceAll('\\"', '"')).toContain('"duplicate":true');
  });
});
