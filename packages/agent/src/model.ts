import { AttackgraphError, type ModelCatalog, type ModelCatalogEntry } from "@attackgraph/shared";
import { type Model, type ModelProvider, OpenAIProvider } from "@openai/agents";

/** Parsed `provider/model` reference from the task config. */
export interface ModelRef {
  provider: string;
  model: string;
}

export const DEFAULT_MODEL_PROVIDER = "openai";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

export interface ModelProviderEnv {
  OPENAI_API_KEY?: string | undefined;
  DEEPSEEK_API_KEY?: string | undefined;
  OPENAI_BASE_URL?: string | undefined;
  ATTACKGRAPH_MODEL_BASE_URL?: string | undefined;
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
  env: ModelProviderEnv = process.env,
): ModelProviderBundle {
  const ref = parseModelRef(modelRef);
  const baseURL = env.ATTACKGRAPH_MODEL_BASE_URL ?? env.OPENAI_BASE_URL;

  switch (ref.provider) {
    case "openai": {
      const apiKey = env.OPENAI_API_KEY;
      if (apiKey === undefined || apiKey.length === 0) {
        throw new AttackgraphError(
          "AGENT_ERROR",
          "OPENAI_API_KEY 未设置，无法初始化模型 provider",
          { provider: ref.provider },
        );
      }
      const provider = new OpenAIProvider({
        apiKey,
        ...(baseURL === undefined ? {} : { baseURL }),
        useResponses: true,
      });
      return { provider, modelName: ref.model, ref, useResponses: true };
    }
    case "openai-compatible": {
      const provider = new OpenAIProvider({
        apiKey: env.OPENAI_API_KEY ?? "not-needed",
        ...(baseURL === undefined ? {} : { baseURL }),
        useResponses: false,
      });
      return { provider, modelName: ref.model, ref, useResponses: false };
    }
    case "deepseek": {
      const apiKey = env.DEEPSEEK_API_KEY ?? env.OPENAI_API_KEY;
      if (apiKey === undefined || apiKey.length === 0) {
        throw new AttackgraphError(
          "AGENT_ERROR",
          "DEEPSEEK_API_KEY 未设置，无法初始化模型 provider",
          { provider: ref.provider },
        );
      }
      const provider = new OpenAIProvider({
        apiKey,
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
  env: ModelProviderEnv = process.env,
): Promise<{ model: Model; bundle: ModelProviderBundle }> {
  const bundle = createModelProvider(modelRef, env);
  const model = await bundle.provider.getModel(bundle.modelName);
  return { model, bundle };
}

/**
 * Infer the provider from a configured base URL. Custom gateways are treated
 * as `openai-compatible`, which is the provider `createModelProvider` uses for
 * Chat Completions endpoints that are not DeepSeek or OpenAI itself.
 */
export function inferModelProvider(baseUrl: string): string {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "openai-compatible";
  }
  if (host === "api.deepseek.com" || host.endsWith(".deepseek.com")) return "deepseek";
  if (host === "api.openai.com") return "openai";
  return "openai-compatible";
}

export interface ModelProviderTarget {
  provider: string;
  baseUrl: string;
  apiKey: string | undefined;
}

/**
 * Providers to query for `GET /models`, derived from the configured address
 * (and API keys when no address is set). Mirrors `createModelProvider` key
 * resolution so the listed models are usable by tasks.
 */
export function modelProviderTargets(env: ModelProviderEnv): ModelProviderTarget[] {
  const configuredBaseUrl = (env.ATTACKGRAPH_MODEL_BASE_URL ?? env.OPENAI_BASE_URL)?.trim();
  if (configuredBaseUrl !== undefined && configuredBaseUrl.length > 0) {
    const provider = inferModelProvider(configuredBaseUrl);
    const apiKey =
      provider === "deepseek" ? (env.DEEPSEEK_API_KEY ?? env.OPENAI_API_KEY) : env.OPENAI_API_KEY;
    return [{ provider, baseUrl: configuredBaseUrl, apiKey }];
  }

  const targets: ModelProviderTarget[] = [];
  if (env.OPENAI_API_KEY !== undefined && env.OPENAI_API_KEY.length > 0) {
    targets.push({ provider: "openai", baseUrl: OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY });
  }
  if (env.DEEPSEEK_API_KEY !== undefined && env.DEEPSEEK_API_KEY.length > 0) {
    targets.push({
      provider: "deepseek",
      baseUrl: DEEPSEEK_BASE_URL,
      apiKey: env.DEEPSEEK_API_KEY,
    });
  }
  return targets;
}

export interface ModelDiscoveryOptions {
  env?: ModelProviderEnv;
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
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const targets = modelProviderTargets(env);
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
      if (
        (apiKey === undefined || apiKey.length === 0) &&
        target.provider !== "openai-compatible"
      ) {
        const keyName = target.provider === "deepseek" ? "DEEPSEEK_API_KEY" : "OPENAI_API_KEY";
        errors.push({
          provider: target.provider,
          baseUrl: target.baseUrl,
          message: `${keyName} 未设置`,
        });
        return;
      }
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
