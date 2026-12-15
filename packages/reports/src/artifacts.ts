import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  ATTACHMENTS_DIR_NAME,
  AttackgraphError,
  formatZodError,
  SANDBOX_WORKSPACE_DIR,
  type StagedAttachment,
  type TaskRecord,
  TaskRecordSchema,
  WORKSPACE_DIR_NAME,
} from "@attackgraph/shared";

/** Fixed files inside `runs/<task-id>/` (DESIGN F.2.4, IMPLEMENTATION §2.6). */
export const TASK_RUN_FILES = Object.freeze({
  run: "run.json",
  events: "events.jsonl",
  taskSummary: "task_summary.md",
  vulnerabilitiesJson: "vulnerabilities.json",
  vulnerabilitiesCsv: "vulnerabilities.csv",
  coverage: "coverage.json",
  sarif: "report.sarif",
});

export const TASK_RUN_DIRS = Object.freeze({
  layout: "layout",
  render: "render",
  vulnerabilities: "vulnerabilities",
  /** Host path bind-mounted into every task container at `/workspace`. */
  workspace: WORKSPACE_DIR_NAME,
  /**
   * Conversation store: `conversation.jsonl` + `cursors.json`. The directory
   * keeps its historical name so existing runs stay readable.
   */
  messages: "messages",
});

export interface TaskRunPaths {
  runDir: string;
  runJson: string;
  events: string;
  taskSummary: string;
  vulnerabilitiesJson: string;
  vulnerabilitiesCsv: string;
  coverage: string;
  sarif: string;
  layoutDir: string;
  renderDir: string;
  vulnerabilitiesDir: string;
  workspaceDir: string;
  attachmentsDir: string;
  messagesDir: string;
}

export interface ArtifactFile {
  kind: string;
  name: string;
  bytes: number;
  modifiedAt: string;
}

export function taskRunPaths(runDir: string): TaskRunPaths {
  return {
    runDir,
    runJson: join(runDir, TASK_RUN_FILES.run),
    events: join(runDir, TASK_RUN_FILES.events),
    taskSummary: join(runDir, TASK_RUN_FILES.taskSummary),
    vulnerabilitiesJson: join(runDir, TASK_RUN_FILES.vulnerabilitiesJson),
    vulnerabilitiesCsv: join(runDir, TASK_RUN_FILES.vulnerabilitiesCsv),
    coverage: join(runDir, TASK_RUN_FILES.coverage),
    sarif: join(runDir, TASK_RUN_FILES.sarif),
    layoutDir: join(runDir, TASK_RUN_DIRS.layout),
    renderDir: join(runDir, TASK_RUN_DIRS.render),
    vulnerabilitiesDir: join(runDir, TASK_RUN_DIRS.vulnerabilities),
    workspaceDir: join(runDir, TASK_RUN_DIRS.workspace),
    attachmentsDir: join(runDir, TASK_RUN_DIRS.workspace, ATTACHMENTS_DIR_NAME),
    messagesDir: join(runDir, TASK_RUN_DIRS.messages),
  };
}

/** Create the standard run directory skeleton. */
export async function ensureTaskRunDir(runDir: string): Promise<TaskRunPaths> {
  const paths = taskRunPaths(runDir);
  await mkdir(runDir, { recursive: true });
  await Promise.all([
    mkdir(paths.layoutDir, { recursive: true }),
    mkdir(paths.renderDir, { recursive: true }),
    mkdir(paths.vulnerabilitiesDir, { recursive: true }),
    mkdir(paths.workspaceDir, { recursive: true }),
    mkdir(paths.attachmentsDir, { recursive: true }),
    mkdir(paths.messagesDir, { recursive: true }),
  ]);
  return paths;
}

/** Write text via a unique temp file plus rename, so readers never see half a file. */
export async function writeTextAtomic(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, contents, "utf8");
  await rename(temp, path);
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function writeTaskRecord(runDir: string, record: TaskRecord): Promise<void> {
  const validated = TaskRecordSchema.parse(record);
  await writeJsonAtomic(join(runDir, TASK_RUN_FILES.run), validated);
}

export async function readTaskRecord(runDir: string): Promise<TaskRecord> {
  let text: string;
  try {
    text = await readFile(join(runDir, TASK_RUN_FILES.run), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AttackgraphError("NOT_FOUND", "run.json not found", { dir: runDir });
    }
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AttackgraphError("INTERNAL_ERROR", "run.json is not valid JSON", { dir: runDir });
  }

  const parsed = TaskRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new AttackgraphError("INTERNAL_ERROR", "run.json is invalid", {
      dir: runDir,
      reason: formatZodError(parsed.error),
    });
  }
  return parsed.data;
}

async function statArtifact(
  runDir: string,
  kind: string,
  relativePath: string,
): Promise<ArtifactFile | null> {
  const path = join(runDir, relativePath);
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    return {
      kind,
      // API artifact names always use POSIX separators, even on Windows.
      name: relativePath.replace(/\\/g, "/"),
      bytes: info.size,
      modifiedAt: info.mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

/**
 * Artifact index for one run directory. Missing files are omitted; the caller
 * (SVC-6) can expose this directly through the API.
 */
export async function listTaskArtifacts(runDir: string): Promise<ArtifactFile[]> {
  const specs: Array<[string, string]> = [
    ["summary", TASK_RUN_FILES.taskSummary],
    ["vulnerabilities", TASK_RUN_FILES.vulnerabilitiesJson],
    ["vulnerabilities_csv", TASK_RUN_FILES.vulnerabilitiesCsv],
    ["coverage", TASK_RUN_FILES.coverage],
    ["sarif", TASK_RUN_FILES.sarif],
  ];

  const artifacts: ArtifactFile[] = [];
  for (const [kind, name] of specs) {
    const artifact = await statArtifact(runDir, kind, name);
    if (artifact !== null) artifacts.push(artifact);
  }

  try {
    const names = await readdir(join(runDir, TASK_RUN_DIRS.vulnerabilities));
    for (const name of names.sort()) {
      const artifact = await statArtifact(
        runDir,
        "vulnerability",
        join(TASK_RUN_DIRS.vulnerabilities, name),
      );
      if (artifact !== null) artifacts.push(artifact);
    }
  } catch {
    // Older run directories may not have the vulnerabilities folder.
  }

  return artifacts;
}

/**
 * List files the user attached at creation time (`workspace/attachments/`),
 * mapping them to their in-container paths. Missing or non-regular entries are
 * skipped, so a task with no attachments yields an empty list.
 */
export async function listStagedAttachments(runDir: string): Promise<StagedAttachment[]> {
  const dir = taskRunPaths(runDir).attachmentsDir;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }

  const attachments: StagedAttachment[] = [];
  for (const name of names.sort()) {
    try {
      const info = await stat(join(dir, name));
      if (!info.isFile()) continue;
      attachments.push({
        name,
        bytes: info.size,
        containerPath: `${SANDBOX_WORKSPACE_DIR}/${ATTACHMENTS_DIR_NAME}/${name}`,
      });
    } catch {
      // A file removed between readdir and stat is simply omitted.
    }
  }
  return attachments;
}
