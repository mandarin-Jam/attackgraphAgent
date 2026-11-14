import type { Vulnerability } from "@attackgraph/reports";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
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

export interface ReportPanelProps {
  taskId: string;
  client: ReportPanelApi;
  /** Bumped by live `artifact.ready` events to refetch reports. */
  refreshKey?: number;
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

export function ReportPanel({ taskId, client, refreshKey = 0 }: ReportPanelProps) {
  const [data, setData] = useState<LoadedReports | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [severity, setSeverity] = useState<string>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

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

  const visible = useMemo(
    () =>
      severity === "all"
        ? vulnerabilities
        : vulnerabilities.filter((item) => item.severity === severity),
    [severity, vulnerabilities],
  );

  const selected = visible.find((item) => item.id === selectedId) ?? visible[0] ?? null;

  const retry = useCallback(() => setReloadKey((value) => value + 1), []);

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
            漏洞 <span className="muted small">{vulnerabilities.length}</span>
          </h3>
          <label className="canvas-control">
            <span>严重度</span>
            <select value={severity} onChange={(event) => setSeverity(event.target.value)}>
              <option value="all">全部</option>
              {SEVERITY_ORDER.map((level) => (
                <option value={level} key={level}>
                  {SEVERITY_LABELS[level]}
                </option>
              ))}
            </select>
          </label>
        </div>

        {vulnerabilities.length === 0 ? (
          <p className="empty-hint">尚未产生漏洞报告。</p>
        ) : visible.length === 0 ? (
          <p className="empty-hint">没有匹配当前严重度的漏洞。</p>
        ) : (
          <div className="report-vuln-layout">
            <ul className="vuln-list">
              {visible.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`vuln-item${selected?.id === item.id ? " vuln-item-active" : ""}`}
                    aria-pressed={selected?.id === item.id}
                    onClick={() => setSelectedId(item.id)}
                  >
                    <span className={`severity-badge severity-${item.severity}`}>
                      {SEVERITY_LABELS[item.severity] ?? item.severity}
                    </span>
                    <span className="vuln-item-title">{item.title}</span>
                    <span className="vuln-item-meta mono">
                      {item.id}
                      {item.cvss_score === undefined ? "" : ` · CVSS ${item.cvss_score}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>

            {selected !== null && (
              <article className="vuln-detail" key={selected.id}>
                <header>
                  <span className={`severity-badge severity-${selected.severity}`}>
                    {SEVERITY_LABELS[selected.severity] ?? selected.severity}
                  </span>
                  <h4>{selected.title}</h4>
                  <p className="muted small mono">
                    {selected.id}
                    {selected.cvss_score === undefined ? "" : ` · CVSS ${selected.cvss_score}`}
                    {selected.cve === undefined ? "" : ` · ${selected.cve}`}
                    {selected.cwe === undefined ? "" : ` · ${selected.cwe}`}
                  </p>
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
                            <span className="mono">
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
                  <DetailField label="记录时间">{selected.created_at}</DetailField>
                </dl>
              </article>
            )}
          </div>
        )}
      </section>

      <section className="report-artifacts" aria-label="产出物">
        <h3>
          产出物 <span className="muted small">{artifacts.length}</span>
        </h3>
        {artifacts.length === 0 ? (
          <p className="empty-hint">尚无产出物。</p>
        ) : (
          <table className="artifact-table">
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
                  <td className="mono">{artifact.name}</td>
                  <td>{formatBytes(artifact.bytes)}</td>
                  <td className="mono">{artifact.modifiedAt}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
