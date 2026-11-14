import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AttackgraphError,
  formatZodError,
  type TaskRecord,
  TaskRecordSchema,
} from "@attackgraph/shared";

/** Fixed layout of `runs/<task-id>/` (DESIGN F.2.4, IMPLEMENTATION LAY-4). */
export const RUN_FILES = Object.freeze({
  run: "run.json",
  events: "events.jsonl",
  taskSummary: "task_summary.md",
  vulnerabilitiesJson: "vulnerabilities.json",
  vulnerabilitiesCsv: "vulnerabilities.csv",
  coverage: "coverage.json",
  sarif: "report.sarif",
});

export const RUN_DIRS = Object.freeze({
  layout: "layout",
  render: "render",
  vulnerabilities: "vulnerabilities",
});

const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function assertTaskId(id: string): void {
  if (!TASK_ID_PATTERN.test(id)) {
    throw new AttackgraphError("VALIDATION_ERROR", "invalid task id", { id });
  }
}

export function taskRunDir(runsRoot: string, id: string): string {
  assertTaskId(id);
  return join(runsRoot, id);
}

async function writeFileAtomic(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, contents, "utf8");
  await rename(temp, path);
}

/** Create the run directory skeleton and persist the initial `run.json`. */
export async function createRunDirectory(runsRoot: string, record: TaskRecord): Promise<string> {
  const dir = taskRunDir(runsRoot, record.id);

  await mkdir(dir, { recursive: true });
  for (const child of Object.values(RUN_DIRS)) {
    await mkdir(join(dir, child), { recursive: true });
  }

  await writeFileAtomic(join(dir, RUN_FILES.events), "");
  await writeTaskRecord(dir, record);
  return dir;
}

export async function writeTaskRecord(dir: string, record: TaskRecord): Promise<void> {
  const validated = TaskRecordSchema.parse(record);
  await writeFileAtomic(join(dir, RUN_FILES.run), `${JSON.stringify(validated, null, 2)}\n`);
}

export async function readTaskRecord(dir: string): Promise<TaskRecord> {
  let text: string;
  try {
    text = await readFile(join(dir, RUN_FILES.run), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AttackgraphError("NOT_FOUND", "run.json not found", { dir });
    }
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AttackgraphError("INTERNAL_ERROR", "run.json is not valid JSON", { dir });
  }

  const parsed = TaskRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new AttackgraphError("INTERNAL_ERROR", "run.json is invalid", {
      dir,
      reason: formatZodError(parsed.error),
    });
  }
  return parsed.data;
}
