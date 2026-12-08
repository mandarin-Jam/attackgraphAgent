import { mkdir, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { TASK_RUN_DIRS, type TaskRunPaths, taskRunPaths, writeTextAtomic } from "./artifacts.js";
import { compareBySeverity } from "./cvss.js";
import { cvssMetricEntries } from "./cvss-labels.js";
import { SEVERITY_LABELS, vulnerabilityTypeLabel } from "./report-labels.js";
import {
  type Vulnerability,
  VulnerabilityListSchema,
  vulnerabilityFilename,
} from "./vulnerability.js";

/**
 * RPT-4: render the complete vulnerability report as Markdown, plus the JSON
 * and CSV indexes written into the run directory.
 */

/** Fence long enough that the embedded code cannot close it early. */
function codeFence(code: string): string {
  const longest = Math.max(0, ...[...code.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** 表格单元格里的 Markdown 特例字符（`|` 会切断表格、换行会打断行）。 */
function mdCell(value: string): string {
  return value
    .replace(/[\\|]/g, (char) => `\\${char}`)
    .replace(/\r?\n/g, " ")
    .trim();
}

/** 表格一行：`| 字段 | 内容 |`。 */
function tableRow(label: string, value: string): string {
  return `| ${label} | ${mdCell(value)} |`;
}

/** 列表项（仅当值非空时返回，空值直接省略）。 */
function listItemIf(label: string, value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : `- ${label}：${trimmed}`;
}

/** 收集非空列表项；返回空数组表示该分组整体无内容。 */
function listItems(entries: ReadonlyArray<[string, string]>): string[] {
  return entries
    .map(([label, value]) => listItemIf(label, value))
    .filter((item): item is string => item !== null);
}

function codeLocationText(location: Vulnerability["code_locations"][number]): string {
  if (location.line === undefined) return location.file;
  return location.end_line === undefined
    ? `${location.file}:${location.line}`
    : `${location.file}:${location.line}-${location.end_line}`;
}

/** 格式化时间为模板要求的 `YYYY-MM-DD HH:mm:ss`（无法解析时回退原值）。 */
function formatTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
  );
}

/** 单份漏洞安全评估报告（独立可交付的 Markdown 文档）；缺内容的板块整体省略。 */
export function renderVulnerabilityMarkdown(report: Vulnerability): string {
  const lines: string[] = [];
  const cvssLabel =
    report.cvss_score === undefined ? "" : `CVSS 3.1: ${report.cvss_score.toFixed(1)}`;
  const request = [report.method, report.endpoint].filter(Boolean).join(" ");

  // 板块分隔：连续 push 若干块时，块与块之间保持一个空行。
  const pushBlock = (block: string[]): void => {
    if (block.length === 0) return;
    if (lines.length > 0) lines.push("");
    lines.push(...block);
  };

  lines.push("# 漏洞安全评估报告");

  const basic: string[] = ["## 1. 漏洞基本信息", "", "| 字段 | 内容 |", "| --- | --- |"];
  basic.push(tableRow("漏洞名称", report.title));
  basic.push(tableRow("漏洞编号", report.id));
  const typeLabel = vulnerabilityTypeLabel(report.cwe);
  if (typeLabel !== "") basic.push(tableRow("漏洞类型", typeLabel));
  basic.push(tableRow("风险等级", SEVERITY_LABELS[report.severity] ?? report.severity));
  if (cvssLabel !== "") basic.push(tableRow("CVSS 评分", cvssLabel));
  basic.push(tableRow("发现时间", formatTimestamp(report.created_at)));
  pushBlock(basic);

  const overview: string[] = ["## 2. 漏洞概述", ""];
  const overviewParts: string[] = [];
  if (report.description.trim() !== "") overviewParts.push(report.description.trim());
  if (report.impact.trim() !== "") overviewParts.push(`**安全影响**：${report.impact.trim()}`);
  if (overviewParts.length > 0) {
    overview.push(overviewParts.join("\n\n"));
    pushBlock(overview);
  }

  const assetItems = listItems([
    ["目标资产", report.target],
    ["涉及端点", request],
    ["影响说明", report.impact],
  ]);
  if (assetItems.length > 0) {
    pushBlock(["## 3. 受影响资产及影响说明", "", ...assetItems]);
  }

  const cause: string[] = [];
  if (report.technical_analysis.trim() !== "") {
    cause.push("### 4.1 根本原因", "", report.technical_analysis.trim(), "");
  }
  const keyCode = report.code_locations
    .map((location) => `\`${codeLocationText(location)}\``)
    .join("、");
  const techItems = listItems([
    ["漏洞触发条件", report.assumptions],
    ["涉及组件", keyCode],
    ["关键代码或配置", keyCode],
    ["安全机制缺失", report.technical_analysis],
  ]);
  if (techItems.length > 0) cause.push("### 4.2 相关技术分析", "", ...techItems);
  if (cause.length > 0) pushBlock(["## 4. 漏洞成因分析", "", ...cause]);

  const verify: string[] = [];
  const envItems = listItems([
    ["测试目标", report.target],
    ["测试方式", request],
    ["测试前置条件", report.assumptions],
  ]);
  if (envItems.length > 0) verify.push("### 5.1 验证环境", "", ...envItems, "");
  const steps: string[] = [];
  const pocDescription = report.poc_description.trim();
  if (pocDescription !== "") steps.push(pocDescription, "");
  steps.push("执行以下 PoC：", "");
  const fence = codeFence(report.poc_script_code);
  steps.push(fence, report.poc_script_code, fence);
  if (report.evidence.trim() !== "") {
    steps.push("", "观察响应，确认漏洞证据：", "", report.evidence.trim());
  }
  verify.push("### 5.2 复现步骤", "", ...steps);
  if (verify.length > 0) pushBlock(["## 5. 漏洞验证过程（PoC）", "", ...verify]);

  const metrics = new Map(
    cvssMetricEntries(report.cvss_breakdown).map((entry) => [entry.key, entry.value]),
  );
  const exploitItems = listItems([
    ["利用前置条件", report.assumptions],
    ["所需权限", metrics.get("PR") ?? ""],
    ["利用复杂度", metrics.get("AC") ?? ""],
    ["是否需要用户交互", metrics.get("UI") ?? ""],
    ["严重度变化条件", report.severity_change_conditions],
  ]);
  if (exploitItems.length > 0) {
    pushBlock(["## 6. 安全风险分析", "", "### 6.1 可利用性", "", ...exploitItems]);
  }

  if (report.remediation_steps.trim() !== "") {
    pushBlock(["## 7. 修复建议", "", report.remediation_steps.trim()]);
  }

  const references: string[] = [];
  if (report.cwe !== undefined) references.push(`- CWE 编号：${report.cwe}`);
  if (report.cve !== undefined) references.push(`- CVE 编号：${report.cve}`);
  if (references.length > 0) {
    pushBlock(["## 8. 参考资料", "", ...references]);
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
