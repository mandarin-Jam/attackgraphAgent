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
  BudgetTracker,
  createTaskAgent,
  type GraphToolStore,
  SdkAgentRunner,
  SingleAgentLoop,
} from "./index.js";

/**
 * AGT-8: drive the real `@openai/agents` Runner through a scripted fake model.
 * No network access or API key is involved; every model turn is deterministic.
 */

class MemoryGraphStore implements GraphToolStore {
  readonly chain = "task-chain";
  readonly agent = "tester";
  private readonly log = new EventLog({ chain: this.chain, agent: this.agent });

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

  getStreamedResponse(): AsyncIterable<never> {
    throw new Error("streaming is not used by this scenario");
  }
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
  const provider: ModelProvider = { getModel: () => model };
  const agent = createTaskAgent({
    name: "评估任务",
    chain: graph.chain,
    targets: ["https://example.com"],
    mode: "single",
    model: "fake-model",
    store: graph,
    reports,
  });
  const runner = new SdkAgentRunner(agent, { modelProvider: provider, tracingDisabled: true });
  const loop = new SingleAgentLoop({
    runner,
    budget: new BudgetTracker({ max_usd: 1, max_turns: 10 }),
    prompt: "开始评估",
  });
  return { graph, reports, model, loop };
}

describe("fake-model integration (AGT-8)", () => {
  it("runs graph and report tools end to end without a real API call", async () => {
    const { graph, reports, model, loop } = setup([
      {
        calls: [
          {
            name: "graph_add",
            args: {
              nodes: [
                {
                  type: "observation",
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
    expect(result.turns).toBe(5);
    expect(result.usage).toEqual({ inputTokens: 500, outputTokens: 100 });

    const projection = graph.projection();
    expect(projection.nodes.map((node) => node.type)).toEqual(["observation", "report"]);
    expect(projection.edges).toHaveLength(1);
    expect(projection.edges[0]).toMatchObject({ from: "N1", to: "N2" });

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
