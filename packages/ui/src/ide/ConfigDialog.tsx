import type { ModelCatalog } from "@attackgraph/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { FloatingDialog } from "../components/FloatingDialog.js";

export interface ConfigDialogApi {
  listModels(): Promise<ModelCatalog>;
  health?(): Promise<{ status: string }>;
}

export interface ConfigDialogProps {
  api: ConfigDialogApi;
  /** 当前工作区根目录，用于展示；桌面壳会传入。 */
  workspaceRoot?: string | undefined;
  serverUrl?: string | undefined;
  onClose: () => void;
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * 配置面板：展示当前后端连接与可用模型。
 *
 * 目前只读——模型与密钥来自 ~/.config/attackgraph/config.yaml，
 * 由 CLI 写入；界面负责把"现在实际生效的是什么"讲清楚。
 */
export function ConfigDialog({ api, workspaceRoot, serverUrl, onClose }: ConfigDialogProps) {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [health, setHealth] = useState<string>("checking");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const activeRef = useRef(true);

  const load = useCallback(() => {
    setLoading(true);
    void Promise.all([
      api.listModels(),
      api.health === undefined ? Promise.resolve({ status: "ok" }) : api.health(),
    ])
      .then(([models, ping]) => {
        if (!activeRef.current) return;
        setCatalog(models);
        setHealth(ping.status);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (!activeRef.current) return;
        setHealth("down");
        setError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setLoading(false);
      });
  }, [api]);

  useEffect(() => {
    activeRef.current = true;
    load();
    return () => {
      activeRef.current = false;
    };
  }, [load]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const models = catalog?.models ?? [];
  const catalogErrors = catalog?.errors ?? [];

  return (
    <FloatingDialog titleId="config-dialog-title" className="config-dialog">
      <header className="floating-dialog-header">
        <h2 id="config-dialog-title">配置</h2>
        <button type="button" className="button button-small" onClick={onClose} title="关闭">
          ×
        </button>
      </header>

      <div className="config-body">
        <section className="config-section">
          <h3>后端</h3>
          <dl className="config-kv">
            <dt>状态</dt>
            <dd className={health === "ok" ? "config-ok" : "config-bad"}>
              {health === "checking" ? "连接中…" : health === "ok" ? "正常" : "不可达"}
            </dd>
            {serverUrl !== undefined && (
              <>
                <dt>地址</dt>
                <dd className="mono">{serverUrl}</dd>
              </>
            )}
            {workspaceRoot !== undefined && (
              <>
                <dt>工作区</dt>
                <dd className="mono" title={workspaceRoot}>
                  {workspaceRoot}
                </dd>
              </>
            )}
          </dl>
        </section>

        <section className="config-section">
          <h3>
            可用模型
            <button type="button" className="button button-small" onClick={load} disabled={loading}>
              重新获取
            </button>
          </h3>
          {loading && models.length === 0 ? (
            <p className="ide-pane-hint">正在读取模型列表…</p>
          ) : models.length === 0 ? (
            <p className="ide-pane-hint">
              没有发现可用模型。请先在 config.yaml 中配置 provider 与 api_key。
            </p>
          ) : (
            <ul className="config-model-list">
              {models.map((model) => (
                <li key={model.value}>
                  <span className="config-model-id mono">{model.model}</span>
                  <span className="config-model-owner">{model.provider}</span>
                </li>
              ))}
            </ul>
          )}
          {catalogErrors.length > 0 && (
            <ul className="config-error-list">
              {catalogErrors.map((item) => (
                <li key={`${item.provider}:${item.message}`}>
                  {item.provider}: {item.message}
                </li>
              ))}
            </ul>
          )}
        </section>

        {error !== null && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </FloatingDialog>
  );
}
