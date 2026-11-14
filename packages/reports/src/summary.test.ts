import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttackgraphError } from "@attackgraph/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { CoverageEntry } from "./coverage.js";
import {
  buildTaskSummary,
  findInternalReferences,
  generateTaskSummary,
  parseTaskSummarySections,
  renderTaskSummary,
  type TaskSummaryContext,
  writeTaskSummary,
} from "./summary.js";
import type { Vulnerability } from "./vulnerability.js";

function report(overrides: Partial<Vulnerability> = {}): Vulnerability {
  return {
    id: "sql-injection",
    title: "登录接口 SQL 注入",
    description: "描述",
    impact: "攻击者可读取任意数据库记录，导致敏感数据泄露。",
    target: "https://example.com",
    technical_analysis: "分析",
    poc_description: "PoC",
    poc_script_code: "curl",
    remediation_steps: "改用参数化查询，并对输入做统一校验。",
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
    cwe: "CWE-89",
    code_locations: [],
    created_at: "2026-11-14T00:00:00.000Z",
    ...overrides,
  };
}

const coverage: CoverageEntry[] = [
  { surface: "认证", status: "tested", notes: "", needs_follow_up: false, findings: 1 },
  { surface: "上传", status: "partial", notes: "", needs_follow_up: true, findings: 0 },
  { surface: "支付", status: "not_tested", notes: "", needs_follow_up: true, findings: 0 },
];

function context(overrides: Partial<TaskSummaryContext> = {}): TaskSummaryContext {
  return {
    task: {
      name: "示例系统渗透测试",
      targets: ["https://example.com"],
      startedAt: "2026-11-13T00:00:00.000Z",
      endedAt: "2026-11-14T00:00:00.000Z",
    },
    vulnerabilities: [
      report(),
      report({
        id: "xss",
        title: "搜索页反射型 XSS",
        severity: "medium",
        cvss_score: 6.1,
        cwe: "CWE-79",
        impact: "可窃取用户会话。",
        remediation_steps: "对输出进行上下文编码。",
      }),
      report({
        id: "headers",
        title: "缺少安全响应头",
        severity: "low",
        cvss_score: 3.1,
        cwe: "CWE-693",
        impact: "降低浏览器侧防护能力。",
        remediation_steps: "补充 CSP 与 HSTS 响应头。",
      }),
    ],
    coverage,
    testType: "gray_box",
    frameworks: ["OWASP WSTG", "PTES"],
    generatedAt: "2026-11-14T00:00:00.000Z",
    ...overrides,
  };
}

describe("generateTaskSummary", () => {
  it("writes an executive summary with counts, key risks, and themes", () => {
    const summary = generateTaskSummary(context());
    expect(summary.executive_summary).toContain("https://example.com");
    expect(summary.executive_summary).toContain("共确认 3 个安全漏洞");
    expect(summary.executive_summary).toContain("严重 1 个");
    expect(summary.executive_summary).toContain("关键风险包括：登录接口 SQL 注入");
    expect(summary.executive_summary).toContain("CWE-89");
  });

  it("describes methodology, scope, and coverage", () => {
    const summary = generateTaskSummary(context());
    expect(summary.methodology).toContain("灰盒测试");
    expect(summary.methodology).toContain("OWASP WSTG、PTES");
    expect(summary.methodology).toContain("测试覆盖 3 个测试面");
    expect(summary.methodology).toContain("2 个测试面需要后续跟进");
  });

  it("groups technical findings by severity and derives root-cause themes", () => {
    const summary = generateTaskSummary(context());
    expect(summary.technical_analysis).toContain("### 严重（1 个）");
    expect(summary.technical_analysis).toContain("### 中危（1 个）");
    expect(summary.technical_analysis).toContain("CVSS 9.8");
    expect(summary.technical_analysis).toContain("系统性");
    expect(summary.technical_analysis).not.toContain("curl");
  });

  it("groups recommendations by remediation urgency", () => {
    const summary = generateTaskSummary(context());
    expect(summary.recommendations).toContain("### 立即处理（严重/高危）");
    expect(summary.recommendations).toContain("登录接口 SQL 注入：改用参数化查询");
    expect(summary.recommendations).toContain("### 短期处理（中危）");
    expect(summary.recommendations).toContain("### 中期改进（低危/信息）");
    expect(summary.recommendations).toContain("复测指引");
  });

  it("handles a task with no confirmed findings", () => {
    const summary = generateTaskSummary(context({ vulnerabilities: [], coverage: undefined }));
    expect(summary.executive_summary).toContain("未确认可复现的安全漏洞");
    expect(summary.technical_analysis).toContain("未确认可复现的安全漏洞");
    expect(summary.recommendations).toContain("无。");
  });
});

