import { z } from "zod";
import { TASK_CONFIG_VERSION } from "./constants.js";

const EXTRA_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*:(?:host-gateway|[0-9A-Fa-f:.]+)$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const SandboxConfigSchema = z.strictObject({
  image: z.string().min(1).max(512),
  /** Docker `--add-host` entries, e.g. `host.docker.internal:host-gateway`. */
  extra_hosts: z.array(z.string().regex(EXTRA_HOST_PATTERN).max(512)).max(32).optional(),
  /** Environment variables injected into the sandbox container. */
  env: z.record(z.string().regex(ENV_NAME_PATTERN).max(256), z.string().max(8192)).optional(),
});

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

/**
 * `task:` block of `attackgraph-task.yaml` (IMPLEMENTATION §2.5). Tasks always
 * run as multi-agent; there is no mode field.
 */
export const TaskSpecSchema = z.strictObject({
  name: z.string().min(1).max(2000),
  targets: z.array(z.string().min(1)).min(1),
  model: z.string().min(1).max(200),
  /** Free-form task context (credentials, hints, token) shown to the agent. */
  description: z.string().max(4000).optional(),
  sandbox: SandboxConfigSchema.optional(),
});

export type TaskSpec = z.infer<typeof TaskSpecSchema>;

/** Task config file. */
export const TaskConfigFileSchema = z.strictObject({
  version: z.literal(TASK_CONFIG_VERSION),
  task: TaskSpecSchema,
});

export type TaskConfigFile = z.infer<typeof TaskConfigFileSchema>;

/** `sandbox:` block of `~/.config/attackgraph/config.yaml`. */
export const GlobalSandboxConfigSchema = z.strictObject({
  /** Default toolset image; omitted means tasks without `sandbox.image` get no sandbox. */
  image: z.string().min(1).max(512).optional(),
});

export type GlobalSandboxConfig = z.infer<typeof GlobalSandboxConfigSchema>;

export const MODEL_PROVIDERS = ["deepseek", "openai", "openai-compatible"] as const;
export const ModelProviderNameSchema = z.enum(MODEL_PROVIDERS);
export type ModelProviderName = z.infer<typeof ModelProviderNameSchema>;

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

export function defaultModelBaseUrl(provider: string): string | undefined {
  if (provider === "deepseek") return DEEPSEEK_BASE_URL;
  if (provider === "openai") return OPENAI_BASE_URL;
  return undefined;
}

/** `model:` block of `~/.config/attackgraph/config.yaml`. */
export const GlobalModelConfigSchema = z
  .strictObject({
    provider: ModelProviderNameSchema,
    /** Secret stored only in the per-user config file (mode 0600). */
    api_key: z.string().trim().min(1).max(8192).optional(),
    /** Gateway address; defaults to the selected provider's public endpoint. */
    base_url: z.string().trim().url().max(2048).optional(),
  })
  .superRefine((value, context) => {
    if (value.provider === "openai-compatible" && value.base_url === undefined) {
      context.addIssue({
        code: "custom",
        path: ["base_url"],
        message: "openai-compatible provider 必须配置 base_url",
      });
    }
  });

export type GlobalModelConfig = z.infer<typeof GlobalModelConfigSchema>;

/** Runtime-facing model settings, independent of the YAML field names. */
export interface ModelProviderSettings {
  provider: string;
  apiKey: string;
  baseUrl?: string | undefined;
}

export function toModelProviderSettings(
  config: GlobalModelConfig | undefined,
): ModelProviderSettings | undefined {
  if (config === undefined || config.api_key === undefined) return undefined;
  return {
    provider: config.provider,
    apiKey: config.api_key,
    ...(config.base_url === undefined ? {} : { baseUrl: config.base_url }),
  };
}

/** Per-user application config (`~/.config/attackgraph/config.yaml`). */
export const GlobalConfigSchema = z.strictObject({
  sandbox: GlobalSandboxConfigSchema.optional(),
  model: GlobalModelConfigSchema.optional(),
});

export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

/**
 * `GET /api/config` 的返回体：把配置交给界面时**永远不带明文密钥**，
 * 只说明"是否已设置"。写入走 `PUT /api/config`，密钥字段留空表示不修改。
 */
export const GlobalConfigViewSchema = z.strictObject({
  path: z.string().min(1),
  sandbox: z
    .strictObject({
      image: z.string().optional(),
    })
    .optional(),
  model: z
    .strictObject({
      provider: ModelProviderNameSchema.optional(),
      base_url: z.string().optional(),
      /** 是否已保存密钥；真实值不出进程。 */
      has_api_key: z.boolean(),
    })
    .optional(),
});

export type GlobalConfigView = z.infer<typeof GlobalConfigViewSchema>;

/**
 * `PUT /api/config` 的请求体。
 *
 * - `api_key` 省略或为空字符串 = 保留原密钥
 * - `clear_api_key: true` = 显式删除密钥
 */
export const GlobalConfigUpdateSchema = z.strictObject({
  sandbox: z
    .strictObject({
      image: z.string().max(512).optional(),
    })
    .optional(),
  model: z
    .strictObject({
      provider: ModelProviderNameSchema.optional(),
      api_key: z.string().max(8192).optional(),
      base_url: z.string().max(2048).optional(),
      clear_api_key: z.boolean().optional(),
    })
    .optional(),
});

export type GlobalConfigUpdate = z.infer<typeof GlobalConfigUpdateSchema>;
