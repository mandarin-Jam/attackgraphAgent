import { describe, expect, it } from "vitest";
import { deduplicateVulnerabilities, findDuplicate, vulnerabilityFingerprint } from "./dedupe.js";
import type { Vulnerability } from "./vulnerability.js";

function report(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "sql-injection",
    title: "登录接口 SQL 注入",
    description: "描述",
    impact: "影响",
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
    severity: "critical",
    endpoint: "/login",
    method: "POST",
    cwe: "CWE-89",
    code_locations: [],
    created_at: "2026-11-14T00:00:00.000Z",
    ...overrides,
  };
}

describe("vulnerabilityFingerprint", () => {
  it("normalizes case, trailing slashes, and method", () => {
    const a = vulnerabilityFingerprint(report());
    const b = vulnerabilityFingerprint(
      report({
        id: "other",
        target: "HTTPS://EXAMPLE.COM/",
        endpoint: "/login/",
        method: "POST",
        cwe: "cwe-89",
      }),
    );
    expect(a).toBe(b);
  });

  it("treats different targets, endpoints, or CWEs as distinct", () => {
    const base = vulnerabilityFingerprint(report());
    expect(vulnerabilityFingerprint(report({ target: "https://other.example" }))).not.toBe(base);
    expect(vulnerabilityFingerprint(report({ endpoint: "/admin" }))).not.toBe(base);
    expect(vulnerabilityFingerprint(report({ cwe: "CWE-79" }))).not.toBe(base);
  });

  it("falls back to the normalized title when CWE is absent", () => {
    const a = vulnerabilityFingerprint(report({ cwe: undefined, title: "SQL Injection: Login" }));
    const b = vulnerabilityFingerprint(
      report({ id: "b", cwe: undefined, title: "sql injection login" }),
    );
    expect(a).toBe(b);
  });

  it("keeps non-ASCII titles distinguishable", () => {
    const a = vulnerabilityFingerprint(report({ cwe: undefined, title: "登录接口 SQL 注入" }));
    const b = vulnerabilityFingerprint(report({ cwe: undefined, title: "上传接口任意文件读取" }));
    expect(a).not.toBe(b);
  });
});

describe("deduplicateVulnerabilities", () => {
  it("keeps the first report and reports the dropped duplicate", () => {
    const first = report({ id: "first" });
    const duplicate = report({ id: "duplicate" });
    const other = report({ id: "xss", cwe: "CWE-79", title: "XSS" });

    const result = deduplicateVulnerabilities([first, duplicate, other]);

    expect(result.unique.map((entry) => entry.id)).toEqual(["first", "xss"]);
    expect(result.duplicates).toEqual([{ id: "duplicate", duplicateOf: "first" }]);
  });

  it("is stable for an already unique list", () => {
    const reports = [report({ id: "a" }), report({ id: "b", cwe: "CWE-79" })];
    const result = deduplicateVulnerabilities(reports);
    expect(result.unique).toHaveLength(2);
    expect(result.duplicates).toHaveLength(0);
  });
});

describe("findDuplicate", () => {
  it("finds a match among existing reports", () => {
    const existing = [report({ id: "old" })];
    expect(findDuplicate(report({ id: "new" }), existing)?.id).toBe("old");
    expect(findDuplicate(report({ id: "new", cwe: "CWE-79" }), existing)).toBeUndefined();
  });
});
