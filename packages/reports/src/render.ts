import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { TASK_RUN_DIRS, type TaskRunPaths, taskRunPaths, writeTextAtomic } from "./artifacts.js";
import { compareBySeverity } from "./cvss.js";
import {
  type CvssBreakdown,
  type Vulnerability,
  VulnerabilityListSchema,
  vulnerabilityFilename,
} from "./vulnerability.js";

/**
 * RPT-4: render the complete vulnerability report as Markdown, plus the JSON
 * and CSV indexes written into the run directory.
 */

const NOT_PROVIDED = "_未提供_";

const ATTACK_VECTOR_LABELS: Record<CvssBreakdown["attack_vector"], string> = {
  N: "网络 (N)",
  A: "相邻网络 (A)",
  L: "本地 (L)",
  P: "物理 (P)",
};

const COMPLEXITY_LABELS: Record<CvssBreakdown["attack_complexity"], string> = {
  L: "低 (L)",
  H: "高 (H)",
};

const PRIVILEGES_LABELS: Record<CvssBreakdown["privileges_required"], string> = {
  N: "无需权限 (N)",
  L: "低权限 (L)",
  H: "高权限 (H)",
};

const INTERACTION_LABELS: Record<CvssBreakdown["user_interaction"], string> = {
  N: "无需交互 (N)",
  R: "需要交互 (R)",
};

const SCOPE_LABELS: Record<CvssBreakdown["scope"], string> = {
  U: "不变 (U)",
  C: "改变 (C)",
};

const CIA_LABELS: Record<"H" | "L" | "N", string> = {
  H: "高 (H)",
  L: "低 (L)",
  N: "无 (N)",
};

