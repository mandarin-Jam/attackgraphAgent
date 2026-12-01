import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { formatZodError, type GlobalConfig, GlobalConfigSchema } from "@attackgraph/shared";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

/**
 * `~/.config/attackgraph/config.yaml` 的读写。
 *
 * 桌面端是这份配置的唯一读者与写者；CLI 包移除后，这里独立成一等模块。
 */

export const DEFAULT_GLOBAL_CONFIG_FILENAME = "config.yaml";

/** 逐用户配置目录（`ATTACKGRAPH_CONFIG_DIR` 可覆盖）。 */
export function defaultConfigDir(home: string = homedir()): string {
  const override = process.env.ATTACKGRAPH_CONFIG_DIR;
  if (override !== undefined && override.length > 0) return override;
  const base =
    process.platform === "win32"
      ? (process.env.APPDATA ?? join(home, "AppData", "Roaming"))
      : (process.env.XDG_CONFIG_HOME ?? join(home, ".config"));
  return join(base, "attackgraph");
}

/** `config.yaml` 的完整路径。 */
export function defaultGlobalConfigPath(home: string = homedir()): string {
  return join(defaultConfigDir(home), DEFAULT_GLOBAL_CONFIG_FILENAME);
}

/** 读取 `config.yaml`；文件不存在视为空配置。 */
export async function loadGlobalConfig(path: string): Promise<GlobalConfig> {
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(path, "utf8"));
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

/** 写入 `config.yaml`，必要时创建配置目录；文件权限 0600。 */
export async function writeGlobalConfig(path: string, config: GlobalConfig): Promise<void> {
  const parsed = GlobalConfigSchema.safeParse(config);
  if (!parsed.success) {
    throw new Error(`全局配置 ${path} 无效: ${formatZodError(parsed.error)}`);
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, stringifyYaml(parsed.data), { mode: 0o600 });
  // Windows 没有 POSIX 权限位；chmod 只会切换只读标志。
  if (process.platform !== "win32") await chmod(path, 0o600);
}
