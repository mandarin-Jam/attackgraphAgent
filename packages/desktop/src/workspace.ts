import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * 单工作区：整个软件只认一个工作目录。
 *
 * 首次启动选定后写入 `workspace.json`，之后每个进程都从这里读回；不再有
 * 「最近打开列表」与多工作区切换。
 */

export const WORKSPACE_DIR = ".attackgraph";
export const WORKSPACE_FILE = "workspace.json";

export interface WorkspaceMeta {
  version: 1;
  createdAt: string;
  /** Optional: remembered model reference, purely informational. */
  model?: string;
}

export interface WorkspaceLayout {
  root: string;
  metaDir: string;
  tasksDir: string;
  dbPath: string;
  metaPath: string;
}

export function workspaceLayout(root: string): WorkspaceLayout {
  const metaDir = join(root, WORKSPACE_DIR);
  return {
    root,
    metaDir,
    tasksDir: join(root, "tasks"),
    dbPath: join(metaDir, "attackgraph.db"),
    metaPath: join(metaDir, WORKSPACE_FILE),
  };
}

/** Read the marker file; `null` means this directory is not a workspace yet. */
export async function readWorkspaceMeta(root: string): Promise<WorkspaceMeta | null> {
  try {
    const text = await readFile(workspaceLayout(root).metaPath, "utf8");
    const parsed = JSON.parse(text) as WorkspaceMeta;
    return parsed.version === 1 ? parsed : null;
  } catch {
    return null;
  }
}

/** Create the workspace skeleton if absent; returns the effective metadata. */
export async function ensureWorkspace(
  root: string,
  options: { now?: () => Date } = {},
): Promise<{ layout: WorkspaceLayout; meta: WorkspaceMeta; created: boolean }> {
  const layout = workspaceLayout(root);
  const existing = await readWorkspaceMeta(root);
  if (existing !== null) {
    await mkdir(layout.tasksDir, { recursive: true });
    return { layout, meta: existing, created: false };
  }

  const meta: WorkspaceMeta = {
    version: 1,
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
  };
  await mkdir(layout.metaDir, { recursive: true });
  await mkdir(layout.tasksDir, { recursive: true });
  await writeFile(layout.metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  return { layout, meta, created: true };
}
