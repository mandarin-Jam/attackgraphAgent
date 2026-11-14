import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  renderVulnerabilitiesCsv,
  renderVulnerabilitiesJson,
  renderVulnerabilityArtifacts,
  renderVulnerabilityMarkdown,
  sanitizeCsvCell,
  sortVulnerabilities,
  writeVulnerabilityArtifacts,
} from "./render.js";
import { type Vulnerability, VulnerabilityListSchema } from "./vulnerability.js";

function report(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "sql-injection",
    title: "登录接口 SQL 注入",
    description: "用户名被直接拼接进查询。",
    impact: "可读取任意数据。",
    target: "https://example.com",
    technical_analysis: "未使用参数化查询。",
    poc_description: "提交 `' OR 1=1--`。",
    poc_script_code: "curl -s 'https://example.com/login' --data \"username=' OR 1=1--\"",
    remediation_steps: "使用参数化查询。",
    evidence: "返回了管理员记录。",
    assumptions: "数据库为 MySQL。",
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
      availability: "H",
    },
    cvss_score: 9.8,
    severity: "critical",
    endpoint: "/login",
    method: "POST",
    cwe: "CWE-89",
    code_locations: [{ file: "src/auth.ts", line: 10, end_line: 12 }],
    created_at: "2026-11-14T00:00:00.000Z",
    ...overrides,
  };
}

describe("renderVulnerabilityMarkdown", () => {
  it("includes every report field and the CVSS table", () => {
    const markdown = renderVulnerabilityMarkdown(report());

    expect(markdown).toContain("# 登录接口 SQL 注入");
    expect(markdown).toContain("**严重度**: critical");
    expect(markdown).toContain("**CVSS v3.1**: 9.8");
    expect(markdown).toContain("**端点**: `POST /login`");
    expect(markdown).toContain("**CWE**: CWE-89");
    expect(markdown).toContain("## 描述");
    expect(markdown).toContain("## 安全影响");
    expect(markdown).toContain("## 技术分析");
    expect(markdown).toContain("## PoC");
    expect(markdown).toContain("## 证据");
    expect(markdown).toContain("## 修复建议");
    expect(markdown).toContain("## 前提假设");
    expect(markdown).toContain("## 反证");
    expect(markdown).toContain("## 严重度变化条件");
    expect(markdown).toContain("| 攻击向量 (AV) | 网络 (N) |");
    expect(markdown).toContain("| 影响范围 (S) | 不变 (U) |");
    expect(markdown).toContain("`src/auth.ts:10-12`");
    expect(markdown.endsWith("\n")).toBe(true);
  });

  it("marks missing optional content as not provided", () => {
    const markdown = renderVulnerabilityMarkdown(
      report({ assumptions: "", counterevidence: "", severity_change_conditions: "" }),
    );
    expect(markdown).toContain("_未提供_");
    expect(markdown).not.toContain("**CVE**");
  });

  it("uses a longer fence when the PoC contains backticks", () => {
    const markdown = renderVulnerabilityMarkdown(report({ poc_script_code: "echo ```inside```" }));
    expect(markdown).toContain("````\necho ```inside```\n````");
  });
});

