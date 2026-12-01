import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * 数据目录：直接使用操作系统的标准位置，不再有「工作区」概念。
 *
 * - Windows：`%LOCALAPPDATA%\attackgraph`
 * - macOS：`~/Library/Application Support/attackgraph`
 * - Linux：`$XDG_DATA_HOME/attackgraph`（默认 `~/.local/share/attackgraph`）
 *
 * 配置仍在 `defaultConfigDir()`（`%APPDATA%` / `~/.config`）——那是配置文件，
 * 不是数据，两者按平台惯例分开。
 */

export const APP_DIR_NAME = "attackgraph";

export interface DataLayout {
  /** 数据根目录。 */
  root: string;
  /** 任务快照根目录。 */
  tasksDir: string;
  /** 全局漏洞索引。 */
  dbPath: string;
  /** 界面状态（窗口尺寸等）。 */
  uiStateDir: string;
}

/** 逐用户数据目录；`ATTACKGRAPH_DATA_DIR` 可覆盖（测试与自定义部署用）。 */
export function defaultDataDir(home: string = homedir()): string {
  const override = process.env.ATTACKGRAPH_DATA_DIR;
  if (override !== undefined && override.length > 0) return override;

  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    return join(base, APP_DIR_NAME);
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", APP_DIR_NAME);
  }
  const base = process.env.XDG_DATA_HOME ?? join(home, ".local", "share");
  return join(base, APP_DIR_NAME);
}

export function dataLayout(root: string = defaultDataDir()): DataLayout {
  return {
    root,
    tasksDir: join(root, "tasks"),
    dbPath: join(root, "attackgraph.db"),
    uiStateDir: join(root, "ui-state"),
  };
}

/** 创建数据目录骨架；幂等。 */
export async function ensureDataLayout(root: string = defaultDataDir()): Promise<DataLayout> {
  const layout = dataLayout(root);
  await mkdir(layout.tasksDir, { recursive: true });
  await mkdir(layout.uiStateDir, { recursive: true });
  return layout;
}
