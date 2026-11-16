import { cp, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDockerPort, SandboxManager } from "@attackgraph/sandbox";
import {
  defaultModelBaseUrl,
  type GlobalConfig,
  type GlobalModelConfig,
  MODEL_PROVIDERS,
  type ModelProviderSettings,
  toModelProviderSettings,
} from "@attackgraph/shared";
import {
  DEFAULT_GLOBAL_CONFIG_FILENAME,
  defaultConfigDir,
  loadGlobalConfig,
  writeGlobalConfig,
} from "./config.js";
import type { Prompter } from "./prompt.js";

/**
 * First-run bootstrap: create `~/.config/attackgraph`, seed editable skill
 * packs, configure the model connection and default sandbox image in
 * `config.yaml`, and pull the image once. Everything is best-effort except
 * the config directory itself.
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
  globalConfigFile: string;
  /** Configured model connection; omitted when no API key is configured. */
  model?: ModelProviderSettings;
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

export function hasModelConfig(config: GlobalConfig): boolean {
  return config.model !== undefined;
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

async function configureInteractive(
  prompter: Prompter,
  globalConfigFile: string,
  existing: GlobalConfig,
  io: BootstrapIo,
  imagePuller: (image: string) => Promise<void>,
): Promise<void> {
  io.out("首次启动：配置模型 API 与沙箱镜像（均写入 config.yaml，权限 600）。");
  const provider = await prompter.choice("模型 provider", MODEL_PROVIDERS, "deepseek");
  let apiKey = "";
  while (apiKey.length === 0) {
    apiKey = (await prompter.secret(`${provider} API Key（必填，输入不回显）`)).trim();
  }

  const providerDefault = defaultModelBaseUrl(provider);
  let baseUrl = "";
  if (provider === "openai-compatible") {
    while (baseUrl.length === 0) {
      baseUrl = (await prompter.text("模型 API Base URL（必填）")).trim();
    }
  } else {
    baseUrl = (await prompter.text("模型 API Base URL（回车使用默认）", providerDefault)).trim();
  }
  const image = await prompter.text(
    "沙箱镜像（回车使用默认；留空表示不使用沙箱）",
    existing.sandbox?.image ?? DEFAULT_TOOLSET_IMAGE,
  );

  const model: GlobalModelConfig = {
    provider,
    api_key: apiKey,
    ...(baseUrl.length === 0 ? {} : { base_url: baseUrl }),
  };
  await writeGlobalConfig(globalConfigFile, {
    model,
    ...(image.length === 0 ? {} : { sandbox: { image } }),
  });
  io.out(`已保存模型与镜像配置: ${globalConfigFile}`);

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
 * Prepare per-user state before `serve`. A missing config directory is created
 * on first start; skills are copied only when `skills/` does not exist yet so
 * user edits always win.
 */
export async function bootstrap(options: BootstrapOptions): Promise<BootstrapResult> {
  const configDir = options.configDir ?? defaultConfigDir();
  const skillsDir = join(configDir, "skills");
  const globalConfigFile = join(configDir, DEFAULT_GLOBAL_CONFIG_FILENAME);

  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const firstRun = !(await directoryExists(skillsDir));

  let globalConfig = await loadGlobalConfig(globalConfigFile);

  const bundledSkillsDir = options.bundledSkillsDir ?? defaultBundledSkillsDir();
  if (firstRun) {
    if (bundledSkillsDir !== undefined) {
      await copySkills(bundledSkillsDir, skillsDir, options);
    } else {
      await mkdir(skillsDir, { recursive: true });
    }
  }

  if (!hasModelConfig(globalConfig)) {
    if (options.interactive) {
      const prompter = options.prompter;
      if (prompter !== undefined) {
        try {
          await configureInteractive(
            prompter,
            globalConfigFile,
            globalConfig,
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
        `未检测到模型 API Key。请在 ${globalConfigFile} 写入 model.provider 与 model.api_key，或交互式运行 attackgraph serve 完成首次配置。`,
      );
    }
  }

  const model = toModelProviderSettings(globalConfig.model);
  const toolsetImage = globalConfig.sandbox?.image;
  return {
    configDir,
    skillsDir,
    globalConfigFile,
    ...(model === undefined ? {} : { model }),
    ...(toolsetImage === undefined ? {} : { toolsetImage }),
    firstRun,
  };
}
