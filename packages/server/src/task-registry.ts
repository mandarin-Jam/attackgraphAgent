import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import {
  AttackgraphError,
  type TaskRecord,
  TaskRecordSchema,
  type TaskState,
} from "@attackgraph/shared";
import { createRunDirectory, readTaskRecord, taskRunDir, writeTaskRecord } from "./run-dir.js";
import {
  recoverTaskAfterRestart,
  type TaskTransitionOptions,
  transitionTask,
} from "./task-state.js";

export interface CreateTaskInput {
  name: string;
  targets: string[];
  model: string;
  /** Optional overrides used by tests. */
  id?: string;
  chain?: string;
  now?: string;
}

export interface TaskRegistryOptions {
  /** Root of all task run directories, usually `<cwd>/runs`. */
  runsRoot: string;
  now?: () => Date;
  idFactory?: (now: Date) => string;
}

/** 删除任务目录的退避重试：Windows 上目录可能被短暂占用（EPERM/EBUSY）。 */
const RUN_DIR_REMOVE_RETRIES = 10;
const RUN_DIR_REMOVE_RETRY_DELAY_MS = 100;

function defaultIdFactory(now: Date): string {
  const stamp = now.toISOString().replace(/\D/g, "").slice(0, 14);
  return `task-${stamp}-${randomUUID().slice(0, 8)}`;
}

/**
 * In-memory task index backed by `runs/<task-id>/run.json` (SVC-1). The
 * registry is the only owner of task lifecycle mutations in the server.
 */
export class TaskRegistry {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly runsRoot: string;
  private readonly now: () => Date;
  private readonly idFactory: (now: Date) => string;

  constructor(options: TaskRegistryOptions) {
    this.runsRoot = options.runsRoot;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? defaultIdFactory;
  }

  get(id: string): TaskRecord | undefined {
    return this.tasks.get(id);
  }

  list(): TaskRecord[] {
    return [...this.tasks.values()].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
  }

  /** Create the task record and its run directory skeleton. */
  async create(input: CreateTaskInput): Promise<TaskRecord> {
    const now = input.now ?? this.now().toISOString();
    const id = input.id ?? this.idFactory(new Date(now));

    if (this.tasks.has(id)) {
      throw new AttackgraphError("CONFLICT", "task already exists", { id });
    }

    try {
      await readTaskRecord(taskRunDir(this.runsRoot, id));
      throw new AttackgraphError("CONFLICT", "task run directory already exists", { id });
    } catch (error) {
      if (!(error instanceof AttackgraphError) || error.code !== "NOT_FOUND") throw error;
    }

    const record = TaskRecordSchema.parse({
      id,
      name: input.name,
      targets: input.targets,
      model: input.model,
      status: "pending",
      createdAt: now,
      runDir: taskRunDir(this.runsRoot, id),
      chains: [input.chain ?? "composer"],
    });

    await createRunDirectory(this.runsRoot, record);
    this.tasks.set(record.id, record);
    return record;
  }

  /** Read one task from disk into the index. */
  async load(id: string): Promise<TaskRecord> {
    const record = await readTaskRecord(taskRunDir(this.runsRoot, id));
    this.tasks.set(record.id, record);
    return record;
  }

  /** Read every run directory; missing roots and incomplete run dirs are skipped. */
  async loadAll(): Promise<TaskRecord[]> {
    await mkdir(this.runsRoot, { recursive: true });
    const entries = await readdir(this.runsRoot, { withFileTypes: true });
    const records: TaskRecord[] = [];

    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory()) continue;
      try {
        // load() 会把记录写进索引，这样 list() 在重启后能拿到全部任务，
        // 而不只是状态发生变化的那些。
        records.push(await this.load(entry.name));
      } catch (error) {
        if (error instanceof AttackgraphError && error.code === "NOT_FOUND") continue;
        throw error;
      }
    }

    return records;
  }

  /** Validate and persist one lifecycle transition. */
  async transition(
    id: string,
    to: TaskState,
    options: TaskTransitionOptions = {},
  ): Promise<TaskRecord> {
    const current = this.tasks.get(id) ?? (await this.load(id));
    const next = transitionTask(current, to, options);
    await writeTaskRecord(taskRunDir(this.runsRoot, id), next);
    this.tasks.set(id, next);
    return next;
  }

  /**
   * Remove a task and its run directory. Deletion is always complete: the
   * snapshot is the only copy of task artifacts, so leaving it behind would
   * resurrect the task on the next startup scan.
   */
  async delete(id: string): Promise<TaskRecord> {
    const record = this.tasks.get(id) ?? (await this.load(id));
    this.tasks.delete(record.id);
    await rm(taskRunDir(this.runsRoot, id), {
      recursive: true,
      force: true,
      // Windows 上 Docker bind mount、杀毒扫描会短暂占住目录（EPERM/EBUSY），
      // 原生 rm 在这里带退避重试即可，不必让取消/删除直接失败。
      maxRetries: RUN_DIR_REMOVE_RETRIES,
      retryDelay: RUN_DIR_REMOVE_RETRY_DELAY_MS,
    });
    return record;
  }

  /**
   * Startup recovery: persist `running -> paused(restart)` for every task.
   * Returns only the records that changed, in deterministic order.
   */
  async recoverAfterRestart(options: { now?: string } = {}): Promise<TaskRecord[]> {
    const changed: TaskRecord[] = [];
    for (const record of await this.loadAll()) {
      const next = recoverTaskAfterRestart(record, options);
      if (next === record) continue;
      await writeTaskRecord(taskRunDir(this.runsRoot, record.id), next);
      this.tasks.set(next.id, next);
      changed.push(next);
    }
    return changed;
  }
}
