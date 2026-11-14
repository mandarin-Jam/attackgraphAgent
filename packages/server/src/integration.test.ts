import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GraphAppendOutcome,
  type GraphToolStore,
  MultiAgentCoordinator,
  type SubAgentExecutionContext,
  type SubAgentExecutor,
} from "@attackgraph/agent";
import type { NewEventInput } from "@attackgraph/core";
import {
  buildTaskSummary,
  ReportBook,
  writeCoverageJson,
  writeSarif,
  writeTaskSummary,
  writeVulnerabilityArtifacts,
} from "@attackgraph/reports";
import { TargetScope } from "@attackgraph/sandbox";
import type { TaskConfigFile } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type StartedHttpServer, startHttpServer } from "./http.js";
import { TaskService } from "./task-service.js";

/**
 * INT-1..6: compose the real service, event store, layout, reports, and
 * multi-agent coordinator. Model calls are intentionally absent.
 */

let root: string;
let service: TaskService;
let started: StartedHttpServer | undefined;
let id = 0;

const config: TaskConfigFile = {
  version: 1,
  task: {
    name: "integration.example",
    targets: ["https://example.com"],
    mode: "multi",
    model: "fake-model",
  },
};

function store(
  events: Awaited<ReturnType<TaskService["eventStore"]>>,
  chain: string,
): GraphToolStore {
  return {
    chain,
    agent: "agent",
    projection: () => events.projectionOf(chain),
    append: async (inputs: readonly NewEventInput[]): Promise<GraphAppendOutcome> => {
      const result = await events.append(chain, inputs);
      return { revision: result.revision, duplicates: result.duplicates };
    },
  };
}

beforeEach(async () => {
  root = join(tmpdir(), `attackgraph-int-${process.pid}-${Math.random().toString(16).slice(2)}`);
  id = 0;
  service = new TaskService({
    runsRoot: root,
    now: () => new Date("2026-11-14T00:00:00.000Z"),
    idFactory: () => `task-${++id}`,
  });
  await service.init();
});

afterEach(async () => {
  if (started !== undefined) {
    started.server.closeAllConnections();
    await started.close();
  }
  started = undefined;
  await service.stop();
  await rm(root, { recursive: true, force: true });
});

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!predicate(text)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`SSE timeout; received: ${JSON.stringify(text)}`);
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error(`SSE timeout: ${text}`)), remaining),
      ),
    ]);
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text;
}

