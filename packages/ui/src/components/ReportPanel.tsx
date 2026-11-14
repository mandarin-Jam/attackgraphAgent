import type { Vulnerability } from "@attackgraph/reports";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useState } from "react";
import type { ArtifactEntry, TaskReports } from "../api/client.js";

/** UI-6: task summary, vulnerability list/detail, and artifact index viewer. */

export interface ReportPanelApi {
  reports(taskId: string): Promise<TaskReports>;
  artifacts(taskId: string): Promise<{ taskId: string; artifacts: ArtifactEntry[] }>;
}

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

/**
 * `Intl.NumberFormat` keeps counts locale-correct without hardcoded separators.
 */
const NUMBER_FORMAT = new Intl.NumberFormat("zh-CN");

export function severityRank(severity: string): number {
  const index = SEVERITY_ORDER.indexOf(severity as (typeof SEVERITY_ORDER)[number]);
  return index === -1 ? SEVERITY_ORDER.length : index;
}

export function sortVulnerabilities(items: readonly Vulnerability[]): Vulnerability[] {
  return [...items].sort((left, right) => {
    const bySeverity = severityRank(left.severity) - severityRank(right.severity);
    if (bySeverity !== 0) return bySeverity;
    return (right.cvss_score ?? 0) - (left.cvss_score ?? 0);
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : DATE_FORMAT.format(date);
}

export interface ReportPanelProps {
  taskId: string;
  client: ReportPanelApi;
  /** Bumped by live `artifact.ready` events to refetch reports. */
  refreshKey?: number;
  /** Opened from the cross-task vulnerability board. */
  initialVulnerabilityId?: string;
}

interface LoadedReports {
  reports: TaskReports;
  artifacts: ArtifactEntry[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function DetailField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="vuln-field">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function ReportPanel({
  taskId,
  client,
  refreshKey = 0,
  initialVulnerabilityId,
}: ReportPanelProps) {
  const [data, setData] = useState<LoadedReports | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialVulnerabilityId ?? null);
  const [severity, setSeverity] = useState<string>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);
  const severityId = useId();
  const resultsId = useId();

  // biome-ignore lint/correctness/useExhaustiveDependencies: taskId, refreshKey, and reloadKey intentionally retrigger the fetch
  useEffect(() => {
    let active = true;
    setLoading(true);
    void Promise.all([client.reports(taskId), client.artifacts(taskId)])
      .then(([reports, artifacts]) => {
        if (!active) return;
        setData({ reports, artifacts: artifacts.artifacts });
        setError(null);
      })
      .catch((reason: unknown) => {
        if (active) setError(messageOf(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [client, taskId, refreshKey, reloadKey]);

  const vulnerabilities = useMemo(
    () => (data === null ? [] : sortVulnerabilities(data.reports.vulnerabilities)),
    [data],
  );

  const severityCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of vulnerabilities) {
      counts.set(item.severity, (counts.get(item.severity) ?? 0) + 1);
    }
    return counts;
  }, [vulnerabilities]);

  const visible = useMemo(
    () =>
      severity === "all"
        ? vulnerabilities
        : vulnerabilities.filter((item) => item.severity === severity),
    [severity, vulnerabilities],
  );

  const selected = visible.find((item) => item.id === selectedId) ?? visible[0] ?? null;

  const retry = useCallback(() => setReloadKey((value) => value + 1), []);

  const copyPoc = useCallback(async (item: Vulnerability) => {
    try {
      await navigator.clipboard.writeText(item.poc_script_code);
      setCopied(item.id);
    } catch {
      setCopied(null);
    }
  }, []);

  if (loading && data === null) {
    return (
      <div className="report-panel">
        <p className="empty-hint" role="status">
          正在加载报告…
        </p>
      </div>
    );
  }

  if (error !== null && data === null) {
    return (
      <div className="report-panel">
        <div className="alert alert-error" role="alert">
          {error}
          <button type="button" className="button button-small" onClick={retry}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const summary = data?.reports.summary ?? null;
  const artifacts = data?.artifacts ?? [];

  return (
    <div className="report-panel">
      <section className="report-summary-panel" aria-label="任务总结">
        <h3>任务总结</h3>
        {summary === null || summary.trim() === "" ? (
          <p className="empty-hint">尚无任务总结。</p>
        ) : (
          <pre className="report-summary">{summary}</pre>
        )}
      </section>

      <section className="report-vulns" aria-label="漏洞列表">
        <div className="report-vulns-heading">
          <h3>
            漏洞
            <span className="report-heading-count" aria-hidden="true">
              {NUMBER_FORMAT.format(vulnerabilities.length)}
            </span>
            <span className="visually-hidden">，共 {vulnerabilities.length} 条</span>
          </h3>
          <label className="canvas-control" htmlFor={severityId}>
            <span>严重度</span>
            <select
              id={severityId}
              name="severity-filter"
              value={severity}
              onChange={(event) => setSeverity(event.target.value)}
            >
              <option value="all">全部（{vulnerabilities.length}）</option>
              {SEVERITY_ORDER.map((level) => (
                <option value={level} key={level}>
                  {SEVERITY_LABELS[level]}（{severityCounts.get(level) ?? 0}）
                </option>
              ))}
            </select>
          </label>
        </div>

        <p className="visually-hidden" id={resultsId} role="status">
          {severity === "all"
            ? `显示全部 ${visible.length} 条漏洞`
            : `显示 ${visible.length} 条${SEVERITY_LABELS[severity] ?? severity}漏洞`}
        </p>

        {vulnerabilities.length === 0 ? (
          <p className="empty-hint">尚未产生漏洞报告。</p>
        ) : visible.length === 0 ? (
          <p className="empty-hint">没有匹配当前严重度的漏洞。</p>
        ) : (
          <div className="report-vuln-layout">
            <ul className="vuln-list" aria-describedby={resultsId}>
              {visible.map((item) => (
                <li key={item.id} className="vuln-list-item">
                  <button
                    type="button"
                    className={`vuln-item${selected?.id === item.id ? " vuln-item-active" : ""}`}
                    aria-pressed={selected?.id === item.id}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <span className={`severity-badge severity-${item.severity}`}>
                      {SEVERITY_LABELS[item.severity] ?? item.severity}
                    </span>
                    <span className="vuln-item-title" title={item.title}>
                      {item.title}
                    </span>
                    <span className="vuln-item-meta mono" translate="no">
                      {item.id}
                      {item.cvss_score === undefined ? "" : ` · CVSS ${item.cvss_score}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>

            {selected !== null && (
              <article
                className="vuln-detail"
                key={selected.id}
                aria-labelledby={`vuln-title-${selected.id}`}
              >
                <header>
                  <span className={`severity-badge severity-${selected.severity}`}>
                    {SEVERITY_LABELS[selected.severity] ?? selected.severity}
                  </span>
                  <h4 id={`vuln-title-${selected.id}`}>{selected.title}</h4>
                  <p className="vuln-detail-meta mono" translate="no">
                    {selected.id}
                    {selected.cvss_score === undefined ? "" : ` · CVSS ${selected.cvss_score}`}
                    {selected.cve === undefined ? "" : ` · ${selected.cve}`}
                    {selected.cwe === undefined ? "" : ` · ${selected.cwe}`}
                  </p>
                  {selected.poc_script_code.trim() !== "" && (
                    <button
                      type="button"
                      className="button button-small vuln-copy"
                      onClick={() => void copyPoc(selected)}
                    >
                      {copied === selected.id ? "已复制 PoC" : "复制 PoC"}
                    </button>
                  )}
                  <span className="visually-hidden" role="status">
                    {copied === selected.id ? "PoC 已复制到剪贴板" : ""}
                  </span>
                </header>

                <dl className="vuln-fields">
                  <DetailField label="描述">{selected.description}</DetailField>
                  <DetailField label="目标">{selected.target}</DetailField>
                  <DetailField label="安全影响">{selected.impact}</DetailField>
                  <DetailField label="技术分析">{selected.technical_analysis}</DetailField>
                  <DetailField label="复现说明">{selected.poc_description}</DetailField>
                  {selected.poc_script_code.trim() !== "" && (
                    <DetailField label="PoC 代码">
                      <pre className="vuln-code">{selected.poc_script_code}</pre>
                    </DetailField>
                  )}
                  <DetailField label="证据">{selected.evidence}</DetailField>
                  <DetailField label="修复建议">{selected.remediation_steps}</DetailField>
                  <DetailField label="修复成本">
                    {FIX_EFFORT_LABELS[selected.fix_effort] ?? selected.fix_effort}
                  </DetailField>
                  <DetailField label="端点">
                    {selected.endpoint === undefined
                      ? "未指定"
                      : `${selected.method ?? "GET"} ${selected.endpoint}`}
                  </DetailField>
                  {selected.assumptions.trim() !== "" && (
                    <DetailField label="前提假设">{selected.assumptions}</DetailField>
                  )}
                  {selected.counterevidence.trim() !== "" && (
                    <DetailField label="反证">{selected.counterevidence}</DetailField>
                  )}
                  {selected.severity_change_conditions.trim() !== "" && (
                    <DetailField label="严重度变化条件">
                      {selected.severity_change_conditions}
                    </DetailField>
                  )}
                  {selected.code_locations.length > 0 && (
                    <DetailField label="代码位置">
                      <ul className="vuln-locations">
                        {selected.code_locations.map((location) => (
                          <li key={`${location.file}:${location.line ?? 0}`}>
                            <span className="mono" translate="no">
                              {location.file}
                              {location.line === undefined ? "" : `:${location.line}`}
                              {location.end_line === undefined ? "" : `-${location.end_line}`}
                            </span>
                            {location.snippet === undefined || location.snippet === "" ? null : (
                              <pre className="vuln-code">{location.snippet}</pre>
                            )}
                          </li>
                        ))}
                      </ul>
                    </DetailField>
                  )}
                  <DetailField label="记录时间">
                    <time dateTime={selected.created_at}>
                      {formatTimestamp(selected.created_at)}
                    </time>
                  </DetailField>
                </dl>
              </article>
            )}
          </div>
        )}
      </section>

      <section className="report-artifacts" aria-label="产出物">
        <h3>
          产出物
          <span className="report-heading-count" aria-hidden="true">
            {NUMBER_FORMAT.format(artifacts.length)}
          </span>
          <span className="visually-hidden">，共 {artifacts.length} 个文件</span>
        </h3>
        {artifacts.length === 0 ? (
          <p className="empty-hint">尚无产出物。</p>
        ) : (
          <table className="artifact-table">
            <caption className="visually-hidden">产出物文件列表</caption>
            <thead>
              <tr>
                <th scope="col">类型</th>
                <th scope="col">文件</th>
                <th scope="col">大小</th>
                <th scope="col">更新时间</th>
              </tr>
            </thead>
            <tbody>
              {artifacts.map((artifact) => (
                <tr key={`${artifact.kind}/${artifact.name}`}>
                  <td>{artifact.kind}</td>
                  <td className="mono" translate="no">
                    {artifact.name}
                  </td>
                  <td>{formatBytes(artifact.bytes)}</td>
                  <td>
                    <time className="mono" dateTime={artifact.modifiedAt}>
                      {formatTimestamp(artifact.modifiedAt)}
                    </time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