/** Fence long enough that the embedded code cannot close it early. */
function codeFence(code: string): string {
  const longest = Math.max(0, ...[...code.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

function section(title: string, body: string): string {
  return `## ${title}\n\n${body.trim().length === 0 ? NOT_PROVIDED : body.trim()}\n`;
}

/** One report as a standalone, deliverable Markdown document. */
export function renderVulnerabilityMarkdown(report: Vulnerability): string {
  const fence = codeFence(report.poc_script_code);
  const lines: string[] = [];

  lines.push(`# ${report.title}`, "");
  lines.push(`- **ID**: \`${report.id}\``);
  lines.push(`- **严重度**: ${report.severity}`);
  if (report.cvss_score !== undefined) {
    lines.push(`- **CVSS v3.1**: ${report.cvss_score.toFixed(1)}`);
  }
  lines.push(`- **置信度**: ${report.confidence}`);
  lines.push(`- **修复成本**: ${report.fix_effort}`);
  lines.push(`- **目标**: ${report.target}`);
  if (report.endpoint !== undefined) {
    const method = report.method === undefined ? "" : `${report.method} `;
    lines.push(`- **端点**: \`${method}${report.endpoint}\``);
  }
  if (report.cwe !== undefined) lines.push(`- **CWE**: ${report.cwe}`);
  if (report.cve !== undefined) lines.push(`- **CVE**: ${report.cve}`);
  lines.push(`- **创建时间**: ${report.created_at}`, "");

  lines.push(section("描述", report.description));
  lines.push(section("安全影响", report.impact));
  lines.push(section("技术分析", report.technical_analysis));
  lines.push(
    section(
      "PoC",
      `${report.poc_description.trim()}\n\n${fence}\n${report.poc_script_code}\n${fence}`,
    ),
  );
  lines.push(section("证据", report.evidence));
  lines.push(section("修复建议", report.remediation_steps));
  lines.push(section("前提假设", report.assumptions));
  lines.push(section("反证", report.counterevidence));
  lines.push(section("严重度变化条件", report.severity_change_conditions));

  const cvss = report.cvss_breakdown;
  lines.push("## CVSS 3.1 指标", "");
  lines.push("| 指标 | 取值 |", "| --- | --- |");
  lines.push(`| 攻击向量 (AV) | ${ATTACK_VECTOR_LABELS[cvss.attack_vector]} |`);
  lines.push(`| 攻击复杂度 (AC) | ${COMPLEXITY_LABELS[cvss.attack_complexity]} |`);
  lines.push(`| 所需权限 (PR) | ${PRIVILEGES_LABELS[cvss.privileges_required]} |`);
  lines.push(`| 用户交互 (UI) | ${INTERACTION_LABELS[cvss.user_interaction]} |`);
  lines.push(`| 影响范围 (S) | ${SCOPE_LABELS[cvss.scope]} |`);
  lines.push(`| 机密性 (C) | ${CIA_LABELS[cvss.confidentiality]} |`);
  lines.push(`| 完整性 (I) | ${CIA_LABELS[cvss.integrity]} |`);
  lines.push(`| 可用性 (A) | ${CIA_LABELS[cvss.availability]} |`, "");

  if (report.code_locations.length > 0) {
    lines.push("## 代码位置", "");
    for (const location of report.code_locations) {
      const range =
        location.line === undefined
          ? ""
          : location.end_line === undefined
            ? `:${location.line}`
            : `:${location.line}-${location.end_line}`;
      lines.push(`- \`${location.file}${range}\``);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/** Deterministic presentation order for index artifacts. */
export function sortVulnerabilities(reports: readonly Vulnerability[]): Vulnerability[] {
  return [...reports].sort(compareBySeverity);
}

export interface JsonRenderOptions {
  taskId: string;
  generatedAt: string;
  /** Sort by severity before rendering (default true). */
  sort?: boolean;
}

export function renderVulnerabilitiesJson(
  reports: readonly Vulnerability[],
  options: JsonRenderOptions,
): string {
  const vulnerabilities = options.sort === false ? [...reports] : sortVulnerabilities(reports);
  const list = VulnerabilityListSchema.parse({
    task_id: options.taskId,
    generated_at: options.generatedAt,
    vulnerabilities,
  });
  return `${JSON.stringify(list, null, 2)}\n`;
}

const CSV_COLUMNS = [
  "id",
  "title",
  "severity",
  "confidence",
  "cvss_score",
  "target",
  "method",
  "endpoint",
  "cwe",
  "cve",
  "fix_effort",
  "created_at",
] as const;

/**
 * Neutralize spreadsheet formula execution. Text cells that start with a
 * formula trigger get a leading apostrophe (OWASP CSV injection guidance).
 */
export function sanitizeCsvCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function csvField(value: string): string {
  const safe = sanitizeCsvCell(value);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function renderVulnerabilitiesCsv(
  reports: readonly Vulnerability[],
  options: { sort?: boolean } = {},
): string {
  const ordered = options.sort === false ? [...reports] : sortVulnerabilities(reports);
  const rows: string[] = [CSV_COLUMNS.join(",")];

  for (const report of ordered) {
    const values: Record<(typeof CSV_COLUMNS)[number], string | number | undefined> = {
      id: report.id,
      title: report.title,
      severity: report.severity,
      confidence: report.confidence,
      cvss_score: report.cvss_score?.toFixed(1),
      target: report.target,
      method: report.method,
      endpoint: report.endpoint,
      cwe: report.cwe,
      cve: report.cve,
      fix_effort: report.fix_effort,
      created_at: report.created_at,
    };
    rows.push(
      CSV_COLUMNS.map((column) => {
        const value = values[column];
        return value === undefined ? "" : csvField(String(value));
      }).join(","),
    );
  }

  return `${rows.join("\n")}\n`;
}

export interface VulnerabilityArtifacts {
  markdown: Array<{ id: string; filename: string; content: string }>;
  json: string;
  csv: string;
}

export function renderVulnerabilityArtifacts(
  reports: readonly Vulnerability[],
  options: JsonRenderOptions,
): VulnerabilityArtifacts {
  return {
    markdown: reports.map((report) => ({
      id: report.id,
      filename: vulnerabilityFilename(report.id),
      content: renderVulnerabilityMarkdown(report),
    })),
    json: renderVulnerabilitiesJson(reports, options),
    csv: renderVulnerabilitiesCsv(reports),
  };
}

export interface WriteArtifactOptions extends JsonRenderOptions {
  /** Delete `*.md` files in `vulnerabilities/` that are no longer reported. */
  pruneStale?: boolean;
}

/**
 * Write `vulnerabilities/*.md`, `vulnerabilities.json`, and
 * `vulnerabilities.csv` for a run. All writes are atomic.
 */
export async function writeVulnerabilityArtifacts(
  runDir: string,
  reports: readonly Vulnerability[],
  options: WriteArtifactOptions,
): Promise<TaskRunPaths> {
  const paths = taskRunPaths(runDir);
  await mkdir(join(runDir, TASK_RUN_DIRS.vulnerabilities), { recursive: true });

  const artifacts = renderVulnerabilityArtifacts(reports, options);
  for (const file of artifacts.markdown) {
    await writeTextAtomic(join(paths.vulnerabilitiesDir, file.filename), file.content);
  }
  await writeTextAtomic(paths.vulnerabilitiesJson, artifacts.json);
  await writeTextAtomic(paths.vulnerabilitiesCsv, artifacts.csv);

  if (options.pruneStale !== false) {
    const expected = new Set(artifacts.markdown.map((file) => file.filename));
    for (const name of await readdir(paths.vulnerabilitiesDir)) {
      if (name.endsWith(".md") && !expected.has(name)) {
        await unlink(join(paths.vulnerabilitiesDir, name));
      }
    }
  }

  return paths;
}
