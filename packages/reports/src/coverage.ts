import { AttackgraphError, formatZodError } from "@attackgraph/shared";
import { z } from "zod";
import { type TaskRunPaths, taskRunPaths, writeTextAtomic } from "./artifacts.js";

/**
 * RPT-5: test-surface coverage (`coverage.json`). Each entry records whether a
 * surface was exercised and whether it needs a follow-up pass.
 */

export const COVERAGE_STATUSES = ["tested", "partial", "not_tested", "not_applicable"] as const;
export const CoverageStatusSchema = z.enum(COVERAGE_STATUSES);
export type CoverageStatus = z.infer<typeof CoverageStatusSchema>;

export const CoverageEntrySchema = z.strictObject({
  surface: z
    .string()
    .max(500)
    .refine((value) => value.trim().length > 0, "surface 不能为空"),
  status: CoverageStatusSchema,
  notes: z.string().max(4096).default(""),
  needs_follow_up: z.boolean().default(false),
  /** Number of confirmed findings attributed to this surface. */
  findings: z.number().int().min(0).default(0),
});
export type CoverageEntry = z.infer<typeof CoverageEntrySchema>;

export const CoverageReportSchema = z.strictObject({
  task_id: z.string().min(1).max(128),
  generated_at: z.iso.datetime(),
  entries: z.array(CoverageEntrySchema),
});
export type CoverageReport = z.infer<typeof CoverageReportSchema>;

export function parseCoverageReport(input: unknown): CoverageReport {
  const parsed = CoverageReportSchema.safeParse(input);
  if (!parsed.success) {
    throw new AttackgraphError(
      "VALIDATION_ERROR",
      `coverage 校验失败：${formatZodError(parsed.error)}`,
      { reason: formatZodError(parsed.error) },
    );
  }
  return parsed.data;
}

export interface CoverageSummary {
  total: number;
  tested: number;
  partial: number;
  notTested: number;
  notApplicable: number;
  needsFollowUp: number;
  findings: number;
}

export function summarizeCoverage(entries: readonly CoverageEntry[]): CoverageSummary {
  const summary: CoverageSummary = {
    total: entries.length,
    tested: 0,
    partial: 0,
    notTested: 0,
    notApplicable: 0,
    needsFollowUp: 0,
    findings: 0,
  };
  for (const entry of entries) {
    if (entry.status === "tested") summary.tested += 1;
    else if (entry.status === "partial") summary.partial += 1;
    else if (entry.status === "not_tested") summary.notTested += 1;
    else summary.notApplicable += 1;
    if (entry.needs_follow_up) summary.needsFollowUp += 1;
    summary.findings += entry.findings;
  }
  return summary;
}

/** Deterministic coverage artifact: entries sorted by surface name. */
export function renderCoverageJson(input: CoverageReport): string {
  const report = parseCoverageReport(input);
  const sorted: CoverageReport = {
    ...report,
    entries: [...report.entries].sort((a, b) => a.surface.localeCompare(b.surface)),
  };
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

export async function writeCoverageJson(
  runDir: string,
  input: CoverageReport,
): Promise<TaskRunPaths> {
  const paths = taskRunPaths(runDir);
  await writeTextAtomic(paths.coverage, renderCoverageJson(input));
  return paths;
}
