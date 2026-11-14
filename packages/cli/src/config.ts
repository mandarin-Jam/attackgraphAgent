import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Budget,
  BudgetSchema,
  type Concurrency,
  ConcurrencySchema,
  formatZodError,
  type GlobalConfig,
  GlobalConfigSchema,
  type Profile,
  ProfileSchema,
  type SandboxConfig,
  type TaskConfigFile,
  TaskConfigFileSchema,
  type TaskMode,
  type TaskSpec,
  TaskSpecSchema,
} from "@attackgraph/shared";
import { parse as parseYaml } from "yaml";

/** Defaults applied when neither the CLI, task YAML, nor a profile provides a value. */
export const DEFAULT_BUDGET: Budget = Object.freeze({ max_usd: 20, max_turns: 200 });
export const DEFAULT_CONCURRENCY: Concurrency = Object.freeze({
  max_agents: 4,
  max_sandboxes: 2,
});

/** Design example defaults for `~/.config/attackgraph/config.yaml`. */
export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = Object.freeze({
  profiles: {},
  limits: {
    max_concurrent_tasks: 2,
    max_total_agents: 8,
    max_total_sandboxes: 4,
  },
});

export const DEFAULT_TASK_CONFIG_FILENAME = "attackgraph-task.yaml";

export function defaultGlobalConfigPath(home: string = homedir()): string {
  return join(home, ".config", "attackgraph", "config.yaml");
}

/** Values confirmed interactively in `task create` (highest priority). */
export interface TaskOverrides {
  name?: string;
  targets?: string[];
  mode?: TaskMode;
  model?: string;
  description?: string;
  budget?: Partial<Budget>;
  concurrency?: Partial<Concurrency>;
  sandbox?: SandboxConfig;
}

export interface MergeInput {
  profile?: Profile | undefined;
  file?: TaskConfigFile | undefined;
  overrides?: TaskOverrides | undefined;
}

function pick<T>(...values: Array<T | undefined>): T {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  throw new Error("merge: every call site must supply a default");
}

/**
 * Priority (high → low): CLI overrides > task YAML > profile > defaults
 * (DESIGN F.2.3). Nested budget/concurrency blocks merge field by field.
 */
export function mergeTaskSpec(input: MergeInput = {}): TaskSpec {
  const cli = input.overrides ?? {};
  const file = input.file?.task;
  const profile = input.profile;

  const sandbox = cli.sandbox ?? file?.sandbox;
  const description = cli.description ?? file?.description;

  const spec: TaskSpec = {
    name: pick(cli.name, file?.name, ""),
    targets: pick(cli.targets, file?.targets === undefined ? undefined : [...file.targets], []),
    mode: pick<TaskMode>(cli.mode, file?.mode, "single"),
    model: pick(cli.model, file?.model, ""),
    ...(description === undefined || description.length === 0 ? {} : { description }),
    budget: {
      max_usd: pick(
        cli.budget?.max_usd,
        file?.budget?.max_usd,
        profile?.budget?.max_usd,
        DEFAULT_BUDGET.max_usd,
      ),
      max_turns: pick(
        cli.budget?.max_turns,
        file?.budget?.max_turns,
        profile?.budget?.max_turns,
        DEFAULT_BUDGET.max_turns,
      ),
    },
    concurrency: {
      max_agents: pick(
        cli.concurrency?.max_agents,
        file?.concurrency?.max_agents,
        profile?.concurrency?.max_agents,
        DEFAULT_CONCURRENCY.max_agents,
      ),
      max_sandboxes: pick(
        cli.concurrency?.max_sandboxes,
        file?.concurrency?.max_sandboxes,
        profile?.concurrency?.max_sandboxes,
        DEFAULT_CONCURRENCY.max_sandboxes,
      ),
    },
    ...(sandbox === undefined ? {} : { sandbox }),
  };
  return spec;
}

function yamlError(path: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`无法解析 YAML 配置 ${path}: ${message}`);
}

async function readYamlFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw error;
    if (code === "EACCES") {
      throw new Error(`没有权限读取配置文件 ${path}`);
    }
    throw error;
  }
  try {
    return parseYaml(text);
  } catch (error) {
    throw yamlError(path, error);
  }
}

export async function loadGlobalConfig(path: string): Promise<GlobalConfig> {
  let raw: unknown;
  try {
    raw = await readYamlFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { profiles: {}, limits: { ...DEFAULT_GLOBAL_CONFIG.limits } };
    }
    throw error;
  }

  const parsed = GlobalConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new Error(`全局配置 ${path} 无效: ${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

/**
 * Read and validate `attackgraph-task.yaml`. Returns `null` when the default
 * path is missing; an explicitly requested path must exist.
 */
export async function loadTaskConfigFile(
  path: string,
  options: { required?: boolean } = {},
): Promise<TaskConfigFile | null> {
  let raw: unknown;
  try {
    raw = await readYamlFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && options.required !== true) {
      return null;
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`任务配置文件不存在: ${path}`);
    }
    throw error;
  }

  const parsed = TaskConfigFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`任务配置 ${path} 无效: ${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

/** Resolve `profile: <name>` against the global config. */
export function resolveProfile(
  config: GlobalConfig,
  name: string | undefined,
): Profile | undefined {
  if (name === undefined) return undefined;
  const profile = config.profiles[name];
  if (profile === undefined) {
    const known = Object.keys(config.profiles).sort();
    const suffix = known.length === 0 ? "（未定义任何 profile）" : `；可用: ${known.join(", ")}`;
    throw new Error(`未知 profile "${name}"${suffix}`);
  }
  return ProfileSchema.parse(profile);
}

/** Validate the final effective task spec before display/submission. */
export function finalizeTaskConfig(spec: TaskSpec, profile?: string): TaskConfigFile {
  const parsed = TaskConfigFileSchema.safeParse({
    version: 1,
    ...(profile === undefined ? {} : { profile }),
    task: spec,
  });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.join(".");
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
    });
    throw new Error(`任务配置无效: ${issues.join("; ")}`);
  }
  return parsed.data;
}

export function resolveConfigPath(cwd: string, requested?: string): string {
  return resolve(cwd, requested ?? DEFAULT_TASK_CONFIG_FILENAME);
}

export function validateBudget(value: Budget): Budget {
  return BudgetSchema.parse(value);
}

export function validateConcurrency(value: Concurrency): Concurrency {
  return ConcurrencySchema.parse(value);
}

export function validateTaskSpec(value: TaskSpec): TaskSpec {
  return TaskSpecSchema.parse(value);
}