describe("renderVulnerabilitiesCsv", () => {
  it("writes a header and escapes commas, quotes, and newlines", () => {
    const csv = renderVulnerabilitiesCsv([report({ title: 'a,b"c', description: "line1\nline2" })]);
    const [header, row] = csv.trimEnd().split("\n");
    expect(header).toBe(
      "id,title,severity,confidence,cvss_score,target,method,endpoint,cwe,cve,fix_effort,created_at",
    );
    expect(row).toContain('"a,b""c"');
  });

  it("neutralizes formula injection", () => {
    expect(sanitizeCsvCell("=cmd|' /C calc'!A0")).toBe("'=cmd|' /C calc'!A0");
    expect(sanitizeCsvCell("+1+1")).toBe("'+1+1");
    expect(sanitizeCsvCell("-2+3")).toBe("'-2+3");
    expect(sanitizeCsvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(sanitizeCsvCell("normal")).toBe("normal");

    const csv = renderVulnerabilitiesCsv([report({ title: "=HYPERLINK(1)" })]);
    expect(csv).toContain("'=HYPERLINK(1)");
  });

  it("sorts by severity by default and preserves input on request", () => {
    const low = report({ id: "low", severity: "low", cvss_score: 2 });
    const critical = report({ id: "crit", severity: "critical", cvss_score: 9.8 });
    const sorted = renderVulnerabilitiesCsv([low, critical]);
    expect(sorted.indexOf("crit")).toBeLessThan(sorted.indexOf("low"));

    const original = renderVulnerabilitiesCsv([low, critical], { sort: false });
    expect(original.indexOf("low")).toBeLessThan(original.indexOf("crit"));
  });
});

describe("renderVulnerabilitiesJson", () => {
  it("emits a schema-valid document with derived ordering", () => {
    const json = renderVulnerabilitiesJson(
      [report({ id: "low", severity: "low", cvss_score: 2 }), report({ id: "crit" })],
      { taskId: "task-1", generatedAt: "2026-11-14T00:00:00.000Z" },
    );
    const parsed = VulnerabilityListSchema.parse(JSON.parse(json));
    expect(parsed.task_id).toBe("task-1");
    expect(parsed.vulnerabilities.map((entry) => entry.id)).toEqual(["crit", "low"]);
    expect(json.endsWith("\n")).toBe(true);
  });
});

describe("sortVulnerabilities", () => {
  it("does not mutate the input", () => {
    const reports = [report({ id: "a", severity: "low" }), report({ id: "b" })];
    const sorted = sortVulnerabilities(reports);
    expect(sorted.map((entry) => entry.id)).toEqual(["b", "a"]);
    expect(reports.map((entry) => entry.id)).toEqual(["a", "b"]);
  });
});

describe("renderVulnerabilityArtifacts", () => {
  it("renders one Markdown file per report plus the two indexes", () => {
    const artifacts = renderVulnerabilityArtifacts([report()], {
      taskId: "task-1",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    expect(artifacts.markdown).toHaveLength(1);
    expect(artifacts.markdown[0]?.filename).toBe("sql-injection.md");
    expect(artifacts.json).toContain('"task_id": "task-1"');
    expect(artifacts.csv).toContain("sql-injection");
  });
});

describe("writeVulnerabilityArtifacts", () => {
  let runDir: string;

  beforeEach(() => {
    runDir = join(
      tmpdir(),
      `attackgraph-rpt4-${process.pid}-${Math.random().toString(16).slice(2)}`,
    );
  });

  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  it("writes all artifacts atomically and prunes stale reports", async () => {
    const vulnDir = join(runDir, "vulnerabilities");
    await mkdir(vulnDir, { recursive: true });
    await writeFile(join(vulnDir, "stale.md"), "old");

    await writeVulnerabilityArtifacts(runDir, [report()], {
      taskId: "task-1",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    const markdown = await readFile(join(vulnDir, "sql-injection.md"), "utf8");
    expect(markdown).toContain("# 登录接口 SQL 注入");
    const json = JSON.parse(await readFile(join(runDir, "vulnerabilities.json"), "utf8"));
    expect(json.vulnerabilities).toHaveLength(1);
    const csv = await readFile(join(runDir, "vulnerabilities.csv"), "utf8");
    expect(csv.split("\n")[0]).toContain("id,title");
    await expect(readFile(join(vulnDir, "stale.md"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("can keep stale reports when pruning is disabled", async () => {
    const vulnDir = join(runDir, "vulnerabilities");
    await mkdir(vulnDir, { recursive: true });
    await writeFile(join(vulnDir, "keep.md"), "old");

    await writeVulnerabilityArtifacts(runDir, [report()], {
      taskId: "task-1",
      generatedAt: "2026-11-14T00:00:00.000Z",
      pruneStale: false,
    });

    expect(await readFile(join(vulnDir, "keep.md"), "utf8")).toBe("old");
  });
});
