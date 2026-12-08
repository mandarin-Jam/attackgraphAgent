import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GraphAppendOutcome,
  type GraphToolStore,
  MultiAgentCoordinator,
  type TaskAgentExecutionContext,
  type TaskAgentExecutor,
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
import type { TaskSpec } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TaskEvent, TaskService } from "./task-service.js";
import { VulnIndex } from "./vuln-index.js";

/**
 * INT-1..6: compose the real service, event store, layout, reports, and
 * multi-agent coordinator. Model calls are intentionally absent.
 */

let root: string;
let service: TaskService;
let vulnIndex: VulnIndex;
let id = 0;

const config: TaskSpec = {
  name: "integration.example",
  targets: ["https://example.com"],
  model: "fake-model",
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
  vulnIndex = new VulnIndex({ dbPath: join(root, "index.db") });
  service = new TaskService({
    runsRoot: root,
    now: () => new Date("2026-11-14T00:00:00.000Z"),
    idFactory: () => `task-${++id}`,
    vulnIndex,
  });
  await service.init();
});

afterEach(async () => {
  await service.stop();
  vulnIndex.close();
  await rm(root, { recursive: true, force: true });
});

describe("INT-1 service → graph → layout → events", () => {
  it("creates and starts a task, records events, and serves layout/SVG live", async () => {
    const record = await service.createTask(config);
    const started = await service.startTask(record.id);
    expect(started.id).toBe("task-1");
    expect(started.status).toBe("running");

    // 事件总线直接产出结构化事件，无需任何传输层。
    const received: TaskEvent[] = [];
    const off = service.hub.subscribe(record.id, {
      write: (event) => {
        received.push(event);
        return true;
      },
    });
    received.push(service.taskStatusFrame(record.id));
    expect(received.at(-1)).toMatchObject({
      event: "task.status",
      payload: { id: "task-1", status: "running" },
    });

    const events = await service.eventStore(record.id);
    await events.append("composer", [
      { op: "chain.create", data: { title: "Integration composer" } },
      { op: "node.add", data: { id: "N1", type: "fact", status: "success", title: "入口" } },
      { op: "node.add", data: { id: "N2", type: "action", status: "running", title: "扫描" } },
      { op: "edge.add", data: { from: "N1", to: "N2" } },
    ]);

    expect(received).toContainEqual({
      event: "graph.revision",
      payload: { chain: "composer", revision: 4 },
    });
    off();

    const layout = await service.layout(record.id, "composer");
    expect(layout.nodes.map((node) => node.id)).toEqual(["N1", "N2"]);
    const svg = await service.svg(record.id, "composer", layout.revision);
    expect(svg).toContain('data-id="N1"');
    expect(svg).toContain('data-id="N2"');

    const chains = await service.chains(record.id);
    expect(chains[0]).toMatchObject({
      chain: "composer",
      title: "Integration composer",
      nodeCount: 2,
    });
  });

  it("produces identical layout and SVG for identical projections (INT-5)", async () => {
    const record = await service.createTask(config);
    const events = await service.eventStore(record.id);
    await events.append("composer", [
      { op: "node.add", data: { id: "N1", type: "fact", status: "success", title: "A" } },
      { op: "node.add", data: { id: "N2", type: "action", status: "success", title: "B" } },
      { op: "edge.add", data: { from: "N1", to: "N2" } },
    ]);

    const first = await service.layout(record.id, "composer");
    const firstSvg = await service.svg(record.id, "composer");
    const second = await service.layout(record.id, "composer");
    const secondSvg = await service.svg(record.id, "composer");

    expect(second).toEqual(first);
    expect(secondSvg).toBe(firstSvg);
    expect(first.fingerprint).toBe(second.fingerprint);
  });
});

describe("INT-2 multi-agent chains and refs", () => {
  it("runs composer + two taskAgents on independent chains and links results", async () => {
    const record = await service.createTask(config);
    const events = await service.eventStore(record.id);
    await events.append("composer", [{ op: "chain.create", data: { title: "Composer" } }]);

    const executor: TaskAgentExecutor = {
      async run(context: TaskAgentExecutionContext) {
        await events.append(context.chain, [
          { op: "chain.create", data: { title: context.agent } },
          {
            op: "node.add",
            data: {
              id: "N1",
              type: "fact",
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
      parentStore: store(events, "composer"),
      executor,
      now: () => new Date("2026-11-14T00:00:00.000Z"),
    });

    const recon = await coordinator.create({ name: "recon", task: "侦察" });
    const web = await coordinator.create({ name: "web", task: "Web 测试" });
    expect(recon.chain).toBe("composer.recon");
    expect(web.chain).toBe("composer.web");

    const chains = await service.chains(record.id);
    expect(chains.map((chain) => chain.chain)).toEqual([
      "composer",
      "composer.recon",
      "composer.web",
    ]);

    const rootProjection = await service.graph(record.id, "composer");
    const communications = rootProjection.nodes.filter((node) => node.type === "communication");
    expect(communications).toHaveLength(2);
    expect(communications.flatMap((node) => node.refs ?? [])).toEqual(
      expect.arrayContaining(["composer.recon/N1", "composer.web/N1"]),
    );

    const sub = await service.graph(record.id, "composer.recon");
    expect(sub.nodes).toHaveLength(1);
    expect(sub.nodes[0]?.title).toBe("recon 发现");
  });
});

describe("INT-3 restart recovery", () => {
  it("pauses running tasks on restart and preserves recorded events", async () => {
    const record = await service.createTask(config);
    await service.resumeTask(record.id);
    const events = await service.eventStore(record.id);
    await events.append("composer", [
      {
        op: "node.add",
        data: { id: "N1", type: "fact", status: "success", title: "持久化" },
      },
    ]);

    const restarted = new TaskService({
      runsRoot: root,
      now: () => new Date("2026-11-14T01:00:00.000Z"),
    });
    const records = await restarted.init();
    expect(records[0]).toMatchObject({ id: record.id, status: "paused", pauseReason: "restart" });

    const graph = await restarted.graph(record.id, "composer");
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
    vulnIndex.ingestVulnerability(record.id, report);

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
