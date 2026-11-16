import { chmod, cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDockerPort, SandboxManager } from "@attackgraph/sandbox";
import {
  DEFAULT_GLOBAL_CONFIG_FILENAME,
  defaultConfigDir,
  loadGlobalConfig,
  writeGlobalConfig,
} from "./config.js";
import type { Prompter } from "./prompt.js";

/**
 * First-run bootstrap: create `~/.config/attackgraph`, seed editable skill
 * packs, load the global `.env`, configure a model key, and pull the sandbox
 * image once. Everything is best-effort except the config directory itself.
 */

export const DEFAULT_TOOLSET_IMAGE = "attackgraph/attackgraph-toolset:latest";

export interface BootstrapIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface BootstrapOptions extends BootstrapIo {
  configDir?: string;
  bundledSkillsDir?: string;
  interactive: boolean;
  prompter?: Prompter;
  /** Test seam; defaults to Docker via SandboxManager. */
  imagePuller?: (image: string) => Promise<void>;
}

export interface BootstrapResult {
  configDir: string;
  skillsDir: string;
  envFile: string;
  globalConfigFile: string;
  /** Default toolset image; omitted when the sandbox is disabled. */
  toolsetImage?: string;
  firstRun: boolean;
}

export function defaultBundledSkillsDir(): string | undefined {
  const fromEnv = process.env.ATTACKGRAPH_BUNDLED_SKILLS_DIR;
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  try {
    // packages/cli/dist/bootstrap.js -> packages/agent/skills
    return fileURLToPath(new URL("../../agent/skills", import.meta.url));
  } catch {
    return undefined;
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Load `<configDir>/.env`; existing process env always wins. */
export function loadConfigEnv(configDir: string): boolean {
  try {
    process.loadEnvFile(join(configDir, ".env"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function hasModelApiKey(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.DEEPSEEK_API_KEY ?? "").length > 0 || (env.OPENAI_API_KEY ?? "").length > 0;
}

async function copySkills(source: string, target: string, io: BootstrapIo): Promise<boolean> {
  if (await directoryExists(target)) return false;
  try {
    await cp(source, target, { recursive: true, force: false, errorOnExist: false });
    io.out(`已写入技能包: ${target}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      io.err(`技能包源目录不存在，跳过复制: ${source}`);
      await mkdir(target, { recursive: true });
      return false;
    }
    throw error;
  }
}

function quoteEnvValue(value: string): string {
  return JSON.stringify(value);
}

/** Merge `KEY=value` pairs into an existing `.env` without dropping comments. */
export async function writeEnvFile(
  path: string,
  values: Readonly<Record<string, string>>,
): Promise<void> {
  let existing = "";
  try {
    existing = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const keys = new Set(Object.keys(values));
  const lines = existing.split(/\r?\n/).filter((line) => {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    return match === null || !keys.has(match[1] ?? "");
  });
  for (const [key, value] of Object.entries(values)) {
    lines.push(`${key}=${quoteEnvValue(value)}`);
  }
  const text = `${lines.join("\n").replace(/\n+$/, "")}\n`;
  await writeFile(path, text, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function configureInteractive(
  prompter: Prompter,
  envFile: string,
  globalConfigFile: string,
  configuredImage: string | undefined,
  io: BootstrapIo,
  imagePuller: (image: string) => Promise<void>,
): Promise<void> {
  io.out("首次启动：配置模型 API 与沙箱镜像（密钥写入本地 .env，镜像写入 config.yaml）。");
  const provider = await prompter.choice(
    "模型 provider",
    ["deepseek", "openai", "openai-compatible"] as const,
    "deepseek",
  );
  const keyLabel = provider === "deepseek" ? "DEEPSEEK_API_KEY" : "OPENAI_API_KEY";
  let apiKey = "";
  while (apiKey.length === 0) {
    apiKey = await prompter.secret(`${keyLabel}（必填，输入不回显）`);
  }
  const baseUrl = await prompter.text("模型 API Base URL（可选，回车跳过）");
  const image = await prompter.text(
    "沙箱镜像（回车使用默认；留空表示不使用沙箱）",
    configuredImage ?? DEFAULT_TOOLSET_IMAGE,
  );

  const values: Record<string, string> = { [keyLabel]: apiKey };
  if (baseUrl.length > 0) values.ATTACKGRAPH_MODEL_BASE_URL = baseUrl;
  await writeEnvFile(envFile, values);
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  await writeGlobalConfig(globalConfigFile, image.length === 0 ? {} : { sandbox: { image } });
  io.out(`已保存密钥: ${envFile}`);
  io.out(`已保存镜像配置: ${globalConfigFile}`);

  if (image.length > 0) {
    io.out(`首次启动：检查/拉取沙箱镜像 ${image}（可能需要数分钟）...`);
    try {
      await imagePuller(image);
      io.out(`沙箱镜像已就绪: ${image}`);
    } catch (error) {
      io.err(
        `沙箱镜像拉取失败（不影响启动，任务执行前会再次尝试）: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

export async function pullDockerImage(image: string): Promise<void> {
  const manager = new SandboxManager({ docker: createDockerPort() });
  await manager.ensureImage(image);
}

/**
 * With an API key but no `config.yaml`, seed the built-in default image and
 * pull it. An existing config without `sandbox.image` is an explicit sandbox
 * opt-out and is never overwritten.
 */
async function configureDefaultImage(
  globalConfigFile: string,
  io: BootstrapIo,
  imagePuller: (image: string) => Promise<void>,
): Promise<void> {
  const image = DEFAULT_TOOLSET_IMAGE;
  await writeGlobalConfig(globalConfigFile, { sandbox: { image } });
  io.out(`已配置默认沙箱镜像: ${image}（${globalConfigFile}）`);
  io.out(`检查/拉取沙箱镜像 ${image}（可能需要数分钟）...`);
  try {
    await imagePuller(image);
    io.out(`沙箱镜像已就绪: ${image}`);
  } catch (error) {
    io.err(
      `沙箱镜像拉取失败（不影响启动，任务执行前会再次尝试）: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Prepare per-user state before `serve`. A missing config directory is created
 * on first start; skills are copied only when `skills/` does not exist yet so
 * user edits always win.
 */
export async function bootstrap(options: BootstrapOptions): Promise<BootstrapResult> {
  const configDir = options.configDir ?? defaultConfigDir();
  const skillsDir = join(configDir, "skills");
  const envFile = join(configDir, ".env");
  const globalConfigFile = join(configDir, DEFAULT_GLOBAL_CONFIG_FILENAME);

  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const firstRun = !(await directoryExists(skillsDir));

  loadConfigEnv(configDir);
  const configExists = await fileExists(globalConfigFile);
  let globalConfig = await loadGlobalConfig(globalConfigFile);

  const bundledSkillsDir = options.bundledSkillsDir ?? defaultBundledSkillsDir();
  if (firstRun) {
    if (bundledSkillsDir !== undefined) {
      await copySkills(bundledSkillsDir, skillsDir, options);
    } else {
      await mkdir(skillsDir, { recursive: true });
    }
  }

  if (!hasModelApiKey()) {
    if (options.interactive) {
      const prompter = options.prompter;
      if (prompter !== undefined) {
        try {
          await configureInteractive(
            prompter,
            envFile,
            globalConfigFile,
            globalConfig.sandbox?.image,
            options,
            options.imagePuller ?? pullDockerImage,
          );
          globalConfig = await loadGlobalConfig(globalConfigFile);
        } finally {
          prompter.close?.();
        }
      }
    } else {
      options.err(
        `未检测到模型 API Key。请在 ${envFile} 写入 DEEPSEEK_API_KEY 或 OPENAI_API_KEY，或交互式运行 attackgraph serve 完成首次配置。`,
      );
    }
  } else if (!configExists) {
    await configureDefaultImage(globalConfigFile, options, options.imagePuller ?? pullDockerImage);
    globalConfig = await loadGlobalConfig(globalConfigFile);
  }

  const toolsetImage = globalConfig.sandbox?.image;
  return {
    configDir,
    skillsDir,
    envFile,
    globalConfigFile,
    ...(toolsetImage === undefined ? {} : { toolsetImage }),
    firstRun,
  };
}
