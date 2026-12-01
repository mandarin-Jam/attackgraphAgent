import { ASSET_KIND_LABELS, ASSET_KINDS, type Asset, type AssetKind } from "@attackgraph/shared";
import { useMemo } from "react";

export interface AssetPaneProps {
  /** `GET /api/tasks/:id/assets` 的 `groups` 字段；缺失时按空处理。 */
  assets: unknown;
  loading: boolean;
  error: string | null;
  onReference?: (asset: Asset) => void;
}

function isAsset(value: unknown): value is Asset {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { name?: unknown }).name === "string"
  );
}

/** 从服务端返回体里稳妥地取出按 kind 分组的资产，容忍字段缺失。 */
export function parseAssetGroups(payload: unknown): Record<AssetKind, Asset[]> {
  const empty = Object.fromEntries(ASSET_KINDS.map((kind) => [kind, [] as Asset[]])) as Record<
    AssetKind,
    Asset[]
  >;
  if (payload === null || typeof payload !== "object") return empty;
  const raw = (payload as { groups?: unknown }).groups;
  if (raw === null || typeof raw !== "object") return empty;

  for (const kind of ASSET_KINDS) {
    const list = (raw as Record<string, unknown>)[kind];
    if (Array.isArray(list)) empty[kind] = list.filter(isAsset);
  }
  return empty;
}

/** 侧边栏的任务资产树：域名、接口、技术栈等按类型分组。 */
export function AssetPane({ assets, loading, error, onReference }: AssetPaneProps) {
  const groups = useMemo(() => parseAssetGroups(assets), [assets]);
  const total = ASSET_KINDS.reduce((sum, kind) => sum + groups[kind].length, 0);

  if (error !== null) {
    return (
      <div className="ide-pane">
        <p className="ide-pane-hint ide-pane-error">{error}</p>
      </div>
    );
  }
  if (loading && total === 0) {
    return (
      <div className="ide-pane">
        <p className="ide-pane-hint">正在提取资产…</p>
      </div>
    );
  }
  if (total === 0) {
    return (
      <div className="ide-pane">
        <p className="ide-pane-hint">该任务还没有识别到资产。</p>
      </div>
    );
  }

  return (
    <div className="ide-pane">
      {ASSET_KINDS.map((kind) => {
        const list = groups[kind];
        if (list.length === 0) return null;
        return (
          <section className="ide-asset-group" key={kind}>
            <h3 className="ide-asset-group-title">
              {ASSET_KIND_LABELS[kind]}
              <span className="ide-asset-count">{list.length}</span>
            </h3>
            <ul className="ide-asset-list">
              {list.map((asset) => (
                <li key={asset.id}>
                  <button
                    type="button"
                    className="ide-asset-item"
                    title={asset.canonical}
                    onClick={() => onReference?.(asset)}
                  >
                    <span className="ide-asset-name">{asset.name}</span>
                    {asset.confidence === "confirmed" && (
                      <span className="ide-asset-confirmed" title="已确认">
                        ✓
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
