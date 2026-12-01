import type { AssetView, TaskAssetView } from "@attackgraph/ipc";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 任务资产页：按类型分组展示从攻击图推导出的资产。
 *
 * 资产是投影的派生物，不是独立数据源；刷新只是重新推导一次。
 */

export interface AssetPanelApi {
  assets(taskId: string): Promise<TaskAssetView>;
}

export interface AssetPanelProps {
  taskId: string;
  client: AssetPanelApi;
  /** 资产变化时递增，用于重取快照。 */
  refreshKey?: number;
  /** 首次加载完成时上报资产总数，供父级决定是否停留在本页。 */
  onLoaded?: (total: number) => void;
}

/** 展示顺序：先看目标面，再看基础设施，最后是凭据。 */
const KIND_ORDER: readonly string[] = [
  "domain",
  "endpoint",
  "tech_stack",
  "service",
  "host",
  "credential",
];

const KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({
  domain: "域名",
  endpoint: "API 接口",
  tech_stack: "技术栈",
  credential: "凭据",
  service: "端口与服务",
  host: "主机",
});

const CONFIDENCE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  confirmed: "已确认",
  inferred: "推断",
});

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export function AssetPanel({ taskId, client, refreshKey = 0, onLoaded }: AssetPanelProps) {
  const [data, setData] = useState<TaskAssetView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef(true);

  const load = useCallback(() => {
    setLoading(true);
    void client
      .assets(taskId)
      .then((next) => {
        if (!activeRef.current) return;
        setData(next);
        setError(null);
        onLoaded?.(countAssets(next));
      })
      .catch((reason: unknown) => {
        if (activeRef.current) setError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setLoading(false);
      });
  }, [client, taskId]);

  useEffect(() => {
    activeRef.current = true;
    load();
    return () => {
      activeRef.current = false;
    };
  }, [load, refreshKey]);

  const groups = data?.groups ?? {};
  const sections = KIND_ORDER.map((kind) => ({ kind, items: groups[kind] ?? [] })).filter(
    (section) => section.items.length > 0,
  );
  const total = sections.reduce((sum, section) => sum + section.items.length, 0);

  return (
    <div className="asset-panel">
      <header className="asset-panel-header">
        <h2>资产</h2>
        <div className="asset-panel-meta">
          <span>{loading && data === null ? "加载中…" : `${total} 项`}</span>
          <button type="button" className="button button-small" onClick={load} disabled={loading}>
            重新推导
          </button>
        </div>
      </header>

      {error !== null ? (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      ) : loading && data === null ? (
        <p className="ide-pane-hint">正在推导资产…</p>
      ) : total === 0 ? (
        <p className="ide-pane-hint">尚未从攻击图中推导出资产。</p>
      ) : (
        <div className="asset-sections">
          {sections.map((section) => (
            <section className="asset-section" key={section.kind}>
              <h3>
                {KIND_LABELS[section.kind]}
                <span className="asset-section-count">{section.items.length}</span>
              </h3>
              <ul className="asset-list">
                {section.items.map((asset) => (
                  <li className="asset-item" key={asset.id}>
                    <span className="asset-name mono" title={asset.name}>
                      {asset.name}
                    </span>
                    <span
                      className={`asset-confidence asset-confidence-${asset.confidence}`}
                      title={CONFIDENCE_LABELS[asset.confidence] ?? asset.confidence}
                    >
                      {CONFIDENCE_LABELS[asset.confidence] ?? asset.confidence}
                    </span>
                    {Object.keys(asset.attributes).length > 0 && (
                      <span className="asset-attrs" title={formatAttributes(asset)}>
                        {formatAttributes(asset)}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

function formatAttributes(asset: AssetView): string {
  return Object.entries(asset.attributes)
    .map(([key, value]) => `${key}: ${value}`)
    .join(" · ");
}

function countAssets(view: TaskAssetView): number {
  return Object.values(view.groups).reduce((sum, list) => sum + list.length, 0);
}
