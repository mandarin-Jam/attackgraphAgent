import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type ChainSummary, summarizeChains } from "@attackgraph/core";
import {
  FileLayoutCache,
  isLayoutFresh,
  type LayoutResult,
  layoutIncremental,
  renderSvg,
} from "@attackgraph/layout";
import { listTaskArtifacts } from "@attackgraph/reports";
import {
  AttackgraphError,
  type GlobalLimits,
  type GraphProjection,
  type TaskConfigFile,
  TaskConfigFileSchema,
  type TaskRecord,
  type TaskState,
} from "@attackgraph/shared";
import { assertTaskCapacity } from "./admission.js";
import { TaskEventStore } from "./event-store.js";
import { RUN_DIRS, RUN_FILES } from "./run-dir.js";
import { SseHub } from "./sse.js";
import { TaskRegistry } from "./task-registry.js";

export interface TaskServiceOptions {
  runsRoot: string;
  now?: () => Date;
  idFactory?: (now: Date) => string;
  hub?: SseHub;
  /** SVC-5: global limits; task admission uses `max_concurrent_tasks`. */
  limits?: GlobalLimits;
}

interface TaskRuntime {
  events: TaskEventStore;
  cache: FileLayoutCache;
  streamSeq: number;
}

export interface ArtifactEntry {
  kind: string;
  name: string;
  bytes: number;
  modifiedAt: string;
}

export interface TaskReports {
  summary: string | null;
  vulnerabilities: unknown[];
}

