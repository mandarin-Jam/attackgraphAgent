import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Vulnerability } from "@attackgraph/reports";
import type { TaskRecord } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ftsMatchQuery, VulnIndex, vulnerabilityUid } from "./vuln-index.js";

let dir: string;
let index: VulnIndex;

function taskRecord(id: string, runDir: string, name = id): TaskRecord {
  return {
    id,
    name,
    targets: ["https://example.com"],
    model: "fake-model",
    status: "completed",
    createdAt: "2026-11-14T00:00:00.000Z",
    runDir,
    chains: ["composer"],
  };
}

function vulnerability(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "V1",
    title: "SQL 注入",
    description: "登录接口存在注入",
    impact: "可读取数据库",
    target: "https://example.com",
    technical_analysis: "拼接 SQL",
    poc_description: "提交单引号",
    poc_script_code: "' OR 1=1 --",
    remediation_steps: "使用参数化查询",
    evidence: "HTTP 500",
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
    cvss_score: 9.8,
    severity: "high",
    created_at: "2026-11-14T00:00:00.000Z",
    code_locations: [],
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-vuln-index-"));
  index = new VulnIndex({ dbPath: join(dir, "index.db") });
});

afterEach(async () => {
  index.close();
  await rm(dir, { recursive: true, force: true });
});

describe("VulnIndex", () => {
  it("stores tasks and vulnerabilities keyed by task id", () => {
    const first = taskRecord("task-a", join(dir, "runs", "task-a"), "外部评估");
    const second = taskRecord("task-b", join(dir, "runs", "task-b"), "内网评估");
    const empty = taskRecord("task-c", join(dir, "runs", "task-c"), "空任务");
    index.createTask(first);
    index.createTask(second);
    index.createTask(empty);

    index.ingestVulnerability("task-a", vulnerability({ id: "V1" }));
    index.ingestVulnerability(
      "task-a",
      vulnerability({ id: "V2", title: "弱口令", severity: "medium", cvss_score: 5.3 }),
    );
    index.ingestVulnerability(
      "task-b",
      vulnerability({ id: "V1", title: "越权读取", severity: "critical", cvss_score: 9.1 }),
    );

    const all = index.list();
    expect(all.total).toBe(3);
    expect(all.items.map((item) => item.vulnerability.title)).toEqual([
      "越权读取",
      "SQL 注入",
      "弱口令",
    ]);

    expect(index.list({ severity: "medium" }).total).toBe(1);
    expect(index.list({ taskId: "task-a" }).total).toBe(2);
    expect(index.list({ taskId: "task-b" }).items[0]?.taskName).toBe("内网评估");
    expect(index.list({ q: "弱口令" }).total).toBe(1);
    expect(index.list({ q: "不存在的关键字" }).total).toBe(0);

    const stats = index.stats();
    expect(stats.total).toBe(3);
    expect(stats.bySeverity).toMatchObject({ critical: 1, high: 1, medium: 1, low: 0, info: 0 });
    expect(stats.tasks.map((task) => [task.taskId, task.vulnerabilityCount])).toEqual([
      ["task-a", 2],
      ["task-b", 1],
      ["task-c", 0],
    ]);
  });

  it("deletes a task's vulnerabilities with the task row", () => {
    index.createTask(taskRecord("task-a", join(dir, "runs", "task-a")));
    index.ingestVulnerability("task-a", vulnerability({ id: "V1" }));
    index.ingestVulnerability("task-a", vulnerability({ id: "V2" }));
    expect(index.list().total).toBe(2);

    index.deleteTask("task-a");
    expect(index.list().total).toBe(0);
    expect(index.stats()).toMatchObject({ total: 0, tasks: [] });
  });

  it("updates an existing vulnerability in place", () => {
    index.createTask(taskRecord("task-a", join(dir, "runs", "task-a")));
    index.ingestVulnerability("task-a", vulnerability({ id: "V1" }));
    index.ingestVulnerability("task-a", vulnerability({ id: "V1", title: "新标题" }));

    expect(index.list().total).toBe(1);
    expect(index.list().items[0]?.vulnerability.title).toBe("新标题");
    expect(index.list({ q: "新标题" }).total).toBe(1);
    expect(index.list({ q: "SQL 注入" }).total).toBe(0);
  });

  it("keeps the same vulnerability id distinct across tasks", () => {
    index.createTask(taskRecord("task-a", join(dir, "runs", "task-a")));
    index.createTask(taskRecord("task-b", join(dir, "runs", "task-b")));
    index.ingestVulnerability("task-a", vulnerability({ id: "V1" }));
    index.ingestVulnerability("task-b", vulnerability({ id: "V1", title: "越权读取" }));

    expect(vulnerabilityUid("task-a", "V1")).not.toBe(vulnerabilityUid("task-b", "V1"));
    expect(index.list().total).toBe(2);
    expect(index.reportsForTask("task-b")).toHaveLength(1);
  });

  it("recreates an incompatible legacy schema", () => {
    const dbPath = join(dir, "legacy.db");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE indexed_tasks (
        run_dir TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        runs_root TEXT NOT NULL,
        name TEXT NOT NULL,
        targets_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );
      CREATE TABLE vulnerabilities (
        uid TEXT PRIMARY KEY,
        run_dir TEXT NOT NULL,
        task_id TEXT NOT NULL,
        runs_root TEXT NOT NULL,
        vuln_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        severity TEXT NOT NULL,
        confidence REAL NOT NULL,
        cvss_score REAL,
        target TEXT NOT NULL,
        endpoint TEXT,
        method TEXT,
        cwe TEXT,
        cve TEXT,
        node_id TEXT,
        created_at TEXT NOT NULL,
        report_json TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE vulnerabilities_fts USING fts5(uid UNINDEXED, title, description);
      INSERT INTO indexed_tasks
        (run_dir, task_id, runs_root, name, targets_json, created_at, indexed_at)
      VALUES ('/runs/task-a', 'task-a', '/runs', '旧任务', '[]', '2026-11-14', '2026-11-14');
    `);
    legacy.close();

    const reset = new VulnIndex({ dbPath });
    try {
      expect(reset.list().total).toBe(0);
      reset.createTask(taskRecord("task-b", join(dir, "runs", "task-b")));
      reset.ingestVulnerability("task-b", vulnerability({ id: "V1" }));
      expect(reset.list().total).toBe(1);
    } finally {
      reset.close();
    }

    const check = new DatabaseSync(dbPath);
    try {
      expect(
        check.prepare("SELECT name FROM sqlite_master WHERE name = 'indexed_tasks'").all(),
      ).toHaveLength(0);
    } finally {
      check.close();
    }
  });
});

describe("ftsMatchQuery", () => {
  it("quotes terms so FTS operators are literal", () => {
    expect(ftsMatchQuery("  sql  注入 ")).toBe('"sql" AND "注入"');
    expect(ftsMatchQuery('a"b')).toBe('"a""b"');
    expect(ftsMatchQuery("   ")).toBeUndefined();
  });
});
