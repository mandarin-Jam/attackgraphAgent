import { z } from "zod";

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

/** Mirrors `TASK_RUN_DIRS.workspace` in `@attackgraph/reports` without a dep. */
export const WORKSPACE_DIR_NAME = "workspace";
/** Local task attachments are staged under `runs/<task>/workspace/attachments`. */
export const ATTACHMENTS_DIR_NAME = "attachments";
/** Absolute container path the task workspace is bind-mounted at. */
export const SANDBOX_WORKSPACE_DIR = "/workspace";

/**
 * A local file the user attached while creating the task. The path is the
 * host-side source read once at creation; only the name is used after staging.
 */
export const TaskAttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  path: z.string().min(1).max(4096),
});
export type TaskAttachment = z.infer<typeof TaskAttachmentSchema>;

/** A staged attachment as reported back to the GUI. */
export interface StagedAttachment {
  name: string;
  bytes: number;
  /** Absolute path inside the task container, e.g. `/workspace/attachments/x.txt`. */
  containerPath: string;
}

export const UploadAttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  content: z.string().min(1),
  encoding: z.enum(["utf8", "base64"]),
});
export type UploadAttachment = z.infer<typeof UploadAttachmentSchema>;

export const TaskAttachmentUploadSchema = z.object({
  taskId: z.string().min(1).max(128),
  files: z.array(UploadAttachmentSchema).min(1).max(64),
});
export type TaskAttachmentUpload = z.infer<typeof TaskAttachmentUploadSchema>;

/**
 * Collapse a filename to one flat, traversal-free path segment. Returns
 * `undefined` when nothing usable remains.
 */
export function safeAttachmentName(name: string): string | undefined {
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base
    .replace(/[\p{Cc}<>:"|?*]/gu, "_")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return undefined;
  return cleaned.slice(0, 200);
}

/**
 * Map upload order to unique, collision-free names. A duplicate basename gets a
 * ` (n)` suffix before its extension, matching common desktop behaviour.
 */
export function uniqueAttachmentNames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((raw, index) => {
    const base = safeAttachmentName(raw) ?? `attachment-${index + 1}`;
    if (!used.has(base)) {
      used.add(base);
      return base;
    }
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    let suffix = 1;
    let candidate = `${stem} (${suffix})${ext}`;
    while (used.has(candidate)) {
      suffix += 1;
      candidate = `${stem} (${suffix})${ext}`;
    }
    used.add(candidate);
    return candidate;
  });
}

/** Task creation payload. The GUI submits this directly; there is no YAML file
 * wrapper or version field. Tasks always run as multi-agent.
 */
export const TaskSpecSchema = z.strictObject({
  name: z.string().min(1).max(2000),
  targets: z.array(z.string().min(1)).min(1),
  model: z.string().min(1).max(200),
  /** Free-form task context (credentials, hints, token) shown to the agent. */
  description: z.string().max(4000).optional(),
  sandbox: SandboxConfigSchema.optional(),
  /** Local files copied into `workspace/attachments/` once the run dir exists. */
  attachments: z.array(TaskAttachmentSchema).max(64).optional(),
});

export type TaskSpec = z.infer<typeof TaskSpecSchema>;

/**
 * `tasks:create` input: the task spec plus control over whether the service
 * starts the loop immediately. Deferred start lets the GUI stage attachments
 * so they land in the agent's opening prompt instead of a later run.
 */
export const TaskCreateRequestSchema = z.object({
  spec: TaskSpecSchema,
  start: z.boolean().optional(),
});
export type TaskCreateRequest = z.infer<typeof TaskCreateRequestSchema>;

/** `sandbox:` block of `~/.config/attackgraph/config.yaml`. */
export const GlobalSandboxConfigSchema = z.strictObject({
  /** Default toolset image; omitted means tasks without `sandbox.image` get no sandbox. */
  image: z.string().min(1).max(512).optional(),
});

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

/** Server/tool name used as a prefix for MCP tools, e.g. `files_read_file`. */
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const MCP_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MCP_ARG = z.string().max(4096);

const McpServerBaseFields = {
  /** Prefix for the server's tools; must be unique within the config. */
  name: z.string().regex(MCP_SERVER_NAME_PATTERN, "名称只能含字母、数字、下划线和短横线"),
  /** Default true: connect on task start and expose this server's tools. */
  enabled: z.boolean().optional(),
  /** Extra environment variables for the launched process or HTTP headers. */
  env: z.record(z.string().regex(MCP_ENV_NAME_PATTERN).max(256), z.string().max(8192)).optional(),
  /** Optional tool allowlist; when set only these MCP tool names are exposed. */
  tools: z.array(z.string().min(1).max(200)).max(256).optional(),
};

/**
 * One MCP server. Transport is chosen by which block is present:
 * `command` → stdio (spawned in the sandbox), `url` + `transport` → network.
 */
export const McpServerConfigSchema = z
  .strictObject({
    ...McpServerBaseFields,
    /** stdio: executable to launch, e.g. `npx` or `/usr/bin/node`. */
    command: z.string().min(1).max(1024).optional(),
    /** stdio: arguments for `command`. */
    args: z.array(MCP_ARG).max(256).optional(),
    /** http/sse: full endpoint URL. */
    url: z.string().url().max(2048).optional(),
    /** Network transport for `url`; defaults to `http` (streamable HTTP). */
    transport: z.enum(["http", "sse"]).optional(),
  })
  .superRefine((value, context) => {
    const hasCommand = value.command !== undefined;
    const hasUrl = value.url !== undefined;
    if (hasCommand === hasUrl) {
      context.addIssue({
        code: "custom",
        path: ["command"],
        message: "MCP 服务器必须且只能配置 command（stdio）或 url（http/sse）之一",
      });
    }
    if (hasCommand && value.transport !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["transport"],
        message: "command 型服务器不能设置 transport",
      });
    }
  });

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

/** Shared validation for the MCP block: unique server names. */
function refineMcpServers(servers: readonly { name: string }[], context: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const server of servers) {
    if (seen.has(server.name)) {
      context.addIssue({
        code: "custom",
        path: ["mcp", "servers"],
        message: `MCP 服务器名称重复：${server.name}`,
      });
      return;
    }
    seen.add(server.name);
  }
}

/** Per-user application config (`~/.config/attackgraph/config.yaml`). */
export const GlobalConfigSchema = z
  .strictObject({
    sandbox: GlobalSandboxConfigSchema.optional(),
    model: GlobalModelConfigSchema.optional(),
    mcp: z
      .strictObject({
        servers: z.array(McpServerConfigSchema).max(32).default([]),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    if (value.mcp !== undefined) refineMcpServers(value.mcp.servers, context);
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
  /** MCP servers are returned as configured (they hold no model secrets). */
  mcp: z
    .strictObject({
      servers: z.array(McpServerConfigSchema),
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
export const GlobalConfigUpdateSchema = z
  .strictObject({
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
    /**
     * Full replacement of the MCP block. Omitting `mcp` keeps the current value;
     * `servers: []` clears it.
     */
    mcp: z
      .strictObject({
        servers: z.array(McpServerConfigSchema).max(32),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    if (value.mcp !== undefined) refineMcpServers(value.mcp.servers, context);
  });

export type GlobalConfigUpdate = z.infer<typeof GlobalConfigUpdateSchema>;