function formatSseEvent(event: string, sequence: number, data: Record<string, unknown>): string {
  return `event: ${event}\nid: ${sequence}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function formatTaskStatusEvent(record: TaskRecord, sequence = 0): string {
  return formatSseEvent("task.status", sequence, {
    id: record.id,
    status: record.status,
    ...(record.pauseReason === undefined ? {} : { pauseReason: record.pauseReason }),
    ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
  });
}

export function formatGraphRevisionEvent(
  chain: string,
  revision: number,
  sequence: number,
): string {
  return formatSseEvent("graph.revision", sequence, { chain, revision });
}

/**
 * Server-side task orchestration (SVC-3): owns registry-backed records, the
 * per-task event store, layout cache, and task-level SSE notifications.
 */
export class TaskService {
  readonly hub: SseHub;

  private readonly registry: TaskRegistry;
  private readonly runtimes = new Map<string, TaskRuntime>();
  private readonly runtimePromises = new Map<string, Promise<TaskRuntime>>();
  private readonly limits: GlobalLimits | undefined;
  private initialized = false;

  constructor(options: TaskServiceOptions) {
    this.registry = new TaskRegistry({
      runsRoot: options.runsRoot,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
    });
    this.hub = options.hub ?? new SseHub();
    this.limits = options.limits;
  }

  /**
   * Startup recovery (SVC-4, DESIGN F.2.3): running tasks are persisted as
   * `paused` with `pause_reason=restart`; no task is auto-resumed.
   */
  async init(): Promise<TaskRecord[]> {
    if (this.initialized) return this.registry.list();

    await this.registry.recoverAfterRestart();
    const records = this.registry.list();
    await Promise.all(records.map((record) => this.runtimeFor(record)));
    this.initialized = true;
    return records;
  }

  /**
   * Graceful shutdown: persist running tasks as restart-paused so a later
   * `init()` starts from a consistent state, then close SSE clients.
   */
  async stop(): Promise<void> {
    for (const record of this.registry.list()) {
      if (record.status !== "running") continue;
      await this.registry.transition(record.id, "paused", { pauseReason: "restart" });
    }
    this.hub.closeAll();
    this.initialized = false;
  }

  listTasks(): TaskRecord[] {
    return this.registry.list();
  }

  getTask(id: string): TaskRecord {
    const record = this.registry.get(id);
    if (record === undefined) {
      throw new AttackgraphError("NOT_FOUND", "task not found", { task: id });
    }
    return record;
  }

  async createTask(config: TaskConfigFile): Promise<TaskRecord> {
    const parsed = TaskConfigFileSchema.parse(config);
    this.assertCapacity();
    const record = await this.registry.create({
      name: parsed.task.name,
      targets: [...parsed.task.targets],
      mode: parsed.task.mode,
      model: parsed.task.model,
    });

    await this.runtimeFor(record);
    this.publishTaskStatus(record);
    return record;
  }

  async pauseTask(id: string): Promise<TaskRecord> {
    const record = await this.registry.transition(id, "paused", { pauseReason: "user" });
    this.publishTaskStatus(record);
    return record;
  }

  async resumeTask(id: string): Promise<TaskRecord> {
    const current = this.getTask(id);
    if (current.status !== "pending" && current.status !== "paused") {
      throw new AttackgraphError("INVALID_STATE", "task cannot be resumed", {
        task: id,
        status: current.status,
      });
    }
    this.assertCapacity(id);
    const record = await this.registry.transition(id, "running");
    this.publishTaskStatus(record);
    return record;
  }

  async cancelTask(id: string): Promise<TaskRecord> {
    const record = await this.registry.transition(id, "cancelled");
    this.publishTaskStatus(record);
    return record;
  }

  async deleteTask(id: string, options: { deleteRun?: boolean } = {}): Promise<void> {
    this.getTask(id);
    await this.registry.delete(id, options);
    this.runtimes.delete(id);
    this.runtimePromises.delete(id);
  }

  async eventStore(id: string): Promise<TaskEventStore> {
    return (await this.runtimeFor(this.getTask(id))).events;
  }

  async chainNames(id: string): Promise<string[]> {
    const record = this.getTask(id);
    const runtime = await this.runtimeFor(record);
    return [...new Set([...record.chains, ...runtime.events.chainNames()])];
  }

  async chains(id: string): Promise<ChainSummary[]> {
    const record = this.getTask(id);
    const runtime = await this.runtimeFor(record);
    const names = [...new Set([...record.chains, ...runtime.events.chainNames()])];
    return summarizeChains(names.map((chain) => runtime.events.projectionOf(chain)));
  }

  async graph(id: string, chain: string): Promise<GraphProjection> {
    await this.assertChain(id, chain);
    return (await this.runtimeFor(this.getTask(id))).events.projectionOf(chain);
  }

  async layout(id: string, chain: string): Promise<LayoutResult> {
    const projection = await this.graph(id, chain);
    const runtime = await this.runtimeFor(this.getTask(id));
    const previous = await runtime.cache.read(chain);

    if (
      previous !== null &&
      isLayoutFresh(previous, projection) &&
      previous.revision === projection.revision
    ) {
      return previous;
    }

    const { layout } = await layoutIncremental(projection, previous);
    await runtime.cache.write(layout);
    return layout;
  }

  async svg(id: string, chain: string, revision?: number): Promise<string> {
    const projection = await this.graph(id, chain);
    if (revision !== undefined && revision !== projection.revision) {
      throw new AttackgraphError("CONFLICT", "revision is not available", {
        chain,
        requested: revision,
        current: projection.revision,
      });
    }

    const layout = await this.layout(id, chain);
    return renderSvg(projection, layout);
  }

  async artifacts(id: string): Promise<{ taskId: string; artifacts: ArtifactEntry[] }> {
    const record = this.getTask(id);
    return { taskId: id, artifacts: await listTaskArtifacts(record.runDir) };
  }

  async reports(id: string): Promise<TaskReports> {
    const record = this.getTask(id);
    let summary: string | null = null;
    let vulnerabilities: unknown[] = [];

    try {
      summary = await readFile(join(record.runDir, RUN_FILES.taskSummary), "utf8");
    } catch {
      summary = null;
    }

    try {
      const parsed: unknown = JSON.parse(
        await readFile(join(record.runDir, RUN_FILES.vulnerabilitiesJson), "utf8"),
      );
      if (Array.isArray(parsed)) {
        vulnerabilities = parsed;
      } else if (
        typeof parsed === "object" &&
        parsed !== null &&
        Array.isArray((parsed as { vulnerabilities?: unknown }).vulnerabilities)
      ) {
        vulnerabilities = (parsed as { vulnerabilities: unknown[] }).vulnerabilities;
      }
    } catch {
      vulnerabilities = [];
    }

    return { summary, vulnerabilities };
  }

  /** Current task.status SSE payload for a new subscriber. */
  taskStatusFrame(id: string): string {
    return formatTaskStatusEvent(this.getTask(id));
  }

  private assertCapacity(excludeId?: string): void {
    if (this.limits === undefined) return;
    assertTaskCapacity({
      maxConcurrentTasks: this.limits.max_concurrent_tasks,
      tasks: this.registry.list(),
      ...(excludeId === undefined ? {} : { excludeId }),
    });
  }

  private async assertChain(id: string, chain: string): Promise<void> {
    const names = await this.chainNames(id);
    if (!names.includes(chain)) {
      throw new AttackgraphError("NOT_FOUND", "chain not found in task", { task: id, chain });
    }
  }

  private runtimeFor(record: TaskRecord): Promise<TaskRuntime> {
    const existing = this.runtimes.get(record.id);
    if (existing !== undefined) return Promise.resolve(existing);

    const pending = this.runtimePromises.get(record.id);
    if (pending !== undefined) return pending;

    const opening = this.openRuntime(record).catch((error: unknown) => {
      this.runtimePromises.delete(record.id);
      throw error;
    });
    this.runtimePromises.set(record.id, opening);
    return opening;
  }

  private async openRuntime(record: TaskRecord): Promise<TaskRuntime> {
    const events = await TaskEventStore.open({
      filePath: join(record.runDir, RUN_FILES.events),
      agent: "attackgraph",
      onRevision: (chain, revision) => this.publishGraphRevision(record.id, chain, revision),
    });
    const runtime: TaskRuntime = {
      events,
      cache: new FileLayoutCache(join(record.runDir, RUN_DIRS.layout)),
      streamSeq: 0,
    };
    this.runtimes.set(record.id, runtime);
    this.runtimePromises.delete(record.id);
    return runtime;
  }

  private publishTaskStatus(record: TaskRecord): void {
    const runtime = this.runtimes.get(record.id);
    if (runtime === undefined) return;
    runtime.streamSeq += 1;
    this.hub.publishChunk(
      record.id,
      runtime.streamSeq,
      formatTaskStatusEvent(record, runtime.streamSeq),
    );
  }

  private publishGraphRevision(taskId: string, chain: string, revision: number): void {
    const runtime = this.runtimes.get(taskId);
    if (runtime === undefined) return;
    runtime.streamSeq += 1;
    this.hub.publishChunk(
      taskId,
      runtime.streamSeq,
      formatGraphRevisionEvent(chain, revision, runtime.streamSeq),
    );
  }

  /** Exposed for tests and future lifecycle code. */
  stateOf(id: string): TaskState {
    return this.getTask(id).status;
  }
}
