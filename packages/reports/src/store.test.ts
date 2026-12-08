import { describe, expect, it } from "vitest";
import { ReportBook } from "./store.js";
import type { Vulnerability } from "./vulnerability.js";

function draft(overrides: Record<string, unknown> = {}) {
  return {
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
      availability: "N",
    },
    endpoint: "/login",
    method: "POST",
    cwe: "CWE-89",
    ...overrides,
  };
}

function book() {
  return new ReportBook([], { now: () => new Date("2026-11-14T00:00:00.000Z") });
}

function stored(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "old",
    title: "旧报告",
    description: "描述",
    impact: "影响",
    target: "https://old.example.com",
    technical_analysis: "分析",
    poc_description: "PoC",
    poc_script_code: "curl",
    remediation_steps: "修复",
    evidence: "证据",
    assumptions: "",
    counterevidence: "",
    confidence: 0.5,
    severity_change_conditions: "",
    fix_effort: "low",
    cvss_breakdown: {
      attack_vector: "N",
      attack_complexity: "L",
      privileges_required: "N",
      user_interaction: "N",
      scope: "U",
      confidentiality: "N",
      integrity: "N",
      availability: "N",
    },
    severity: "info",
    code_locations: [],
    created_at: "2026-11-13T00:00:00.000Z",
    ...overrides,
  };
}

describe("ReportBook.create", () => {
  it("assigns id, timestamp, score, and derived severity", () => {
    const result = book().create(draft());

    expect(result.duplicate).toBe(false);
    expect(result.report.id).toBe("sql");
    expect(result.report.created_at).toBe("2026-11-14T00:00:00.000Z");
    expect(result.report.cvss_score).toBe(9.1);
    expect(result.report.severity).toBe("critical");
  });

  it("returns the existing report for a duplicate finding", () => {
    const reports = book();
    const first = reports.create(draft());
    const second = reports.create(draft({ title: "重复上报的 SQL 注入" }));

    expect(second.duplicate).toBe(true);
    expect(second.report.id).toBe(first.report.id);
    expect(reports.all()).toHaveLength(1);
  });

  it("suffixes ids when titles collide but findings differ", () => {
    const reports = book();
    const first = reports.create(draft());
    const second = reports.create(draft({ endpoint: "/register" }));

    expect(first.report.id).toBe("sql");
    expect(second.report.id).toBe("sql-2");
    expect(reports.all()).toHaveLength(2);
  });

  it("emits only newly stored reports to the ingestion hook", () => {
    const saved: Vulnerability[] = [];
    const reports = new ReportBook([], {
      now: () => new Date("2026-11-14T00:00:00.000Z"),
      onCreated: (report) => saved.push(report),
    });

    const first = reports.create(draft());
    reports.create(draft({ title: "重复上报的 SQL 注入" }));
    reports.create(draft({ endpoint: "/register" }));

    expect(saved.map((report) => report.id)).toEqual([first.report.id, "sql-2"]);
  });

  it("rejects invalid drafts and derived fields", () => {
    const reports = book();
    expect(() => reports.create(draft({ title: " " }))).toThrow(/校验失败/);
    expect(() => reports.create(draft({ severity: "low" }))).toThrow(/校验失败/);
    expect(() => reports.create(draft({ cvss_score: 9.8 }))).toThrow(/校验失败/);
    expect(() => reports.create(draft({ id: "explicit" }))).toThrow(/校验失败/);
  });
});

describe("ReportBook.list", () => {
  it("sorts by severity and score", () => {
    const reports = book();
    reports.create(
      draft({
        cwe: "CWE-79",
        title: "XSS",
        cvss_breakdown: { ...draft().cvss_breakdown, user_interaction: "R" },
      }),
    );
    reports.create(draft());
    reports.create(
      draft({
        title: "信息泄露",
        cwe: "CWE-200",
        endpoint: "/debug",
        cvss_breakdown: {
          attack_vector: "N",
          attack_complexity: "L",
          privileges_required: "N",
          user_interaction: "N",
          scope: "U",
          confidentiality: "L",
          integrity: "N",
          availability: "N",
        },
      }),
    );

    expect(reports.list().map((report) => report.title)).toEqual([
      "登录接口 SQL 注入",
      "XSS",
      "信息泄露",
    ]);
  });

  it("filters by severity and CWE and applies a limit", () => {
    const reports = book();
    reports.create(draft());
    reports.create(
      draft({
        title: "XSS",
        cwe: "CWE-79",
        endpoint: "/search",
        cvss_breakdown: {
          attack_vector: "N",
          attack_complexity: "L",
          privileges_required: "N",
          user_interaction: "R",
          scope: "U",
          confidentiality: "L",
          integrity: "L",
          availability: "N",
        },
      }),
    );

    expect(reports.list({ severity: "critical" }).map((report) => report.cwe)).toEqual(["CWE-89"]);
    expect(reports.list({ cwe: "cwe-79" })).toHaveLength(1);
    expect(reports.list({ cwe: "cwe-79" })[0]?.title).toBe("XSS");
    expect(reports.list({ limit: 1 })).toHaveLength(1);
    expect(() => reports.list({ limit: 0 })).toThrow(/limit/);
  });
});

describe("ReportBook.get and hydration", () => {
  it("retrieves reports by id", () => {
    const reports = book();
    const created = reports.create(draft());
    expect(reports.get(created.report.id)).toEqual(created.report);
    expect(reports.get("missing")).toBeUndefined();
  });

  it("hydrates existing reports and rejects duplicate ids", () => {
    const reports = new ReportBook([
      stored(),
      stored({ id: "other", target: "https://b.example" }),
    ]);
    expect(reports.all()).toHaveLength(2);
    expect(() => new ReportBook([stored(), stored()])).toThrow(/id 重复/);
  });

  it("does not treat hydrated reports as duplicates of new drafts", () => {
    const reports = new ReportBook([stored()]);
    const created = reports.create(draft());
    expect(created.duplicate).toBe(false);
  });
});
