import { AttackgraphError } from "@attackgraph/shared";
import { type Model, type ModelProvider, OpenAIProvider } from "@openai/agents";

/** Parsed `provider/model` reference from the task config. */
export interface ModelRef {
  provider: string;
  model: string;
}

export const DEFAULT_MODEL_PROVIDER = "openai";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";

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
