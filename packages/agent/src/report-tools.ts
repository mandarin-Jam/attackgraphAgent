import {
  type ReportFilter,
  type ReportStore,
  SeveritySchema,
  VULNERABILITY_ID_PATTERN,
  type Vulnerability,
  VulnerabilityDraftSchema,
} from "@attackgraph/reports";
import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";

/**
 * AGT-7: report tools. The model supplies only the report draft; ids,
 * timestamps, CVSS score, and severity are assigned by the report store.
 */

export const CREATE_REPORT_TOOL = "create_vulnerability_report";
export const LIST_REPORTS_TOOL = "list_vulnerability_reports";
export const GET_REPORT_TOOL = "get_vulnerability_report";

export const ListReportsInputSchema = z.strictObject({
  severity: SeveritySchema.optional(),
  cwe: z.string().max(20).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const GetReportInputSchema = z.strictObject({
  id: z.string().regex(VULNERABILITY_ID_PATTERN, "无效的漏洞 id"),
});

export const CreateReportInputSchema = VulnerabilityDraftSchema;

export interface ReportSummary {
  id: string;
  title: string;
  severity: string;
  cvss_score?: number;
  confidence: number;
  target: string;
  endpoint?: string;
  method?: string;
  cwe?: string;
  cve?: string;
  created_at: string;
}

export interface CreateReportToolResult {
  created: boolean;
  duplicate: boolean;
  report: Vulnerability;
}

export interface ListReportsToolResult {
  total: number;
  reports: ReportSummary[];
}

export type GetReportToolResult =
  | { found: true; report: Vulnerability }
  | { found: false; id: string };

export function summarizeReport(report: Vulnerability): ReportSummary {
  return {
    id: report.id,
    title: report.title,
    severity: report.severity,
    ...(report.cvss_score === undefined ? {} : { cvss_score: report.cvss_score }),
    confidence: report.confidence,
    target: report.target,
    ...(report.endpoint === undefined ? {} : { endpoint: report.endpoint }),
    ...(report.method === undefined ? {} : { method: report.method }),
    ...(report.cwe === undefined ? {} : { cwe: report.cwe }),
    ...(report.cve === undefined ? {} : { cve: report.cve }),
    created_at: report.created_at,
  };
}

export class ReportToolService {
  constructor(private readonly store: ReportStore) {}

  create(input: z.input<typeof CreateReportInputSchema>): CreateReportToolResult {
    const result = this.store.create(input);
    return {
      created: !result.duplicate,
      duplicate: result.duplicate,
      report: result.report,
    };
  }

  list(input: z.input<typeof ListReportsInputSchema> = {}): ListReportsToolResult {
    const parsed = ListReportsInputSchema.parse(input);
    const filter: ReportFilter = {
      ...(parsed.severity === undefined ? {} : { severity: parsed.severity }),
      ...(parsed.cwe === undefined ? {} : { cwe: parsed.cwe }),
      ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
    };
    const reports = this.store.list(filter);
    return { total: reports.length, reports: reports.map(summarizeReport) };
  }

  get(input: z.input<typeof GetReportInputSchema>): GetReportToolResult {
    const parsed = GetReportInputSchema.parse(input);
    const report = this.store.get(parsed.id);
    return report === undefined ? { found: false, id: parsed.id } : { found: true, report };
  }

  tools(): Array<FunctionTool<unknown, ToolInputParameters, unknown>> {
    const json = (value: unknown): string => JSON.stringify(value);
    return [
      tool({
        name: CREATE_REPORT_TOOL,
        description:
          "归档一个已确认漏洞并写入当前任务的漏洞库。仅在具备可复现 PoC 与明确安全影响时创建；同一目标/端点/CWE 的重复发现会返回已有报告。严重度与 CVSS 由服务端根据 cvss_breakdown 计算，无需填写。",
        parameters: CreateReportInputSchema,
        execute: async (input) => json(this.create(input)),
      }),
      tool({
        name: LIST_REPORTS_TOOL,
        description: "列出已归档漏洞，按严重度与 CVSS 排序，可按 severity/cwe 过滤。",
        parameters: ListReportsInputSchema,
        execute: async (input) => json(this.list(input)),
      }),
      tool({
        name: GET_REPORT_TOOL,
        description: "按 id 读取单个漏洞报告的完整内容，包括 PoC、证据与修复建议。",
        parameters: GetReportInputSchema,
        execute: async (input) => json(this.get(input)),
      }),
    ];
  }
}

export function createReportTools(store: ReportStore): FunctionTool[] {
  return new ReportToolService(store).tools();
}
