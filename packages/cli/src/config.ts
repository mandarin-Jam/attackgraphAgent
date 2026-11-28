import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  formatZodError,
  type GlobalConfig,
  GlobalConfigSchema,
  type SandboxConfig,
  type TaskConfigFile,
  TaskConfigFileSchema,
  type TaskSpec,
} from "@attackgraph/shared";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export const DEFAULT_TASK_CONFIG_FILENAME = "attackgraph-task.yaml";
export const DEFAULT_GLOBAL_CONFIG_FILENAME = "config.yaml";
export const DEFAULT_TOOLS_FILENAME = "tools.json";

/** Per-user AttackGraph home (OS config dir unless overridden). */
export function defaultConfigDir(home: string = homedir()): string {
  const override = process.env.ATTACKGRAPH_CONFIG_DIR;
  if (override !== undefined && override.length > 0) return override;
  const base =
    process.platform === "win32"
      ? (process.env.APPDATA ?? join(home, "AppData", "Roaming"))
      : (process.env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return join(base, "attackgraph");
}

/** Per-user application config file (sandbox defaults, etc.). */
export function defaultGlobalConfigPath(home: string = homedir()): string {
  return join(defaultConfigDir(home), DEFAULT_GLOBAL_CONFIG_FILENAME);
}

/** Values confirmed interactively in `task create` (highest priority). */
export interface TaskOverrides {
  name?: string;
  targets?: string[];
  model?: string;
  description?: string;
  sandbox?: SandboxConfig;
}

export interface MergeInput {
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
 * Priority (high → low): CLI overrides > task YAML > defaults
 * (DESIGN F.2.3).
 */
export function mergeTaskSpec(input: MergeInput = {}): TaskSpec {
  const cli = input.overrides ?? {};
  const file = input.file?.task;

  const sandbox = cli.sandbox ?? file?.sandbox;
  const description = cli.description ?? file?.description;

  return {
    name: pick(cli.name, file?.name, ""),
    targets: pick(cli.targets, file?.targets === undefined ? undefined : [...file.targets], []),
    model: pick(cli.model, file?.model, ""),
    ...(description === undefined || description.length === 0 ? {} : { description }),
    ...(sandbox === undefined ? {} : { sandbox }),
  };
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

/** Read `config.yaml`; a missing file is an empty config. */
export async function loadGlobalConfig(path: string): Promise<GlobalConfig> {
  let raw: unknown;
  try {
    raw = await readYamlFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }

  const parsed = GlobalConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new Error(`全局配置 ${path} 无效: ${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

/**
 * Clear the stored model API key while preserving provider, base URL and
 * sandbox settings. Returns false when no key was configured.
 */
export async function resetGlobalApiKey(path: string): Promise<boolean> {
  const config = await loadGlobalConfig(path);
  if (config.model?.api_key === undefined) return false;
  const { api_key: _apiKey, ...model } = config.model;
  await writeGlobalConfig(path, { ...config, model });
  return true;
}

/** Persist `config.yaml`, creating the config directory when needed. */
export async function writeGlobalConfig(path: string, config: GlobalConfig): Promise<void> {
  const parsed = GlobalConfigSchema.safeParse(config);
  if (!parsed.success) {
    throw new Error(`全局配置 ${path} 无效: ${formatZodError(parsed.error)}`);
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, stringifyYaml(parsed.data), { mode: 0o600 });
  // Windows has no POSIX permission bits; chmod only toggles read-only.
  if (process.platform !== "win32") await chmod(path, 0o600);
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

/** Validate the final effective task spec before display/submission. */
export function finalizeTaskConfig(spec: TaskSpec): TaskConfigFile {
  const parsed = TaskConfigFileSchema.safeParse({
    version: 1,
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
