import { resolve } from "node:path";
import {
  ensureTaskRunDir,
  readTaskRecord as readPersistedTask,
  TASK_RUN_DIRS,
  TASK_RUN_FILES,
  taskRunPaths,
  writeTaskRecord as writePersistedTask,
  writeTextAtomic,
} from "@attackgraph/reports";
import { AttackgraphError, type TaskRecord } from "@attackgraph/shared";

/** Re-exported from `@attackgraph/reports` for server call sites. */
export const RUN_FILES = TASK_RUN_FILES;
export const RUN_DIRS = TASK_RUN_DIRS;

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function assertTaskId(id: string): void {
  if (!TASK_ID_PATTERN.test(id)) {
    throw new AttackgraphError("VALIDATION_ERROR", "invalid task id", { id });
  }
}

export function taskRunDir(runsRoot: string, id: string): string {
  assertTaskId(id);
  // Absolute host paths are required for Docker bind mounts.
  return resolve(runsRoot, id);
}

/** Create the run directory skeleton and persist the initial `run.json`. */
export async function createRunDirectory(runsRoot: string, record: TaskRecord): Promise<string> {
  const dir = taskRunDir(runsRoot, record.id);
  const paths = await ensureTaskRunDir(dir);
  await writeTextAtomic(paths.events, "");
  await writePersistedTask(dir, record);
  return dir;
}

export const writeTaskRecord = writePersistedTask;
export const readTaskRecord = readPersistedTask;

export { taskRunPaths };
