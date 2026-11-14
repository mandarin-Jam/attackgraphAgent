import { z } from "zod";
import { TASK_CONFIG_VERSION } from "./constants.js";
import { TaskModeSchema } from "./ontology.js";

export const BudgetSchema = z.strictObject({
  max_usd: z.number().positive(),
  max_turns: z.number().int().positive(),
});

export type Budget = z.infer<typeof BudgetSchema>;

/** Defaults applied when neither the CLI, task YAML, nor a profile provides a value. */
export const DEFAULT_BUDGET: Budget = Object.freeze({ max_usd: 20, max_turns: 200 });

export const ConcurrencySchema = z.strictObject({
  max_agents: z.number().int().positive(),
  max_sandboxes: z.number().int().positive(),
});

export type Concurrency = z.infer<typeof ConcurrencySchema>;

export const DEFAULT_CONCURRENCY: Concurrency = Object.freeze({
  max_agents: 4,
  max_sandboxes: 2,
});

export const SandboxResourcesSchema = z.strictObject({
  cpu: z.string().min(1).max(32),
  memory: z.string().min(1).max(32),
});

export type SandboxResources = z.infer<typeof SandboxResourcesSchema>;

const EXTRA_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*:(?:host-gateway|[0-9A-Fa-f:.]+)$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const SandboxConfigSchema = z.strictObject({
  image: z.string().min(1).max(512),
  resources: SandboxResourcesSchema.optional(),
  /** Docker `--add-host` entries, e.g. `host.docker.internal:host-gateway`. */
  extra_hosts: z.array(z.string().regex(EXTRA_HOST_PATTERN).max(512)).max(32).optional(),
  /** Environment variables injected into the sandbox container. */
  env: z.record(z.string().regex(ENV_NAME_PATTERN).max(256), z.string().max(8192)).optional(),
});

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

/** `task:` block of `attackgraph-task.yaml` (IMPLEMENTATION §2.5). */
export const TaskSpecSchema = z.strictObject({
  name: z.string().min(1).max(2000),
  targets: z.array(z.string().min(1)).min(1),
  mode: TaskModeSchema,
  model: z.string().min(1).max(200),
  /** Free-form task context (credentials, hints, token) shown to the agent. */
  description: z.string().max(4000).optional(),
  budget: BudgetSchema.optional(),
  concurrency: ConcurrencySchema.optional(),
  sandbox: SandboxConfigSchema.optional(),
});

export type TaskSpec = z.infer<typeof TaskSpecSchema>;

/**
 * Task config file. Profiles are referenced by name only and cannot be
 * inlined here (DESIGN F.8).
 */
export const TaskConfigFileSchema = z.strictObject({
  version: z.literal(TASK_CONFIG_VERSION),
  profile: z.string().min(1).max(64).optional(),
  task: TaskSpecSchema,
});

export type TaskConfigFile = z.infer<typeof TaskConfigFileSchema>;

/** Profile definition in `~/.config/attackgraph/config.yaml`. */
export const ProfileSchema = z.strictObject({
  budget: BudgetSchema.optional(),
  concurrency: ConcurrencySchema.optional(),
});

export type Profile = z.infer<typeof ProfileSchema>;

/** Global cross-task limits (DESIGN F.2.3). */
export const GlobalLimitsSchema = z.strictObject({
  max_concurrent_tasks: z.number().int().positive(),
  max_total_agents: z.number().int().positive(),
  max_total_sandboxes: z.number().int().positive(),
});

export type GlobalLimits = z.infer<typeof GlobalLimitsSchema>;

export const ProfilesSchema = z.record(z.string().min(1).max(64), ProfileSchema);

export type Profiles = z.infer<typeof ProfilesSchema>;

/** Body accepted by `PUT /api/config/profiles`. */
export const ProfilesUpdateSchema = z.strictObject({ profiles: ProfilesSchema });

export const GlobalConfigSchema = z.strictObject({
  profiles: ProfilesSchema.default({}),
  limits: GlobalLimitsSchema,
});

export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

/** Defaults for `~/.config/attackgraph/config.yaml`. */
export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = Object.freeze({
  profiles: {},
  limits: {
    max_concurrent_tasks: 2,
    max_total_agents: 8,
    max_total_sandboxes: 4,
  },
});