describe("renderTaskSummary", () => {
  const sections = {
    executive_summary: "执行摘要内容。",
    methodology: "测试方法内容。",
    technical_analysis: "技术分析内容。",
    recommendations: "修复建议内容。",
  };

  it("renders the four sections with public metadata", () => {
    const markdown = renderTaskSummary(sections, {
      task: { name: "示例系统", targets: ["https://example.com"] },
      generatedAt: "2026-11-14T00:00:00.000Z",
      vulnerabilityCount: 3,
    });

    expect(markdown.startsWith("# 安全评估报告：示例系统")).toBe(true);
    expect(markdown).toContain("- **确认漏洞**：3 个");
    expect(markdown).toContain("## 执行摘要\n\n执行摘要内容。");
    expect(markdown).toContain("## 测试方法");
    expect(markdown).toContain("## 技术分析");
    expect(markdown).toContain("## 修复建议");
    expect(markdown.endsWith("\n")).toBe(true);
  });

  it("rejects sections with internal references", () => {
    expect(() =>
      renderTaskSummary(
        { ...sections, technical_analysis: "详见 runs/task-1/events.jsonl" },
        {
          task: { name: "x", targets: ["https://example.com"] },
          generatedAt: "2026-11-14T00:00:00.000Z",
        },
      ),
    ).toThrow(AttackgraphError);

    expect(() =>
      renderTaskSummary(
        { ...sections, methodology: "由 agent-2 在 /home/user/work 下执行" },
        {
          task: { name: "x", targets: ["https://example.com"] },
          generatedAt: "2026-11-14T00:00:00.000Z",
        },
      ),
    ).toThrow(/内部信息/);
  });

  it("allows internal references only when explicitly requested", () => {
    const markdown = renderTaskSummary(
      { ...sections, technical_analysis: "内部编号 agent-2" },
      {
        task: { name: "x", targets: ["https://example.com"] },
        generatedAt: "2026-11-14T00:00:00.000Z",
      },
      { allowInternalReferences: true },
    );
    expect(markdown).toContain("agent-2");
  });
});

describe("findInternalReferences", () => {
  it("flags run paths, absolute paths, ids, labels, and system prompts", () => {
    const found = findInternalReferences(
      "见 /home/user/runs/task-1/events.jsonl，agent-2 使用 attackgraph.agent 标签与 System Prompt。",
    );
    expect(found.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(["绝对路径", "内部 ID", "Docker 标签", "系统提示词"]),
    );
  });

  it("does not flag public URLs that merely contain similar segments", () => {
    expect(findInternalReferences("目标为 https://example.com/task-1/login")).toEqual([]);
  });
});

describe("parseTaskSummarySections", () => {
  it("requires all four non-empty sections and rejects extras", () => {
    expect(() => parseTaskSummarySections({ executive_summary: "a" })).toThrow(/校验失败/);
    expect(() =>
      parseTaskSummarySections({
        executive_summary: " ",
        methodology: "b",
        technical_analysis: "c",
        recommendations: "d",
      }),
    ).toThrow(/executive_summary/);
    expect(() =>
      parseTaskSummarySections({
        executive_summary: "a",
        methodology: "b",
        technical_analysis: "c",
        recommendations: "d",
        extra: "e",
      }),
    ).toThrow(/校验失败/);
  });
});

describe("buildTaskSummary", () => {
  it("returns both sections and a rendered deliverable", () => {
    const built = buildTaskSummary(context());
    expect(built.sections.executive_summary.length).toBeGreaterThan(0);
    expect(built.markdown).toContain("## 执行摘要");
    expect(built.markdown).toContain("- **确认漏洞**：3 个");
  });
});

describe("writeTaskSummary", () => {
  const runDir = join(
    tmpdir(),
    `attackgraph-rpt6-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );

  afterEach(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  it("writes task_summary.md from sections", async () => {
    const built = buildTaskSummary(context());
    const paths = await writeTaskSummary(runDir, built.sections, {
      task: context().task,
      generatedAt: "2026-11-14T00:00:00.000Z",
      vulnerabilityCount: 3,
    });
    expect(paths.taskSummary.endsWith("task_summary.md")).toBe(true);
    const markdown = await readFile(paths.taskSummary, "utf8");
    expect(markdown).toContain("## 执行摘要");
  });

  it("writes an already rendered deliverable and enforces the leak scan", async () => {
    const paths = await writeTaskSummary(runDir, "# 报告\n\n内容。");
    expect(await readFile(paths.taskSummary, "utf8")).toBe("# 报告\n\n内容。\n");

    await expect(
      writeTaskSummary(runDir, "# 报告\n\n内部路径 /tmp/attackgraph"),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("requires metadata when rendering sections", async () => {
    await expect(writeTaskSummary(runDir, generateTaskSummary(context()))).rejects.toThrow(
      /需要生成时间/,
    );
  });
});
