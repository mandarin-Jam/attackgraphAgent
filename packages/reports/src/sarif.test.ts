import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSarif, renderSarif, SARIF_SCHEMA, toArtifactUri, writeSarif } from "./sarif.js";
import type { Vulnerability } from "./vulnerability.js";

function report(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "sql-injection",
    title: "登录接口 SQL 注入",
    description: "描述",
    impact: "可读取任意数据。",
    target: "https://example.com",
    technical_analysis: "分析",
    poc_description: "PoC",
    poc_script_code: "curl",
    remediation_steps: "修复",
    evidence: "证据",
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
      availability: "H",
    },
    cvss_score: 9.8,
    severity: "critical",
    endpoint: "/login",
    method: "POST",
    cwe: "CWE-89",
    code_locations: [{ file: "src/auth/login.ts", line: 10, end_line: 12, snippet: "query(raw)" }],
    created_at: "2026-11-14T00:00:00.000Z",
    ...overrides,
  };
}

describe("toArtifactUri", () => {
  it("normalizes separators and encodes path segments", () => {
    expect(toArtifactUri("src/auth/login.ts")).toBe("src/auth/login.ts");
    expect(toArtifactUri("src\\my dir\\a#b?.ts")).toBe("src/my%20dir/a%23b%3F.ts");
  });
});

describe("buildSarif", () => {
  it("emits a SARIF 2.1.0 log with rules and results", () => {
    const log = buildSarif([report()], { toolVersion: "1.2.3" });
    expect(log.$schema).toBe(SARIF_SCHEMA);
    expect(log.version).toBe("2.1.0");
    const run = log.runs[0];
    expect(run?.tool.driver.name).toBe("AttackGraph");
    expect(run?.tool.driver.version).toBe("1.2.3");
    expect(run?.tool.driver.rules).toEqual([
      expect.objectContaining({
        id: "CWE-89",
        name: "sql-injection",
        helpUri: "https://cwe.mitre.org/data/definitions/89.html",
        properties: {
          tags: ["security", "critical"],
          severity: "critical",
          "security-severity": "9.8",
        },
      }),
    ]);
    const result = run?.results[0];
    expect(result).toMatchObject({
      ruleId: "CWE-89",
      ruleIndex: 0,
      level: "error",
      message: { text: "登录接口 SQL 注入：可读取任意数据。" },
      partialFingerprints: { attackgraphV1: "sql-injection" },
    });
    expect(result?.locations?.[0]?.physicalLocation).toEqual({
      artifactLocation: { uri: "src/auth/login.ts" },
      region: { startLine: 10, endLine: 12, snippet: { text: "query(raw)" } },
    });
  });

  it("maps severities to SARIF levels", () => {
    const cases: Array<[Vulnerability["severity"], string]> = [
      ["critical", "error"],
      ["high", "error"],
      ["medium", "warning"],
      ["low", "note"],
      ["info", "note"],
    ];
    for (const [severity, level] of cases) {
      const log = buildSarif([report({ severity, id: `v-${severity}` })]);
      expect(log.runs[0]?.results[0]?.level, severity).toBe(level);
    }
  });

  it("deduplicates rules by CWE while keeping both results", () => {
    const log = buildSarif([report({ id: "a" }), report({ id: "b", endpoint: "/register" })]);
    expect(log.runs[0]?.tool.driver.rules).toHaveLength(1);
    expect(log.runs[0]?.results).toHaveLength(2);
    expect(log.runs[0]?.results.map((result) => result.ruleIndex)).toEqual([0, 0]);
  });

  it("uses the report id as the rule when no CWE is present", () => {
    const log = buildSarif([
      report({ id: "custom-finding", cwe: undefined, cve: "CVE-2024-1234" }),
    ]);
    const rule = log.runs[0]?.tool.driver.rules[0];
    expect(rule?.id).toBe("custom-finding");
    expect(rule?.helpUri).toBe("https://www.cve.org/CVERecord?id=CVE-2024-1234");
  });

  it("omits locations for black-box findings", () => {
    const log = buildSarif([report({ code_locations: [] })]);
    expect(log.runs[0]?.results[0]?.locations).toBeUndefined();
  });

  it("sorts results by severity", () => {
    const log = buildSarif([
      report({ id: "low", severity: "low", cvss_score: 2, cwe: "CWE-200" }),
      report({ id: "crit", cwe: "CWE-89" }),
    ]);
    expect(log.runs[0]?.results.map((result) => result.ruleId)).toEqual(["CWE-89", "CWE-200"]);
  });

  it("is deterministic for the same input", () => {
    const first = renderSarif([report()]);
    const second = renderSarif([report()]);
    expect(first).toBe(second);
    expect(first.endsWith("\n")).toBe(true);
  });
});

describe("writeSarif", () => {
  const runDir = join(
    tmpdir(),
    `attackgraph-rpt5-sarif-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );

  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  it("writes report.sarif", async () => {
    const paths = await writeSarif(runDir, [report()]);
    expect(paths.sarif.endsWith("report.sarif")).toBe(true);
    const parsed = JSON.parse(await readFile(paths.sarif, "utf8"));
    expect(parsed.runs[0].results).toHaveLength(1);
  });
});
