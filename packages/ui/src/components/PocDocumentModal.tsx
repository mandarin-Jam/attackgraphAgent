import type { Vulnerability } from "@attackgraph/reports";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { FIX_EFFORT_LABELS, SEVERITY_LABELS } from "./ReportPanel.js";

/** Read-only PoC document opened from the cross-task vulnerability board. */

const DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : DATE_FORMAT.format(date);
}

function DocumentField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="vuln-field">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export interface PocDocumentModalProps {
  taskName: string;
  vulnerability: Vulnerability;
  onClose: () => void;
}

export function PocDocumentModal({ taskName, vulnerability, onClose }: PocDocumentModalProps) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const copyPoc = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(vulnerability.poc_script_code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }, [vulnerability.poc_script_code]);

  const endpoint =
    vulnerability.endpoint === undefined
      ? "未指定"
      : `${vulnerability.method ?? "GET"} ${vulnerability.endpoint}`;
  const hasPocCode = vulnerability.poc_script_code.trim() !== "";

  return (
    <div className="modal-backdrop">
      <div className="modal modal-poc" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="modal-header">
          <div>
            <span className={`severity-badge severity-${vulnerability.severity}`}>
              {SEVERITY_LABELS[vulnerability.severity] ?? vulnerability.severity}
            </span>
            <h3 id={titleId}>{vulnerability.title}</h3>
            <p className="vuln-detail-meta mono" translate="no">
              {vulnerability.id}
              {vulnerability.cvss_score === undefined ? "" : ` · CVSS ${vulnerability.cvss_score}`}
              {vulnerability.cve === undefined ? "" : ` · ${vulnerability.cve}`}
              {vulnerability.cwe === undefined ? "" : ` · ${vulnerability.cwe}`}
            </p>
          </div>
          <button
            type="button"
            ref={closeRef}
            className="icon-button"
            aria-label="关闭 PoC 文档"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="poc-document">
          <dl className="vuln-fields">
            <DocumentField label="所属任务">{taskName}</DocumentField>
            <DocumentField label="目标">{vulnerability.target}</DocumentField>
            <DocumentField label="端点">
              <span className="mono" translate="no">
                {endpoint}
              </span>
            </DocumentField>
            <DocumentField label="漏洞描述">{vulnerability.description}</DocumentField>
            <DocumentField label="安全影响">{vulnerability.impact}</DocumentField>
            <DocumentField label="技术分析">{vulnerability.technical_analysis}</DocumentField>
            <DocumentField label="复现说明">{vulnerability.poc_description}</DocumentField>
            {hasPocCode && (
              <DocumentField label="PoC 代码">
                <pre className="vuln-code">{vulnerability.poc_script_code}</pre>
              </DocumentField>
            )}
            <DocumentField label="证据">{vulnerability.evidence}</DocumentField>
            <DocumentField label="修复建议">{vulnerability.remediation_steps}</DocumentField>
            <DocumentField label="修复成本">
              {FIX_EFFORT_LABELS[vulnerability.fix_effort] ?? vulnerability.fix_effort}
            </DocumentField>
            {vulnerability.assumptions.trim() !== "" && (
              <DocumentField label="前提假设">{vulnerability.assumptions}</DocumentField>
            )}
            {vulnerability.counterevidence.trim() !== "" && (
              <DocumentField label="反证">{vulnerability.counterevidence}</DocumentField>
            )}
            {vulnerability.severity_change_conditions.trim() !== "" && (
              <DocumentField label="严重度变化条件">
                {vulnerability.severity_change_conditions}
              </DocumentField>
            )}
            {vulnerability.code_locations.length > 0 && (
              <DocumentField label="代码位置">
                <ul className="vuln-locations">
                  {vulnerability.code_locations.map((location) => (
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
              </DocumentField>
            )}
            <DocumentField label="记录时间">
              <time dateTime={vulnerability.created_at}>
                {formatTimestamp(vulnerability.created_at)}
              </time>
            </DocumentField>
          </dl>
        </div>

        <footer className="modal-footer">
          {hasPocCode && (
            <button type="button" className="button" onClick={() => void copyPoc()}>
              {copied ? "已复制 PoC" : "复制 PoC"}
            </button>
          )}
          <button type="button" className="button button-primary" onClick={onClose}>
            关闭
          </button>
        </footer>
        <span className="visually-hidden" role="status">
          {copied ? "PoC 已复制到剪贴板" : ""}
        </span>
      </div>
    </div>
  );
}
