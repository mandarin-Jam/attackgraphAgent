import { AttackgraphError, formatZodError } from "@attackgraph/shared";
import { z } from "zod";
import { type TaskRunPaths, taskRunPaths, writeTextAtomic } from "./artifacts.js";
import { type CoverageEntry, summarizeCoverage } from "./coverage.js";
import { compareBySeverity } from "./cvss.js";
import type { Severity, Vulnerability } from "./vulnerability.js";

/**
 * RPT-6: four-section task summary (DESIGN F.2.4). The deterministic generator
 * is the fallback; an agent may supply its own four sections as long as they
 * pass validation and contain no internal references.
 */

export const SUMMARY_SECTION_KEYS = [
  "executive_summary",
  "methodology",
  "technical_analysis",
  "recommendations",
] as const;

function sectionText(label: string) {
  return z
    .string()
    .max(65_536, `${label}长度不能超过 65536 字符`)
    .refine((value) => value.trim().length > 0, `${label}不能为空`);
}

export const TaskSummarySectionsSchema = z.strictObject({
  executive_summary: sectionText("executive_summary"),
  methodology: sectionText("methodology"),
  technical_analysis: sectionText("technical_analysis"),
  recommendations: sectionText("recommendations"),
});
export type TaskSummarySections = z.infer<typeof TaskSummarySectionsSchema>;

export function parseTaskSummarySections(input: unknown): TaskSummarySections {
  const parsed = TaskSummarySectionsSchema.safeParse(input);
  if (!parsed.success) {
    throw new AttackgraphError(
      "VALIDATION_ERROR",
      `任务总结校验失败：${formatZodError(parsed.error)}`,
      { reason: formatZodError(parsed.error) },
    );
  }
  return parsed.data;
}

export const TEST_TYPES = ["black_box", "gray_box", "white_box", "unknown"] as const;
export type TestType = (typeof TEST_TYPES)[number];

const TEST_TYPE_LABELS: Record<TestType, string> = {
  black_box: "黑盒测试",
  gray_box: "灰盒测试",
  white_box: "白盒测试",
  unknown: "黑盒与灰盒结合测试",
};

export interface SummaryTask {
  name: string;
  targets: readonly string[];
  startedAt?: string;
  endedAt?: string;
}

export interface SummaryFlag {
  value: string;
}

export interface TaskSummaryContext {
  task: SummaryTask;
  vulnerabilities: readonly Vulnerability[];
  coverage?: readonly CoverageEntry[];
  testType?: TestType;
  frameworks?: readonly string[];
  generatedAt?: string;
  flags?: readonly SummaryFlag[];
}

const SEVERITY_LABELS: Readonly<Record<Severity, string>> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "信息",
};

const SEVERITY_ORDER: readonly Severity[] = ["critical", "high", "medium", "low", "info"];

function firstSentence(value: string, max = 160): string {
  const trimmed = value.trim().replace(/\s+/g, " ");
  const match = trimmed.match(/^[^。！？.!?\n]+[。！？.!?]?/);
  const sentence = (match?.[0] ?? trimmed).trim();
  const bounded = sentence.length > max ? `${sentence.slice(0, max)}…` : sentence;
  return /[。！？.!?]$/.test(bounded) ? bounded : `${bounded}。`;
}

function countBySeverity(vulnerabilities: readonly Vulnerability[]) {
  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const report of vulnerabilities) counts[report.severity] += 1;
  return counts;
}

function severityPhrase(counts: Record<Severity, number>): string {
  return SEVERITY_ORDER.map(
    (severity) => `${SEVERITY_LABELS[severity]} ${counts[severity]} 个`,
  ).join("、");
}

