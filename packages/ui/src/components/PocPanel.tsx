import type { Vulnerability } from "@attackgraph/reports";
import { useMemo } from "react";
import type { IndexedVulnerability } from "../api/client.js";

/**
 * 漏洞详情：直接展示 PoC 文档。
 *
 * 取代原先复用 web 报告页（任务总结 + 漏洞列表 + 详情三段）的做法 ——
 * 桌面端从漏洞栏点进来时，需要看的只有这一条漏洞的 PoC。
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

interface MetaEntry {
  label: string;
  value: string;
}

function metaEntries(vulnerability: Vulnerability): MetaEntry[] {
  const request = requestLine(vulnerability);
  const entries: MetaEntry[] = [
    { label: "目标", value: vulnerability.target },
    { label: "请求", value: request },
    { label: "CVE", value: vulnerability.cve ?? "" },
    { label: "CWE", value: vulnerability.cwe ?? "" },
    { label: "CVSS", value: vulnerability.cvss_score?.toFixed(1) ?? "" },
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
          <MetaRow key={entry.label} label={entry.label} value={entry.value} />
        ))}
        <dt>收录时间</dt>
        <dd>{formatTime(item.indexedAt)}</dd>
      </dl>

      <Section title="描述">{vulnerability.description}</Section>
      <Section title="安全影响">{vulnerability.impact}</Section>
      <Section title="技术分析">{vulnerability.technical_analysis}</Section>

      <Section title="PoC 说明">{vulnerability.poc_description}</Section>
      <Section title="PoC 代码" mono>
        {vulnerability.poc_script_code}
      </Section>

      <Section title="证据">{vulnerability.evidence}</Section>
      <Section title="修复建议">{vulnerability.remediation_steps}</Section>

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

function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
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
      {mono ? <pre className="poc-code">{children}</pre> : <p className="poc-text">{children}</p>}
    </section>
  );
}
