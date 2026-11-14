import { ReportBook } from "@attackgraph/reports";
import { describe, expect, it } from "vitest";
import {
  CREATE_REPORT_TOOL,
  CreateReportInputSchema,
  GET_REPORT_TOOL,
  LIST_REPORTS_TOOL,
  ReportToolService,
  summarizeReport,
} from "./report-tools.js";

type CreateInput = Parameters<ReportToolService["create"]>[0];

function draft(overrides: Record<string, unknown> = {}): CreateInput {
  return {
    title: "登录接口 SQL 注入",
    description: "描述",
    impact: "攻击者可读取任意数据。",
    target: "https://example.com",
    technical_analysis: "分析",
    poc_description: "PoC",
    poc_script_code: "curl",
    remediation_steps: "参数化查询",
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
  } as CreateInput;
}

function setup() {
  const book = new ReportBook([], { now: () => new Date("2026-11-14T00:00:00.000Z") });
  return { book, service: new ReportToolService(book) };
}

describe("create_vulnerability_report", () => {
  it("creates a scored report and reports the duplicate flag", () => {
    const { service } = setup();
    const first = service.create(draft());
    expect(first.created).toBe(true);
    expect(first.duplicate).toBe(false);
    expect(first.report.severity).toBe("critical");
    expect(first.report.cvss_score).toBe(9.1);

    const again = service.create(draft({ title: "同一条 SQL 注入" }));
    expect(again.created).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(again.report.id).toBe(first.report.id);
  });

  it("rejects model-supplied severity or score", () => {
    const { service } = setup();
    expect(() => service.create(draft({ severity: "critical" }))).toThrow(/校验失败/);
    expect(() => service.create(draft({ cvss_score: 9.8 }))).toThrow(/校验失败/);
    expect(CreateReportInputSchema.safeParse(draft({ severity: "low" })).success).toBe(false);
  });
});

describe("list_vulnerability_reports", () => {
  it("returns summaries sorted by severity with optional filters", () => {
    const { service } = setup();
    service.create(draft());
    service.create(
      draft({
        title: "搜索页 XSS",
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

    const all = service.list();
    expect(all.total).toBe(2);
    expect(all.reports.map((report) => report.title)).toEqual(["登录接口 SQL 注入", "搜索页 XSS"]);
    expect(all.reports[0]).toEqual(
      expect.objectContaining({ severity: "critical", cvss_score: 9.1, cwe: "CWE-89" }),
    );

    expect(service.list({ severity: "critical" }).total).toBe(1);
    expect(service.list({ cwe: "cwe-79" }).reports[0]?.title).toBe("搜索页 XSS");
    expect(service.list({ limit: 1 }).reports).toHaveLength(1);
  });

  it("defaults to an empty list", () => {
    const { service } = setup();
    expect(service.list()).toEqual({ total: 0, reports: [] });
  });
});

describe("get_vulnerability_report", () => {
  it("returns the full report or a not-found marker", () => {
    const { service } = setup();
    const created = service.create(draft());

    const found = service.get({ id: created.report.id });
    expect(found.found).toBe(true);
    if (found.found) expect(found.report.poc_script_code).toBe("curl");

    expect(service.get({ id: "missing" })).toEqual({ found: false, id: "missing" });
  });

  it("rejects malformed ids", () => {
    const { service } = setup();
    expect(() => service.get({ id: "../escape" })).toThrow();
  });
});

describe("report tool definitions", () => {
  it("exposes the three report tools", () => {
    const { service } = setup();
    expect(service.tools().map((definition) => definition.name)).toEqual([
      CREATE_REPORT_TOOL,
      LIST_REPORTS_TOOL,
      GET_REPORT_TOOL,
    ]);
  });
});

describe("summarizeReport", () => {
  it("omits optional fields that are absent", () => {
    const { service } = setup();
    const created = service.create(
      draft({ endpoint: undefined, method: undefined, cve: undefined }),
    );
    const summary = summarizeReport(created.report);
    expect(summary).not.toHaveProperty("endpoint");
    expect(summary).not.toHaveProperty("method");
    expect(summary).not.toHaveProperty("cve");
  });
});
