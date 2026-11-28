import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defaultDataDir } from "@attackgraph/server";

/**
 * Best-effort record of paths this installation has written. npm 7+ does not
 * run uninstall lifecycle scripts, so `attackgraph uninstall` uses this file
 * to find data created outside the default config/data directories.
 */

export const INSTALL_STATE_FILENAME = "install-state.json";

export interface InstallState {
  version: 1;
  configDirs: string[];
  dataDirs: string[];
  dbPaths: string[];
  runRoots: string[];
}

export interface RecordInstallPathsInput {
  configDir?: string;
  dataDir?: string;
  dbPath?: string;
  runsRoot?: string;
}

export function defaultInstallStatePath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  return join(defaultDataDir(env, home), INSTALL_STATE_FILENAME);
}

export function emptyInstallState(): InstallState {
  return { version: 1, configDirs: [], dataDirs: [], dbPaths: [], runRoots: [] };
}

function normalizePath(path: string): string {
  return resolve(path);
}

function uniquePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const resolved = normalizePath(path);
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resolved);
  }
  return result;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/** Missing state is an empty state; malformed state is reported to the caller. */
export async function readInstallState(path = defaultInstallStatePath()): Promise<InstallState> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyInstallState();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`安装状态文件不是有效 JSON: ${path}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`安装状态文件无效: ${path}`);
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.version !== 1 ||
    !isStringArray(record.configDirs) ||
    !isStringArray(record.dataDirs) ||
    !isStringArray(record.dbPaths) ||
    !isStringArray(record.runRoots)
  ) {
    throw new Error(`安装状态文件无效: ${path}`);
  }
  return {
    version: 1,
    configDirs: uniquePaths(record.configDirs),
    dataDirs: uniquePaths(record.dataDirs),
    dbPaths: uniquePaths(record.dbPaths),
    runRoots: uniquePaths(record.runRoots),
  };
}

/**
 * Record paths as they are used. Errors are the caller's to ignore: startup
 * must not fail just because the state file cannot be written.
 */
export async function recordInstallPaths(
  input: RecordInstallPathsInput,
  path = defaultInstallStatePath(),
): Promise<void> {
  const state = await readInstallState(path);
  const next: InstallState = {
    version: 1,
    configDirs: uniquePaths([
      ...state.configDirs,
      ...(input.configDir === undefined ? [] : [input.configDir]),
    ]),
    dataDirs: uniquePaths([
      ...state.dataDirs,
      ...(input.dataDir === undefined ? [] : [input.dataDir]),
    ]),
    dbPaths: uniquePaths([...state.dbPaths, ...(input.dbPath === undefined ? [] : [input.dbPath])]),
    runRoots: uniquePaths([
      ...state.runRoots,
      ...(input.runsRoot === undefined ? [] : [input.runsRoot]),
    ]),
  };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
}
