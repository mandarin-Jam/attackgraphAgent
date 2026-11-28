import { access, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse, resolve, sep } from "node:path";
import { defaultDataDir, defaultVulnDbPath } from "@attackgraph/server";
import { defaultConfigDir } from "./config.js";
import type { InstallState } from "./install-state.js";

export interface CleanupPlan {
  directories: string[];
  files: string[];
  skipped: Array<{ path: string; reason: string }>;
}

export interface CleanupOptions {
  cwd?: string;
  configDir?: string;
  dataDir?: string;
  dbPath?: string;
}

export interface CleanupResult {
  removed: string[];
  failed: Array<{ path: string; reason: string }>;
}

function unique(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const resolved = resolve(path);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resolved);
  }
  return result;
}

function unsafeReason(path: string, cwd: string): string | undefined {
  const resolved = resolve(path);
  if (resolved === parse(resolved).root) return "不能删除文件系统根目录";
  if (resolved === resolve(homedir())) return "不能删除用户主目录";
  if (cwd === resolved || cwd.startsWith(`${resolved}${sep}`)) {
    return "该目录包含当前工作目录";
  }
  return undefined;
}

/** Only adopt `<cwd>/runs` when it actually contains task snapshots. */
async function looksLikeRunsRoot(path: string): Promise<boolean> {
  let entries: string[];
  try {
    entries = (await readdir(path, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return false;
  }
  for (const entry of entries) {
    try {
      await access(join(path, entry, "run.json"));
      return true;
    } catch {
      // Keep checking; an unrelated `runs` directory should not be adopted.
    }
  }
  return false;
}

/** Build the full set of files/directories owned by this installation. */
export async function buildCleanupPlan(
  state: InstallState,
  options: CleanupOptions = {},
): Promise<CleanupPlan> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const runRoots = [...state.runRoots];
  const cwdRuns = join(cwd, "runs");
  if (await looksLikeRunsRoot(cwdRuns)) runRoots.push(cwdRuns);

  const directories = unique([
    ...runRoots,
    options.configDir ?? defaultConfigDir(),
    ...state.configDirs,
    options.dataDir ?? defaultDataDir(),
    ...state.dataDirs,
  ]);
  const files = unique([
    options.dbPath ?? defaultVulnDbPath(),
    ...state.dbPaths,
  ]);

  const skipped: CleanupPlan["skipped"] = [];
  const safeDirectories: string[] = [];
  for (const directory of directories) {
    const reason = unsafeReason(directory, cwd);
    if (reason === undefined) safeDirectories.push(directory);
    else skipped.push({ path: directory, reason });
  }

  return { directories: safeDirectories, files, skipped };
}

/** Remove files first, then directories. Missing paths are not errors. */
export async function executeCleanup(plan: CleanupPlan): Promise<CleanupResult> {
  const removed: string[] = [];
  const failed: CleanupResult["failed"] = [];

  const remove = async (path: string, recursive: boolean): Promise<void> => {
    try {
      await access(path);
    } catch {
      return;
    }
    try {
      await rm(path, { recursive, force: true });
      removed.push(path);
    } catch (error) {
      failed.push({
        path,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  };

  for (const file of plan.files) {
    for (const target of [file, `${file}-wal`, `${file}-shm`]) {
      await remove(target, false);
    }
  }
  for (const directory of plan.directories) {
    await remove(directory, true);
  }

  return { removed, failed };
}
