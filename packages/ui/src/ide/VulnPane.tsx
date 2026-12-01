import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IndexedVulnerability, VulnStats } from "../api/client.js";
import { SEVERITY_LABELS, SEVERITY_ORDER } from "../components/ReportPanel.js";

export interface VulnPaneClient {
  listVulnerabilities(query?: {
    severity?: string;
    scope?: "current" | "all";
    limit?: number;
  }): Promise<{ total: number; items: IndexedVulnerability[] }>;
  vulnerabilityStats?(scope?: "current" | "all"): Promise<VulnStats>;
}

export interface VulnPaneProps {
  client: VulnPaneClient;
  /** 选中漏洞时打开对应的报告视图。 */
  onSelect?: (vulnerability: IndexedVulnerability) => void;
  limit?: number;
}

const DEFAULT_LIMIT = 40;

/**
 * 侧边栏的漏洞列表。
 *
 * 只负责"列出来 + 按严重度过滤"，详细信息在右侧报告视图里看，
 * 因此这里保持紧凑：一行一条，严重度用色块表达。
 */
export function VulnPane({ client, onSelect, limit = DEFAULT_LIMIT }: VulnPaneProps) {
  const [items, setItems] = useState<IndexedVulnerability[]>([]);
  const [total, setTotal] = useState(0);
  const [severity, setSeverity] = useState<string>("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef(true);

  const load = useCallback(
    (nextSeverity: string) => {
      setLoading(true);
      void client
        .listVulnerabilities({
          scope: "all",
          limit,
          ...(nextSeverity === "all" ? {} : { severity: nextSeverity }),
        })
        .then((payload) => {
          if (!activeRef.current) return;
          setItems(Array.isArray(payload.items) ? payload.items : []);
          setTotal(totalOf(payload));
          setError(null);
        })
        .catch((reason: unknown) => {
          if (activeRef.current) setError(messageOf(reason));
        })
        .finally(() => {
          if (activeRef.current) setLoading(false);
        });
    },
    [client, limit],
  );

  useEffect(() => {
    activeRef.current = true;
    load(severity);
    return () => {
      activeRef.current = false;
    };
  }, [load, severity]);

  const countLabel = useMemo(() => {
    if (loading && items.length === 0) return "…";
    return total > items.length ? `${items.length}/${total}` : String(items.length);
  }, [items.length, loading, total]);

  return (
    <div className="ide-pane">
      <fieldset className="ide-vuln-filter" aria-label="按严重度筛选">
        <button
          type="button"
          className={`ide-vuln-chip${severity === "all" ? " is-active" : ""}`}
          onClick={() => setSeverity("all")}
        >
          全部 {countLabel}
        </button>
        {SEVERITY_ORDER.map((level) => (
          <button
            type="button"
            key={level}
            className={`ide-vuln-chip severity-${level}${severity === level ? " is-active" : ""}`}
            onClick={() => setSeverity(level)}
            title={SEVERITY_LABELS[level]}
          >
            {SEVERITY_LABELS[level]}
          </button>
        ))}
      </fieldset>

      {error !== null ? (
        <p className="ide-pane-hint ide-pane-error">{error}</p>
      ) : loading && items.length === 0 ? (
        <p className="ide-pane-hint">正在加载漏洞…</p>
      ) : items.length === 0 ? (
        <p className="ide-pane-hint">没有匹配的漏洞。</p>
      ) : (
        <ul className="ide-vuln-list">
          {items.map((item) => {
            const vulnerability = item.vulnerability;
            return (
              <li key={item.uid}>
                <button
                  type="button"
                  className="ide-vuln-item"
                  title={`${vulnerability.title}\n${item.taskName}`}
                  onClick={() => onSelect?.(item)}
                >
                  <span
                    className={`ide-vuln-severity severity-${vulnerability.severity}`}
                    role="img"
                    aria-label={SEVERITY_LABELS[vulnerability.severity] ?? vulnerability.severity}
                  />
                  <span className="ide-vuln-title">{vulnerability.title}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function totalOf(payload: { total?: unknown }): number {
  return typeof payload.total === "number" ? payload.total : 0;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}
