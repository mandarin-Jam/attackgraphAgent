import type {
  GlobalConfigUpdate,
  GlobalConfigView,
  ModelCatalog,
  ModelProviderName,
} from "@attackgraph/shared";
import { MODEL_PROVIDERS } from "@attackgraph/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { FloatingDialog } from "../components/FloatingDialog.js";

export interface ConfigDialogApi {
  listModels(): Promise<ModelCatalog>;
  getConfig(): Promise<GlobalConfigView>;
  updateConfig(patch: GlobalConfigUpdate): Promise<GlobalConfigView>;
  health?(): Promise<{ status: string }>;
}

export interface ConfigDialogProps {
  api: ConfigDialogApi;
  serverUrl?: string | undefined;
  onClose: () => void;
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = Object.freeze({
  deepseek: "DeepSeek",
  openai: "OpenAI",
  "openai-compatible": "OpenAI 兼容",
});

const PROVIDER_HINTS: Readonly<Record<string, string>> = Object.freeze({
  deepseek: "默认地址 https://api.deepseek.com/v1",
  openai: "默认地址 https://api.openai.com/v1",
  "openai-compatible": "必须填写网关地址",
});

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

interface FormState {
  provider: string;
  apiKey: string;
  baseUrl: string;
  sandboxImage: string;
}

const EMPTY_FORM: FormState = { provider: "", apiKey: "", baseUrl: "", sandboxImage: "" };

/**
 * 配置面板：编辑 `~/.config/attackgraph/config.yaml` 的全部字段。
 *
 * 密钥是只写的——读取时只告知是否已设置，输入框留空表示保持原值。
 */
export function ConfigDialog({ api, serverUrl, onClose }: ConfigDialogProps) {
  const [config, setConfig] = useState<GlobalConfigView | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [health, setHealth] = useState<string>("checking");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef(true);

  const adopt = useCallback((next: GlobalConfigView) => {
    setConfig(next);
    setForm({
      provider: next.model?.provider ?? "",
      apiKey: "",
      baseUrl: next.model?.base_url ?? "",
      sandboxImage: next.sandbox?.image ?? "",
    });
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    void Promise.all([
      api.getConfig(),
      api.listModels(),
      api.health === undefined ? Promise.resolve({ status: "ok" }) : api.health(),
    ])
      .then(([next, models, ping]) => {
        if (!activeRef.current) return;
        adopt(next);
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
  }, [adopt, api]);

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

  const save = useCallback(() => {
    setSaving(true);
    setSaved(false);
    const patch: GlobalConfigUpdate = {
      sandbox: { image: form.sandboxImage.trim() },
      model: {
        ...(form.provider === "" ? {} : { provider: form.provider as ModelProviderName }),
        base_url: form.baseUrl.trim(),
        // 留空 = 保留原密钥。
        ...(form.apiKey.trim() === "" ? {} : { api_key: form.apiKey.trim() }),
      },
    };
    void api
      .updateConfig(patch)
      .then((next) => {
        if (!activeRef.current) return;
        adopt(next);
        setSaved(true);
        setError(null);
        // 配置变更会影响可用模型，顺手刷新一次。
        return api.listModels().then((models) => {
          if (activeRef.current) setCatalog(models);
        });
      })
      .catch((reason: unknown) => {
        if (activeRef.current) setError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setSaving(false);
      });
  }, [adopt, api, form]);

  const clearKey = useCallback(() => {
    setSaving(true);
    void api
      .updateConfig({ model: { clear_api_key: true } })
      .then((next) => {
        if (!activeRef.current) return;
        adopt(next);
        setSaved(true);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (activeRef.current) setError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setSaving(false);
      });
  }, [adopt, api]);

  const models = catalog?.models ?? [];
  const catalogErrors = catalog?.errors ?? [];
  const hasKey = config?.model?.has_api_key === true;
  const needsBaseUrl = form.provider === "openai-compatible";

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
          <h3>运行环境</h3>
          <dl className="config-kv">
            <dt>后端</dt>
            <dd className={health === "ok" ? "config-ok" : "config-bad"}>
              {health === "checking" ? "连接中…" : health === "ok" ? "正常" : "不可达"}
            </dd>
            {serverUrl !== undefined && (
              <>
                <dt>地址</dt>
                <dd className="mono">{serverUrl}</dd>
              </>
            )}
            {config !== null && (
              <>
                <dt>配置文件</dt>
                <dd className="mono" title={config.path}>
                  {config.path}
                </dd>
              </>
            )}
          </dl>
        </section>

        <section className="config-section">
          <h3>模型</h3>
          <div className="config-form">
            <label className="config-field">
              <span>提供商</span>
              <select
                value={form.provider}
                onChange={(event) => setForm({ ...form, provider: event.target.value })}
              >
                <option value="">未设置</option>
                {MODEL_PROVIDERS.map((provider) => (
                  <option key={provider} value={provider}>
                    {PROVIDER_LABELS[provider] ?? provider}
                  </option>
                ))}
              </select>
              {form.provider !== "" && (
                <small className="config-hint">{PROVIDER_HINTS[form.provider]}</small>
              )}
            </label>

            <label className="config-field">
              <span>
                API Key
                {hasKey && <em className="config-set">已设置</em>}
              </span>
              <input
                type="password"
                value={form.apiKey}
                placeholder={hasKey ? "留空表示不修改" : "尚未设置"}
                autoComplete="off"
                onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
              />
            </label>

            <label className="config-field">
              <span>
                网关地址
                {needsBaseUrl && <em className="config-req">必填</em>}
              </span>
              <input
                type="text"
                value={form.baseUrl}
                placeholder={needsBaseUrl ? "https://your-gateway/v1" : "留空使用提供商默认地址"}
                onChange={(event) => setForm({ ...form, baseUrl: event.target.value })}
              />
            </label>
          </div>
        </section>

        <section className="config-section">
          <h3>沙箱</h3>
          <div className="config-form">
            <label className="config-field">
              <span>默认镜像</span>
              <input
                type="text"
                value={form.sandboxImage}
                placeholder="例如 attackgraph/toolset:latest（留空表示不使用沙箱）"
                onChange={(event) => setForm({ ...form, sandboxImage: event.target.value })}
              />
            </label>
          </div>
        </section>

        <div className="config-actions">
          <button
            type="button"
            className="button button-primary"
            onClick={save}
            disabled={saving || loading}
          >
            {saving ? "保存中…" : "保存"}
          </button>
          <button
            type="button"
            className="button button-small"
            onClick={clearKey}
            disabled={saving || !hasKey}
            title="删除已保存的 API Key"
          >
            清除密钥
          </button>
          <button type="button" className="button button-small" onClick={load} disabled={loading}>
            重新读取
          </button>
          {saved && <span className="config-saved">已保存</span>}
        </div>

        <section className="config-section">
          <h3>可用模型</h3>
          {loading && models.length === 0 ? (
            <p className="ide-pane-hint">正在读取模型列表…</p>
          ) : models.length === 0 ? (
            <p className="ide-pane-hint">没有发现可用模型。请在上方填写提供商与 API Key 后保存。</p>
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