function topThemes(vulnerabilities: readonly Vulnerability[], limit = 3): string[] {
  const counts = new Map<string, number>();
  for (const report of vulnerabilities) {
    const theme = report.cwe !== undefined ? report.cwe.toUpperCase() : "未分类";
    counts.set(theme, (counts.get(theme) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([theme]) => theme);
}

function generateExecutiveSummary(context: TaskSummaryContext): string {
  const reports = [...context.vulnerabilities].sort(compareBySeverity);
  const counts = countBySeverity(reports);
  const targets = context.task.targets.join("、");
  const paragraphs: string[] = [];
  const flags = context.flags ?? [];

  if (reports.length === 0) {
    paragraphs.push(
      `本次安全评估覆盖 ${targets}。在既定测试范围内未确认可复现的安全漏洞，现有安全控制整体有效。`,
    );
    if (flags.length > 0) {
      paragraphs.push(
        `本次评估共捕获 ${flags.length} 个 flag：${flags.map((flag) => flag.value).join("、")}。`,
      );
    }
    paragraphs.push("建议持续关注测试范围外的资产与后续变更，并在版本迭代后安排回归测试。");
    return paragraphs.join("\n\n");
  }

  paragraphs.push(
    `本次安全评估覆盖 ${targets}。共确认 ${reports.length} 个安全漏洞，其中${severityPhrase(counts)}。`,
  );

  const key = reports.filter(
    (report) => report.severity === "critical" || report.severity === "high",
  );
  if (key.length > 0) {
    paragraphs.push(
      `关键风险包括：${key
        .slice(0, 3)
        .map((report) => report.title)
        .join("；")}。上述问题可能对业务机密性、完整性或可用性造成实质影响，应优先处置。`,
    );
  } else {
    paragraphs.push("当前未发现严重或高危问题，但中低风险漏洞仍需按计划修复。");
  }

  const themes = topThemes(reports);
  if (themes.length > 0) {
    paragraphs.push(`总体修复主题集中在 ${themes.join("、")} 等安全缺陷类别。`);
  }
  if (flags.length > 0) {
    paragraphs.push(
      `本次评估共捕获 ${flags.length} 个 flag：${flags.map((flag) => flag.value).join("、")}。`,
    );
  }
  return paragraphs.join("\n\n");
}

function generateMethodology(context: TaskSummaryContext): string {
  const testType = TEST_TYPE_LABELS[context.testType ?? "unknown"];
  const frameworks =
    context.frameworks !== undefined && context.frameworks.length > 0
      ? context.frameworks.join("、")
      : "OWASP WSTG 与 PTES";
  const scope = context.task.targets.join("、");
  const lines = [
    `本次评估采用${testType}方式，参考 ${frameworks} 的方法组织测试。`,
    `测试范围为 ${scope}；测试内容涵盖信息收集、认证与会话、输入验证、访问控制、业务逻辑与配置安全等测试面。`,
    "测试在授权范围内进行，未对范围外系统开展探测；评估结果反映测试时点的系统状态与配置。",
  ];

  if (context.coverage !== undefined && context.coverage.length > 0) {
    const coverage = summarizeCoverage(context.coverage);
    lines.push(
      `测试覆盖 ${coverage.total} 个测试面，其中已完成 ${coverage.tested} 个、部分完成 ${coverage.partial} 个、未测试 ${coverage.notTested} 个；${coverage.needsFollowUp} 个测试面需要后续跟进。`,
    );
  }
  return lines.join("\n\n");
}

function generateTechnicalAnalysis(context: TaskSummaryContext): string {
  const reports = [...context.vulnerabilities].sort(compareBySeverity);
  if (reports.length === 0) {
    return "在本次测试范围内未确认可复现的安全漏洞，未发现需要单独说明的系统性缺陷。";
  }

  const blocks: string[] = [];
  for (const severity of SEVERITY_ORDER) {
    const group = reports.filter((report) => report.severity === severity);
    if (group.length === 0) continue;
    const items = group.map((report) => {
      const identifiers = [report.cwe?.toUpperCase(), report.cve?.toUpperCase()]
        .filter((value): value is string => value !== undefined)
        .join("，");
      const details = [
        identifiers,
        report.cvss_score === undefined ? "" : `CVSS ${report.cvss_score.toFixed(1)}`,
      ]
        .filter((value) => value.length > 0)
        .join("，");
      const suffix = details.length > 0 ? `（${details}）` : "";
      return `- ${report.title}${suffix}：${firstSentence(report.impact)}`;
    });
    blocks.push(`### ${SEVERITY_LABELS[severity]}（${group.length} 个）\n\n${items.join("\n")}`);
  }

  const themes = topThemes(reports);
  blocks.push(
    `从根因看，问题主要集中在 ${themes.join("、")} 等类别，建议在统一的安全编码规范与安全测试门禁中系统性治理。`,
  );
  return blocks.join("\n\n");
}

function remediationLine(report: Vulnerability): string {
  return `- ${report.title}：${firstSentence(report.remediation_steps)}`;
}

function generateRecommendations(context: TaskSummaryContext): string {
  const reports = [...context.vulnerabilities].sort(compareBySeverity);
  const immediate = reports.filter(
    (report) => report.severity === "critical" || report.severity === "high",
  );
  const shortTerm = reports.filter((report) => report.severity === "medium");
  const midTerm = reports.filter(
    (report) => report.severity === "low" || report.severity === "info",
  );

  const group = (title: string, items: readonly Vulnerability[], empty: string) => {
    const body = items.length === 0 ? empty : items.map(remediationLine).join("\n");
    return `### ${title}\n\n${body}`;
  };

  const blocks = [
    group("立即处理（严重/高危）", immediate, "无。"),
    group("短期处理（中危）", shortTerm, "无。"),
    group("中期改进（低危/信息）", midTerm, "无。"),
    "### 复测指引\n\n修复完成后，应依据报告中记录的 PoC 与证据逐项复测，并对同类输入点开展回归测试；复测通过后再关闭对应风险项。",
  ];
  return blocks.join("\n\n");
}

/** Deterministic four-section summary from findings and coverage. */
export function generateTaskSummary(context: TaskSummaryContext): TaskSummarySections {
  return {
    executive_summary: generateExecutiveSummary(context),
    methodology: generateMethodology(context),
    technical_analysis: generateTechnicalAnalysis(context),
    recommendations: generateRecommendations(context),
  };
}

export interface InternalReference {
  kind: string;
  match: string;
}

const INTERNAL_REFERENCE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["运行目录", /(?:^|[\s`"'(])(?:runs|sandbox)\/[A-Za-z0-9._-]+/],
  ["绝对路径", /(?:^|[\s`"'(])\/(?:home|tmp|var|etc|opt|usr)\//],
  ["Windows 路径", /\b[A-Za-z]:\\/],
  ["内部 ID", /(?:^|[\s`"'([，。；：、])(?:agent|sub|sandbox|node|task|n)-\d+\b/i],
  ["Docker 标签", /attackgraph\.(?:task|agent|managed)/],
  ["系统提示词", /(?:system prompt|系统提示词)/i],
];

/** Internal references that must not appear in a client-facing deliverable. */
export function findInternalReferences(text: string): InternalReference[] {
  const found: InternalReference[] = [];
  for (const [kind, pattern] of INTERNAL_REFERENCE_PATTERNS) {
    const match = text.match(pattern);
    if (match !== null) found.push({ kind, match: match[0].trim() });
  }
  return found;
}

export interface TaskSummaryMeta {
  task: SummaryTask;
  generatedAt: string;
  vulnerabilityCount?: number;
  flags?: readonly SummaryFlag[];
}

export interface RenderSummaryOptions {
  /** Skip the internal-reference scan (default false). */
  allowInternalReferences?: boolean;
}

function assertDeliverable(sections: TaskSummarySections, options: RenderSummaryOptions): void {
  if (options.allowInternalReferences === true) return;
  for (const key of SUMMARY_SECTION_KEYS) {
    const found = findInternalReferences(sections[key]);
    if (found.length > 0) {
      throw new AttackgraphError(
        "VALIDATION_ERROR",
        `任务总结包含内部信息（${found.map((entry) => entry.kind).join("、")}），不能作为交付物`,
        { section: key, matches: found },
      );
    }
  }
}

/** Render `task_summary.md`: title, public metadata, then the four sections. */
export function renderTaskSummary(
  input: TaskSummarySections,
  meta: TaskSummaryMeta,
  options: RenderSummaryOptions = {},
): string {
  const sections = parseTaskSummarySections(input);
  assertDeliverable(sections, options);

  const lines: string[] = [`# 安全评估报告：${meta.task.name}`, ""];
  lines.push(`- **评估目标**：${meta.task.targets.join("、")}`);
  lines.push(`- **报告时间**：${meta.generatedAt}`);
  if (meta.vulnerabilityCount !== undefined) {
    lines.push(`- **确认漏洞**：${meta.vulnerabilityCount} 个`);
  }
  if (meta.flags !== undefined && meta.flags.length > 0) {
    lines.push(`- **捕获 Flag**：${meta.flags.length} 个`);
  }
  if (meta.task.startedAt !== undefined && meta.task.endedAt !== undefined) {
    lines.push(`- **评估周期**：${meta.task.startedAt} 至 ${meta.task.endedAt}`);
  }
  lines.push("");

  const titles: Record<(typeof SUMMARY_SECTION_KEYS)[number], string> = {
    executive_summary: "执行摘要",
    methodology: "测试方法",
    technical_analysis: "技术分析",
    recommendations: "修复建议",
  };
  for (const key of SUMMARY_SECTION_KEYS) {
    lines.push(`## ${titles[key]}`, "", sections[key].trim(), "");
  }
  if (meta.flags !== undefined && meta.flags.length > 0) {
    lines.push("## 捕获 Flag", "");
    for (const flag of meta.flags) {
      lines.push(`- \`${flag.value}\``);
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** Generate and render in one step, using `now` only when no timestamp is given. */
export function buildTaskSummary(
  context: TaskSummaryContext,
  options: RenderSummaryOptions = {},
): { sections: TaskSummarySections; markdown: string } {
  const sections = generateTaskSummary(context);
  const markdown = renderTaskSummary(
    sections,
    {
      task: context.task,
      generatedAt: context.generatedAt ?? new Date().toISOString(),
      vulnerabilityCount: context.vulnerabilities.length,
      ...(context.flags === undefined ? {} : { flags: context.flags }),
    },
    options,
  );
  return { sections, markdown };
}

/** Persist `task_summary.md` atomically. */
export async function writeTaskSummary(
  runDir: string,
  input: TaskSummarySections | string,
  meta?: TaskSummaryMeta,
  options: RenderSummaryOptions = {},
): Promise<TaskRunPaths> {
  const paths = taskRunPaths(runDir);
  let markdown: string;
  if (typeof input === "string") {
    if (meta !== undefined) {
      throw new AttackgraphError("VALIDATION_ERROR", "写入已渲染的总结时不能同时提供总结元数据");
    }
    if (options.allowInternalReferences !== true) {
      const leaks = findInternalReferences(input);
      if (leaks.length > 0) {
        throw new AttackgraphError(
          "VALIDATION_ERROR",
          `任务总结包含内部信息（${leaks.map((entry) => entry.kind).join("、")}），不能作为交付物`,
          { matches: leaks },
        );
      }
    }
    markdown = input.endsWith("\n") ? input : `${input}\n`;
  } else {
    if (meta === undefined) {
      throw new AttackgraphError("VALIDATION_ERROR", "渲染任务总结需要生成时间与任务信息");
    }
    markdown = renderTaskSummary(input, meta, options);
  }

  await writeTextAtomic(paths.taskSummary, markdown);
  return paths;
}
