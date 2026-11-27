import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Vulnerability } from "@attackgraph/reports";
import type { TaskRecord } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultVulnDbPath, ftsMatchQuery, VulnIndex, vulnerabilityUid } from "./vuln-index.js";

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
    chains: ["root"],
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

async function writeTask(runsRoot: string, id: string, reports: Vulnerability[]): Promise<string> {
  const runDir = join(runsRoot, id);
  await mkdir(runDir, { recursive: true });
  await writeFile(
    join(runDir, "vulnerabilities.json"),
    JSON.stringify({
      task_id: id,
      generated_at: "2026-11-14T00:00:00.000Z",
      vulnerabilities: reports,
    }),
    "utf8",
  );
  return runDir;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-vuln-index-"));
  index = new VulnIndex({ dbPath: join(dir, "index.db") });
});

afterEach(async () => {
  index.close();
  await rm(dir, { recursive: true, force: true });
});

describe("defaultVulnDbPath", () => {
  it("honours ATTACKGRAPH_DB_PATH and XDG_DATA_HOME", () => {
    expect(defaultVulnDbPath({ ATTACKGRAPH_DB_PATH: "/tmp/custom.db" }, "/home/u")).toBe(
      resolve("/tmp/custom.db"),
    );
    expect(defaultVulnDbPath({ XDG_DATA_HOME: "/data" }, "/home/u")).toBe(
      join("/data", "attackgraph", "attackgraph.db"),
    );
    expect(defaultVulnDbPath({}, "/home/u")).toBe(
      join("/home/u", ".local", "share", "attackgraph", "attackgraph.db"),
    );
  });
});

describe("VulnIndex", () => {
  it("indexes run directories and supports cross-task queries", async () => {
    const runsRoot = join(dir, "runs");
    const firstDir = await writeTask(runsRoot, "task-a", [
      vulnerability({ id: "V1" }),
      vulnerability({ id: "V2", title: "弱口令", severity: "medium", cvss_score: 5.3 }),
    ]);
    const secondDir = await writeTask(runsRoot, "task-b", [
      vulnerability({ id: "V1", title: "越权读取", severity: "critical", cvss_score: 9.1 }),
    ]);

    const records = new Map([
      [firstDir, taskRecord("task-a", firstDir, "外部评估")],
      [secondDir, taskRecord("task-b", secondDir, "内网评估")],
    ]);
    const indexed = await index.reindexRunsRoot(runsRoot, async (runDir) => {
      const record = records.get(runDir);
      if (record === undefined) throw new Error(`missing ${runDir}`);
      return record;
    });
    expect(indexed).toBe(3);

    const all = index.list();
    expect(all.total).toBe(3);
    expect(all.items.map((item) => item.vulnerability.title)).toEqual([
      "越权读取",
      "SQL 注入",
      "弱口令",
    ]);

    expect(index.list({ severity: "medium" }).total).toBe(1);
    expect(index.list({ runDir: firstDir }).total).toBe(2);
    expect(index.list({ taskId: "task-b" }).items[0]?.taskName).toBe("内网评估");
    expect(index.list({ q: "弱口令" }).total).toBe(1);
    expect(index.list({ q: "不存在的关键字" }).total).toBe(0);

    const stats = index.stats();
    expect(stats.total).toBe(3);
    expect(stats.bySeverity).toMatchObject({ critical: 1, high: 1, medium: 1, low: 0, info: 0 });
    expect(stats.tasks.map((task) => task.vulnerabilityCount).sort()).toEqual([1, 2]);

    expect(index.list({ runsRoot }).total).toBe(3);
    expect(index.list({ runsRoot: join(dir, "other-runs") }).total).toBe(0);
    expect(index.stats(runsRoot).total).toBe(3);
    expect(index.stats(join(dir, "other-runs"))).toMatchObject({ total: 0, tasks: [] });
  });

  it("replaces stale reports and removes deleted run directories", async () => {
    const runsRoot = join(dir, "runs");
    const runDir = await writeTask(runsRoot, "task-a", [vulnerability({ id: "V1" })]);
    const record = taskRecord("task-a", runDir);

    index.replaceTaskVulnerabilities(record, runsRoot, [vulnerability({ id: "V1" })]);
    expect(index.list().total).toBe(1);

    index.replaceTaskVulnerabilities(record, runsRoot, [
      vulnerability({ id: "V2", title: "新漏洞" }),
    ]);
    expect(index.list().total).toBe(1);
    expect(index.list().items[0]?.vulnerability.id).toBe("V2");

    const uid = index.list().items[0]?.uid;
    expect(uid).toBeDefined();
    expect(index.get(uid as string)?.taskId).toBe("task-a");

    index.deleteRunDir(runDir);
    expect(index.list().total).toBe(0);
    expect(index.stats().tasks).toEqual([]);
  });

  it("prunes rows whose run directory disappeared", async () => {
    const runsRoot = join(dir, "runs");
    const runDir = await writeTask(runsRoot, "task-a", [vulnerability()]);
    const record = taskRecord("task-a", runDir);
    index.replaceTaskVulnerabilities(record, runsRoot, [vulnerability()]);

    await rm(runDir, { recursive: true, force: true });
    expect(index.pruneRunsRoot(runsRoot)).toBe(1);
    expect(index.list().total).toBe(0);
  });

  it("keeps the same vulnerability id distinct across working directories", () => {
    expect(vulnerabilityUid("/a/runs/task", "V1")).not.toBe(vulnerabilityUid("/b/runs/task", "V1"));
  });
});

describe("ftsMatchQuery", () => {
  it("quotes terms so FTS operators are literal", () => {
    expect(ftsMatchQuery("  sql  注入 ")).toBe('"sql" AND "注入"');
    expect(ftsMatchQuery('a"b')).toBe('"a""b"');
    expect(ftsMatchQuery("   ")).toBeUndefined();
  });
});
