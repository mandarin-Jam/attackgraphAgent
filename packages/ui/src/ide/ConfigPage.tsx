import type {
  GlobalConfigUpdate,
  GlobalConfigView,
  McpServerConfig,
  ModelCatalog,
  ModelProviderName,
} from "@attackgraph/shared";
import { MODEL_PROVIDERS } from "@attackgraph/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, logError, logInfo } from "../logs/log-store.js";
import { McpServersEditor } from "./McpServersEditor.js";

export interface ConfigPageApi {
  listModels(): Promise<ModelCatalog>;
  getConfig(): Promise<GlobalConfigView>;
  updateConfig(patch: GlobalConfigUpdate): Promise<GlobalConfigView>;
}

export interface ConfigPageProps {
  api: ConfigPageApi;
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
  mcpServers: McpServerConfig[];
}

const EMPTY_FORM: FormState = {
  provider: "",
  apiKey: "",
  baseUrl: "",
  sandboxImage: "",
  mcpServers: [],
};

/**
 * 配置页面：占据主工作区，编辑 `~/.config/attackgraph/config.yaml` 的全部字段。
 *
 * 密钥是只写的——读取时只告知是否已设置，输入框留空表示保持原值。
 */
export function ConfigPage({ api, onClose }: ConfigPageProps) {
  const [config, setConfig] = useState<GlobalConfigView | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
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
      mcpServers: next.mcp?.servers ?? [],
    });
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    void Promise.all([api.getConfig(), api.listModels()])
      .then(([next, models]) => {
        if (!activeRef.current) return;
        adopt(next);
        setCatalog(models);
        setError(null);
      })
      .catch((reason: unknown) => {
        logError("config", errorText(reason));
        if (!activeRef.current) return;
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
      // 整表替换；空数组表示清除 MCP 配置。
      mcp: { servers: form.mcpServers },
    };
    void api
      .updateConfig(patch)
      .then((next) => {
        logInfo("config", "配置已保存");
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
        logError("config", errorText(reason));
        if (activeRef.current) setError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setSaving(false);
      });
  }, [adopt, api, form]);

  const models = catalog?.models ?? [];
  const hasKey = config?.model?.has_api_key === true;
  const needsBaseUrl = form.provider === "openai-compatible";

  return (
    <div className="config-page">
      <header className="config-page-header">
        <button
          type="button"
          className="config-page-back"
          onClick={onClose}
          aria-label="返回"
          title="返回"
        >
          ←
        </button>
        <div className="config-page-header-actions">
          {saved && <span className="config-saved">已保存</span>}
          <button
            type="button"
            className="button button-primary"
            onClick={save}
            disabled={saving || loading}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </header>

      <div className="config-page-body">
        {config !== null && (
          <section className="config-section">
            <h3>配置文件</h3>
            <dl className="config-kv">
              <dt>路径</dt>
              <dd className="mono" title={config.path}>
                {config.path}
              </dd>
            </dl>
          </section>
        )}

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

        <section className="config-section">
          <h3>MCP 服务器</h3>
          <McpServersEditor
            servers={form.mcpServers}
            disabled={saving || loading}
            onChange={(mcpServers) => setForm((current) => ({ ...current, mcpServers }))}
          />
        </section>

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
        </section>

        {error !== null && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