describe("INT-1 service → graph → layout → SSE", () => {
  it("creates a task, resumes it, records events, and serves layout/SVG live", async () => {
    started = await startHttpServer(service, { port: 0 });

    const created = await fetch(`${started.url}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
    });
    const record = (await created.json()) as { id: string; runDir: string };
    expect(record.id).toBe("task-1");

    const resumed = await fetch(`${started.url}/api/tasks/${record.id}/resume`, {
      method: "POST",
    });
    expect(await resumed.json()).toMatchObject({ status: "running" });

    const controller = new AbortController();
    const stream = await fetch(`${started.url}/api/tasks/${record.id}/stream`, {
      signal: controller.signal,
    });
    const reader = stream.body?.getReader();
    expect(reader).toBeDefined();
    if (reader === undefined) return;

    let frames = await readUntil(reader, (text) => text.includes("event: task.status"));
    expect(frames).toContain('"status":"running"');

    const events = await service.eventStore(record.id);
    await events.append("root", [
      { op: "chain.create", data: { title: "Integration root" } },
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "入口" } },
      { op: "node.add", data: { id: "N2", type: "action", status: "running", title: "扫描" } },
      { op: "edge.add", data: { from: "N1", to: "N2" } },
    ]);

    frames = await readUntil(reader, (text) => text.includes("event: graph.revision"));
    expect(frames).toContain('"chain":"root","revision":4');
    await reader.cancel().catch(() => undefined);
    controller.abort();

    const layout = await service.layout(record.id, "root");
    expect(layout.nodes.map((node) => node.id)).toEqual(["N1", "N2"]);
    const svg = await service.svg(record.id, "root", layout.revision);
    expect(svg).toContain('data-id="N1"');
    expect(svg).toContain('data-id="N2"');

    const chains = await service.chains(record.id);
    expect(chains[0]).toMatchObject({ chain: "root", title: "Integration root", nodeCount: 2 });
  });

  it("produces identical layout and SVG for identical projections (INT-5)", async () => {
    const record = await service.createTask(config);
    const events = await service.eventStore(record.id);
    await events.append("root", [
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "A" } },
      { op: "node.add", data: { id: "N2", type: "action", status: "success", title: "B" } },
      { op: "edge.add", data: { from: "N1", to: "N2" } },
    ]);

    const first = await service.layout(record.id, "root");
    const firstSvg = await service.svg(record.id, "root");
    const second = await service.layout(record.id, "root");
    const secondSvg = await service.svg(record.id, "root");

    expect(second).toEqual(first);
    expect(secondSvg).toBe(firstSvg);
    expect(first.fingerprint).toBe(second.fingerprint);
  });
});

describe("INT-2 multi-agent chains and refs", () => {
  it("runs root + two subagents on independent chains and links results", async () => {
    const record = await service.createTask(config);
    const events = await service.eventStore(record.id);
    await events.append("root", [{ op: "chain.create", data: { title: "Root" } }]);

    const executor: SubAgentExecutor = {
      async run(context: SubAgentExecutionContext) {
        await events.append(context.chain, [
          { op: "chain.create", data: { title: context.agent } },
          {
            op: "node.add",
            data: {
              id: "N1",
              type: "observation",
              status: "success",
              title: `${context.agent} 发现`,
            },
          },
        ]);
        return {
          status: "completed",
          output: `${context.agent} 完成`,
          refs: [`${context.chain}/N1`],
        };
      },
    };
    const coordinator = new MultiAgentCoordinator({
      parentStore: store(events, "root"),
      executor,
      maxAgents: 2,
      now: () => new Date("2026-11-14T00:00:00.000Z"),
    });

    const recon = await coordinator.create({ name: "recon", task: "侦察" });
    const web = await coordinator.create({ name: "web", task: "Web 测试" });
    expect(recon.chain).toBe("root.recon");
    expect(web.chain).toBe("root.web");

    const chains = await service.chains(record.id);
    expect(chains.map((chain) => chain.chain)).toEqual(["root", "root.recon", "root.web"]);

    const rootProjection = await service.graph(record.id, "root");
    const communications = rootProjection.nodes.filter((node) => node.type === "communication");
    expect(communications).toHaveLength(2);
    expect(communications.flatMap((node) => node.refs ?? [])).toEqual(
      expect.arrayContaining(["root.recon/N1", "root.web/N1"]),
    );

    const sub = await service.graph(record.id, "root.recon");
    expect(sub.nodes).toHaveLength(1);
    expect(sub.nodes[0]?.title).toBe("recon 发现");
  });
});

describe("INT-3 restart recovery", () => {
  it("pauses running tasks on restart and preserves recorded events", async () => {
    const record = await service.createTask(config);
    await service.resumeTask(record.id);
    const events = await service.eventStore(record.id);
    await events.append("root", [
      {
        op: "node.add",
        data: { id: "N1", type: "observation", status: "success", title: "持久化" },
      },
    ]);

    const restarted = new TaskService({
      runsRoot: root,
      now: () => new Date("2026-11-14T01:00:00.000Z"),
    });
    const records = await restarted.init();
    expect(records[0]).toMatchObject({ id: record.id, status: "paused", pauseReason: "restart" });

    const graph = await restarted.graph(record.id, "root");
    expect(graph.nodes.map((node) => node.id)).toEqual(["N1"]);
    await restarted.stop();
  });
});

describe("INT-4 reports and artifacts", () => {
  const draft = {
    title: "登录接口 SQL 注入",
    description: "登录接口将用户名直接拼接进 SQL 查询。",
    impact: "攻击者可绕过认证并读取数据库内容。",
    target: "https://example.com",
    technical_analysis: "username 参数未参数化。",
    poc_description: "提交恶意 username。",
    poc_script_code: "curl -d \"username=' OR '1'='1\" https://example.com/login",
    remediation_steps: "使用参数化查询。",
    evidence: "返回 302 并设置会话 Cookie。",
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
  };

  it("writes vulnerability, coverage, summary, and SARIF artifacts served by the API", async () => {
    const record = await service.createTask(config);
    const book = new ReportBook([], { now: () => new Date("2026-11-14T00:00:00.000Z") });
    const { report } = book.create(draft);
    expect(report.severity).toBe("critical");

    await writeVulnerabilityArtifacts(record.runDir, book.all(), {
      taskId: record.id,
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    await writeSarif(record.runDir, book.all());
    await writeCoverageJson(record.runDir, {
      task_id: record.id,
      generated_at: "2026-11-14T00:00:00.000Z",
      entries: [
        { surface: "/login", status: "tested", notes: "", needs_follow_up: false, findings: 1 },
      ],
    });
    const summary = buildTaskSummary({
      task: { name: record.name, targets: record.targets },
      vulnerabilities: book.all(),
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    await writeTaskSummary(record.runDir, summary.sections, {
      task: { name: record.name, targets: record.targets },
      generatedAt: "2026-11-14T00:00:00.000Z",
      vulnerabilityCount: book.all().length,
    });

    const reports = await service.reports(record.id);
    expect(reports.summary).toContain("安全评估报告：integration.example");
    expect(reports.summary).toContain("执行摘要");
    expect(reports.vulnerabilities).toHaveLength(1);

    const artifacts = await service.artifacts(record.id);
    expect(artifacts.artifacts.map((artifact) => artifact.kind)).toEqual([
      "summary",
      "vulnerabilities",
      "vulnerabilities_csv",
      "coverage",
      "sarif",
      "vulnerability",
    ]);

    const sarif = JSON.parse(await readFile(join(record.runDir, "report.sarif"), "utf8")) as {
      version: string;
      runs: Array<{ results: unknown[] }>;
    };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0]?.results).toHaveLength(1);
  });
});

describe("INT-6 scope enforcement", () => {
  it("rejects targets outside the task scope", async () => {
    const record = await service.createTask(config);
    const scope = new TargetScope(record.targets);

    expect(scope.allows("https://example.com/login")).toBe(true);
    expect(() => scope.assertAllowed("https://example.net/")).toThrow(/不在任务范围内/);
  });
});
