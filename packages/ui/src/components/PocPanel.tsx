import { CIA_LABELS, cvssMetricEntries, type Vulnerability } from "@attackgraph/reports";
import { useMemo } from "react";
import type { IndexedVulnerability } from "../api/client.js";
import { MarkdownText } from "./MarkdownText.js";

/**
 * 漏洞详情：把一条漏洞的报告渲染成可读文档。
 *
 * 正文段落走 Markdown 渲染（加粗、列表、行内代码、链接、表格），代码块保持
 * 等宽；CVSS 指标用两列小表可视化，信息与导出的 .md 报告保持一致。
 */

export const SEVERITY_ORDER = ["critical", "high", "medium", "low", "info"] as const;

export const SEVERITY_LABELS: Readonly<Record<string, string>> = Object.freeze({
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
  info: "信息",
});

export const FIX_EFFORT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  trivial: "极低",
  low: "低",
  medium: "中",
  high: "高",
});

const DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

const CIA_DIMENSIONS = ["confidentiality", "integrity", "availability"] as const;

const CIA_ARIA: Record<(typeof CIA_DIMENSIONS)[number], string> = {
  confidentiality: "机密性",
  integrity: "完整性",
  availability: "可用性",
};

const CIA_BAR_LEVELS: Record<"H" | "L" | "N", number> = { H: 3, L: 2, N: 0 };

export interface PocPanelProps {
  item: IndexedVulnerability;
  onClose?: () => void;
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : DATE_FORMAT.format(date);
}

/** 请求行：`POST /api/login`，缺字段时自动省略。 */
function requestLine(vulnerability: Vulnerability): string {
  return [vulnerability.method, vulnerability.endpoint].filter(Boolean).join(" ");
}

function cvssClass(score: number | undefined): string {
  if (score === undefined) return "";
  if (score >= 9) return " is-critical";
  if (score >= 7) return " is-high";
  if (score >= 4) return " is-medium";
  return " is-low";
}

interface MetaEntry {
  label: string;
  value: string;
  mono?: boolean;
}

function metaEntries(vulnerability: Vulnerability): MetaEntry[] {
  const request = requestLine(vulnerability);
  const entries: MetaEntry[] = [
    { label: "目标", value: vulnerability.target },
    { label: "请求", value: request, mono: request !== "" },
    { label: "置信度", value: `${Math.round(vulnerability.confidence * 100)}%` },
    {
      label: "修复成本",
      value: FIX_EFFORT_LABELS[vulnerability.fix_effort] ?? vulnerability.fix_effort,
    },
  ];
  return entries.filter((entry) => entry.value !== "");
}

