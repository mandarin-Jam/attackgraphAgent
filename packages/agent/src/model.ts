import {
  AttackgraphError,
  DEEPSEEK_BASE_URL,
  defaultModelBaseUrl,
  type ModelCatalog,
  type ModelCatalogEntry,
  type ModelProviderSettings,
  OPENAI_BASE_URL,
} from "@attackgraph/shared";
import { type Model, type ModelProvider, OpenAIProvider } from "@openai/agents";

export { DEEPSEEK_BASE_URL, OPENAI_BASE_URL };

/** Parsed `provider/model` reference from the task config. */
export interface ModelRef {
  provider: string;
  model: string;
}

export const DEFAULT_MODEL_PROVIDER = "openai";

function requireSettings(settings: ModelProviderSettings | undefined): ModelProviderSettings {
  if (settings === undefined || settings.apiKey.trim().length === 0) {
    throw new AttackgraphError(
      "AGENT_ERROR",
      "未配置模型 API Key，请在 ~/.config/attackgraph/config.yaml 设置 model.api_key",
    );
  }
  return settings;
}

function resolvedBaseUrl(settings: ModelProviderSettings): string | undefined {
  const configured = settings.baseUrl?.trim();
  return configured === undefined || configured.length === 0
    ? defaultModelBaseUrl(settings.provider)
    : configured;
}

/**
 * Parse `provider/model`. A bare model name is treated as an OpenAI model;
 * providers beyond the OpenAI-compatible family are rejected explicitly.
 */
export function parseModelRef(value: string): ModelRef {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "model must not be empty");
  }
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    return { provider: DEFAULT_MODEL_PROVIDER, model: trimmed };
  }
  const provider = trimmed.slice(0, slash);
  const model = trimmed.slice(slash + 1);
  if (provider.length === 0 || model.length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "model must be provider/model", {
      model: value,
    });
  }
  return { provider, model };
}

export interface ModelProviderBundle {
  provider: ModelProvider;
  modelName: string;
  ref: ModelRef;
  useResponses: boolean;
}

/**
 * AGT-1: build an OpenAI-compatible provider. `openai` uses the Responses API;
 * `openai-compatible` targets Chat Completions endpoints (self-hosted proxies).
 */
export function createModelProvider(
  modelRef: string,
  settings: ModelProviderSettings | undefined,
): ModelProviderBundle {
  const ref = parseModelRef(modelRef);
  const configured = requireSettings(settings);
  if (ref.provider !== configured.provider) {
    throw new AttackgraphError(
      "AGENT_ERROR",
      `任务模型 provider ${ref.provider} 与 config.yaml 的 model.provider ${configured.provider} 不一致`,
      { taskProvider: ref.provider, configuredProvider: configured.provider },
    );
  }
  const baseURL = resolvedBaseUrl(configured);

  switch (ref.provider) {
    case "openai": {
      const provider = new OpenAIProvider({
        apiKey: configured.apiKey,
        ...(baseURL === undefined ? {} : { baseURL }),
        useResponses: true,
      });
      return { provider, modelName: ref.model, ref, useResponses: true };
    }
    case "openai-compatible": {
      const provider = new OpenAIProvider({
        apiKey: configured.apiKey,
        ...(baseURL === undefined ? {} : { baseURL }),
        useResponses: false,
      });
      return { provider, modelName: ref.model, ref, useResponses: false };
    }
    case "deepseek": {
      const provider = new OpenAIProvider({
        apiKey: configured.apiKey,
        baseURL: baseURL ?? DEEPSEEK_BASE_URL,
        useResponses: false,
      });
      return { provider, modelName: ref.model, ref, useResponses: false };
    }
    default:
      throw new AttackgraphError("AGENT_ERROR", `不支持的模型 provider: ${ref.provider}`, {
        provider: ref.provider,
        supported: ["openai", "openai-compatible", "deepseek"],
      });
  }
}

/** Resolve the concrete SDK model object for a task model reference. */
export async function resolveModel(
  modelRef: string,
  settings: ModelProviderSettings | undefined,
): Promise<{ model: Model; bundle: ModelProviderBundle }> {
  const bundle = createModelProvider(modelRef, settings);
  const model = await bundle.provider.getModel(bundle.modelName);
  return { model, bundle };
}

export interface ModelProviderTarget {
  provider: string;
  baseUrl: string;
  apiKey: string | undefined;
}

/**
 * Providers to query for `GET /models`, derived from the single model block
 * in `config.yaml`. Mirrors `createModelProvider` resolution so listed models
 * are usable by tasks.
 */
export function modelProviderTargets(
  settings: ModelProviderSettings | undefined,
): ModelProviderTarget[] {
  if (settings === undefined || settings.apiKey.trim().length === 0) return [];
  const baseUrl = resolvedBaseUrl(settings);
  if (baseUrl === undefined) return [];
  return [{ provider: settings.provider, baseUrl, apiKey: settings.apiKey }];
}

export interface ModelDiscoveryOptions {
  config?: ModelProviderSettings;
  /** Test seam; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function parseModelIds(body: unknown): string[] {
  if (typeof body !== "object" || body === null) return [];
  const data = (body as { data?: unknown; models?: unknown }).data;
  const items = Array.isArray(data) ? data : (body as { models?: unknown }).models;
  if (!Array.isArray(items)) return [];
  const ids = new Set<string>();
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const id = (item as { id?: unknown; name?: unknown }).id;
    const name = (item as { name?: unknown }).name;
    const value = typeof id === "string" ? id : typeof name === "string" ? name : undefined;
    if (value !== undefined && value.trim().length > 0) ids.add(value.trim());
  }
  return [...ids];
}

/**
 * List models exposed by the configured OpenAI-compatible provider address.
 * Failures are reported per provider so one unreachable endpoint does not hide
 * models from the others.
 */
export async function discoverModels(options: ModelDiscoveryOptions = {}): Promise<ModelCatalog> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const targets = modelProviderTargets(options.config);
  const models: ModelCatalogEntry[] = [];
  const errors: ModelCatalog["errors"] = [];

  if (targets.length === 0) {
    errors.push({
      provider: "unknown",
      message: "未配置模型 API Key 或 Base URL，无法获取模型列表",
    });
    return { models, errors };
  }

  await Promise.all(
    targets.map(async (target) => {
      const apiKey = target.apiKey;
      try {
        const response = await fetchImpl(`${target.baseUrl.replace(/\/+$/, "")}/models`, {
          ...(apiKey === undefined || apiKey.length === 0
            ? {}
            : { headers: { authorization: `Bearer ${apiKey}` } }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const ids = parseModelIds(await response.json());
        if (ids.length === 0) {
          errors.push({
            provider: target.provider,
            baseUrl: target.baseUrl,
            message: "模型列表为空",
          });
          return;
        }
        for (const id of ids) {
          models.push({
            value: `${target.provider}/${id}`,
            provider: target.provider,
            model: id,
          });
        }
      } catch (error) {
        errors.push({
          provider: target.provider,
          baseUrl: target.baseUrl,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );

  models.sort((left, right) => left.value.localeCompare(right.value));
  return { models, errors };
}