export function PocPanel({ item, onClose }: PocPanelProps) {
  const vulnerability = item.vulnerability;

  const meta = useMemo(() => metaEntries(vulnerability), [vulnerability]);
  const metrics = useMemo(
    () => cvssMetricEntries(vulnerability.cvss_breakdown),
    [vulnerability.cvss_breakdown],
  );
  const tags = useMemo(
    () =>
      [vulnerability.cwe, vulnerability.cve].filter(
        (tag): tag is string => typeof tag === "string" && tag !== "",
      ),
    [vulnerability.cwe, vulnerability.cve],
  );

  return (
    <article className="poc-panel">
      <header className="poc-header">
        <div className="poc-heading">
          <span
            className={`poc-severity severity-${vulnerability.severity}`}
            role="img"
            aria-label={SEVERITY_LABELS[vulnerability.severity] ?? vulnerability.severity}
          >
            {SEVERITY_LABELS[vulnerability.severity] ?? vulnerability.severity}
          </span>
          <h2 className="poc-title">{vulnerability.title}</h2>
        </div>
        {onClose !== undefined && (
          <button type="button" className="button button-small" onClick={onClose} title="关闭">
            ×
          </button>
        )}
      </header>

      <dl className="poc-meta">
        <dt>任务</dt>
        <dd>{item.taskName}</dd>
        <dt>漏洞 ID</dt>
        <dd className="mono">{vulnerability.id}</dd>
        {meta.map((entry) => (
          <MetaRow key={entry.label} label={entry.label} value={entry.value} mono={entry.mono} />
        ))}
        <dt>收录时间</dt>
        <dd>{formatTime(item.indexedAt)}</dd>
      </dl>

      {tags.length > 0 && (
        <div className="poc-tags">
          {tags.map((tag) => (
            <span key={tag} className="poc-tag">
              {tag}
            </span>
          ))}
        </div>
      )}

      <Section title="1. 漏洞概述">
        {[
          vulnerability.description.trim(),
          vulnerability.impact.trim() === "" ? "" : `**安全影响**：${vulnerability.impact.trim()}`,
        ]
          .filter((part) => part !== "")
          .join("\n\n")}
      </Section>

      <section className="poc-section">
        <h3>3. 受影响资产及影响说明</h3>
        <ul className="poc-facts">
          <Fact label="目标资产" value={vulnerability.target} />
          <Fact label="涉及端点" value={requestLine(vulnerability)} mono />
          <Fact label="影响说明" value={vulnerability.impact} />
        </ul>
      </section>

      <section className="poc-section">
        <h3>4. 漏洞成因分析</h3>
        <Section title="4.1 根本原因">{vulnerability.technical_analysis}</Section>
        <ul className="poc-facts">
          <Fact label="漏洞触发条件" value={vulnerability.assumptions} />
          <Fact
            label="涉及组件"
            value={vulnerability.code_locations.map((location) => location.file).join("、")}
            mono
          />
          <Fact label="安全机制缺失" value={vulnerability.technical_analysis} />
        </ul>
      </section>

      <section className="poc-section">
        <h3>5. 漏洞验证过程（PoC）</h3>
        <Section title="5.1 验证环境">
          {[
            vulnerability.target === "" ? "" : `- 测试目标：${vulnerability.target}`,
            requestLine(vulnerability) === "" ? "" : `- 测试方式：${requestLine(vulnerability)}`,
            vulnerability.assumptions.trim() === ""
              ? ""
              : `- 测试前置条件：${vulnerability.assumptions.trim()}`,
          ]
            .filter((line) => line !== "")
            .join("\n")}
        </Section>
        <Section title="5.2 复现步骤">{vulnerability.poc_description}</Section>
        <Section title="PoC 代码" mono>
          {vulnerability.poc_script_code}
        </Section>
        <Section title="漏洞证据">{vulnerability.evidence}</Section>
      </section>

      <Section title="7. 修复建议">{vulnerability.remediation_steps}</Section>

      {vulnerability.code_locations.length > 0 && (
        <section className="poc-section">
          <h3>代码位置</h3>
          <ul className="poc-code-list">
            {vulnerability.code_locations.map((location) => (
              <li key={`${location.file}:${location.line ?? 0}`}>
                <span className="mono">
                  {location.file}
                  {location.line === undefined ? "" : `:${location.line}`}
                  {location.end_line === undefined ? "" : `-${location.end_line}`}
                </span>
                {location.snippet !== undefined && (
                  <pre className="poc-snippet">{location.snippet}</pre>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="poc-section">
        <h3>CVSS 3.1</h3>
        {vulnerability.cvss_score !== undefined && (
          <div className={`poc-cvss-score${cvssClass(vulnerability.cvss_score)}`}>
            <span className="poc-cvss-value">{vulnerability.cvss_score.toFixed(1)}</span>
            <span className="poc-cvss-scale">/ 10</span>
          </div>
        )}
        <dl className="poc-cvss-grid">
          {metrics.map((metric) => (
            <div key={metric.key} className="poc-cvss-item">
              <dt>
                {metric.label} <span className="mono">({metric.key})</span>
              </dt>
              <dd>{metric.value}</dd>
            </div>
          ))}
        </dl>
        <fieldset className="poc-cia">
          <legend className="poc-cia-legend">影响维度</legend>
          {CIA_DIMENSIONS.map((dimension) => (
            <div key={dimension} className="poc-cia-item">
              <span className="poc-cia-label">{CIA_ARIA[dimension]}</span>
              <meter
                className="poc-cia-meter"
                min={0}
                max={3}
                low={1}
                high={2}
                optimum={3}
                value={CIA_BAR_LEVELS[vulnerability.cvss_breakdown[dimension]]}
                aria-label={CIA_ARIA[dimension]}
                title={CIA_LABELS[vulnerability.cvss_breakdown[dimension]]}
              />
              <span className="poc-cia-value">
                {CIA_LABELS[vulnerability.cvss_breakdown[dimension]]}
              </span>
            </div>
          ))}
        </fieldset>
      </section>

      {vulnerability.assumptions.trim() !== "" && (
        <Section title="前提假设">{vulnerability.assumptions}</Section>
      )}
      {vulnerability.counterevidence.trim() !== "" && (
        <Section title="反证">{vulnerability.counterevidence}</Section>
      )}
      {vulnerability.severity_change_conditions.trim() !== "" && (
        <Section title="严重度变化条件">{vulnerability.severity_change_conditions}</Section>
      )}
    </article>
  );
}

function MetaRow({ label, value, mono = false }: MetaEntry) {
  return (
    <>
      <dt>{label}</dt>
      <dd className={mono ? "mono" : undefined}>{value}</dd>
    </>
  );
}

/** 报告模板里的 `- 字段：值` 列表项，值为空时整条省略。 */
function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  if (value.trim() === "") return null;
  return (
    <li>
      <span className="poc-fact-label">{label}：</span>
      <span className={mono ? "mono" : undefined}>{value}</span>
    </li>
  );
}

function Section({
  title,
  children,
  mono = false,
}: {
  title: string;
  children: string;
  mono?: boolean;
}) {
  if (children.trim() === "") return null;
  return (
    <section className="poc-section">
      <h3>{title}</h3>
      {mono ? <pre className="poc-code">{children}</pre> : <MarkdownText>{children}</MarkdownText>}
    </section>
  );
}
