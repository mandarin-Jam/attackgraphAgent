import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type ChainSummary, nextUserNodeId, summarizeChains } from "@attackgraph/core";
import {
  applyPositionOverrides,
  FileLayoutCache,
  FileUserPositionStore,
  isLayoutFresh,
  type LayoutResult,
  layoutIncremental,
  type NodePosition,
  NodePositionSchema,
  renderSvg,
} from "@attackgraph/layout";
import { listTaskArtifacts, writeJsonAtomic } from "@attackgraph/reports";
import {
  AttackgraphError,
  formatZodError,
  type GlobalLimits,
  type GraphNode,
  type GraphProjection,
  NoteDiscussionMessageInputSchema,
  type NoteDiscussionReplyResult,
  NoteDiscussionStartInputSchema,
  type NoteDiscussionStartResult,
  type TaskConfigFile,
  TaskConfigFileSchema,
  type TaskRecord,
  type TaskSpec,
  TaskSpecSchema,
  type TaskState,
  UserNodeAddSchema,
} from "@attackgraph/shared";
import { assertTaskCapacity } from "./admission.js";
import { TaskEventStore } from "./event-store.js";
import { type NoteDiscussantFactory, NoteDiscussionService } from "./note-discussion.js";
import { RUN_DIRS, RUN_FILES, readTaskRecord } from "./run-dir.js";
import { SseHub } from "./sse.js";
import {
  createEventGraphToolStore,
  type TaskExecutionControl,
  type TaskExecutionOutcome,
  type TaskExecutor,
} from "./task-executor.js";
import { TaskRegistry } from "./task-registry.js";
import type {
  IndexedVulnerability,
  VulnIndex,
  VulnListResult,
  VulnQuery,
  VulnStats,
} from "./vuln-index.js";

const TASK_SPEC_FILE = "task-spec.json";

/** Older task specs included `sandbox.resources`; drop it before strict parsing. */
function stripLegacySandboxResources(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const sandbox = (raw as { sandbox?: unknown }).sandbox;
  if (typeof sandbox !== "object" || sandbox === null || !("resources" in sandbox)) return raw;
  const { resources: _resources, ...rest } = sandbox as Record<string, unknown>;
  return { ...(raw as Record<string, unknown>), sandbox: rest };
}

const NOTE_FALLBACK_TITLE = "用户注释";

/** Notes have no user-visible title; derive one for layout/search/SVG only. */
function deriveNoteTitle(lines: readonly string[]): string {
  const first = lines.find((line) => line.trim().length > 0)?.trim();
  return first === undefined ? NOTE_FALLBACK_TITLE : first;
}

/** "current" = tasks under this backend's runs root; "all" = global index. */
export type VulnScope = "current" | "all";

export interface TaskServiceOptions {
  runsRoot: string;
  now?: () => Date;
  idFactory?: (now: Date) => string;
  hub?: SseHub;
  /** SVC-5: global limits; task admission uses `max_concurrent_tasks`. */
  limits?: GlobalLimits;
  /** SVC-3 / AGT-5: starts the Agent runtime on resume. */
  executor?: TaskExecutor;
  /** Global cross-task vulnerability index; optional in focused unit tests. */
  vulnIndex?: VulnIndex;
  /** User-proxy communication agent for operator annotations. */
  noteDiscussantFactory?: NoteDiscussantFactory;
}

interface TaskRuntime {
  events: TaskEventStore;
  cache: FileLayoutCache;
  positions: FileUserPositionStore;
  streamSeq: number;
}

interface ActiveExecution {
  control: TaskExecutionControl;
  settled: Promise<void>;
}

export interface UserNodeResult {
  chain: string;
  revision: number;
  node: GraphNode;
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
  private readonly runsRoot: string;
  private readonly vulnIndex: VulnIndex | undefined;
  private readonly runtimes = new Map<string, TaskRuntime>();
  private readonly runtimePromises = new Map<string, Promise<TaskRuntime>>();
  private readonly executions = new Map<string, ActiveExecution>();
  private readonly specs = new Map<string, TaskSpec>();
  private readonly limits: GlobalLimits | undefined;
  private readonly executor: TaskExecutor | undefined;
  private readonly noteDiscussions: NoteDiscussionService | undefined;
  private initialized = false;
  private shuttingDown = false;

  constructor(options: TaskServiceOptions) {
    this.runsRoot = options.runsRoot;
    this.vulnIndex = options.vulnIndex;
    this.registry = new TaskRegistry({
      runsRoot: options.runsRoot,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
    });
    this.hub = options.hub ?? new SseHub();
    this.limits = options.limits;
    this.executor = options.executor;
    this.noteDiscussions =
      options.noteDiscussantFactory === undefined
        ? undefined
        : new NoteDiscussionService({
            discussantFactory: options.noteDiscussantFactory,
            taskFor: (taskId) => this.getTask(taskId),
            projectionFor: (taskId, chain) => this.projectionFor(taskId, chain),
          });
  }

  /**
   * Startup recovery (SVC-4, DESIGN F.2.3): running tasks are persisted as
   * `paused` with `pause_reason=restart`; no task is auto-resumed.
   */
  async init(): Promise<TaskRecord[]> {
    if (this.initialized) return this.registry.list();

    // The run root exists as soon as the application starts, so operators can
    // prepare working-directory inputs before the first task is created.
    await mkdir(this.runsRoot, { recursive: true });
    await this.registry.recoverAfterRestart();
    const records = this.registry.list();
    await Promise.all(records.map((record) => this.runtimeFor(record)));
    await this.reindexVulnerabilities();
    this.initialized = true;
    return records;
  }

  /** Rebuild this working directory's slice of the global vulnerability index. */
  private async reindexVulnerabilities(): Promise<void> {
    if (this.vulnIndex === undefined) return;
    await this.vulnIndex.reindexRunsRoot(this.runsRoot, (runDir) => readTaskRecord(runDir));
  }

  /**
   * Graceful shutdown: persist running tasks as restart-paused so a later
   * `init()` starts from a consistent state, then close SSE clients.
   */
  async stop(): Promise<void> {
    this.shuttingDown = true;
    const active = [...this.executions.values()];
    for (const execution of active) execution.control.cancel("shutdown");
    await Promise.allSettled(active.map((execution) => execution.settled));
    this.executions.clear();

    for (const record of this.registry.list()) {
      this.noteDiscussions?.clearTask(record.id);
      if (record.status !== "running") continue;
      await this.registry.transition(record.id, "paused", { pauseReason: "restart" });
    }
    this.hub.closeAll();
    this.initialized = false;
    this.shuttingDown = false;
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
    this.specs.set(record.id, parsed.task);
    await writeJsonAtomic(join(record.runDir, TASK_SPEC_FILE), parsed.task);
    this.publishTaskStatus(record);
    return record;
  }

  async pauseTask(id: string): Promise<TaskRecord> {
    const execution = this.executions.get(id);
    const record = await this.registry.transition(id, "paused", { pauseReason: "user" });
    this.publishTaskStatus(record);
    execution?.control.pause();
    return record;
  }

  /** Start a freshly created task. Only `pending` tasks can be started. */
  async startTask(id: string): Promise<TaskRecord> {
    const current = this.getTask(id);
    if (current.status !== "pending") {
      throw new AttackgraphError("INVALID_STATE", "task cannot be started", {
        task: id,
        status: current.status,
      });
    }
    return this.resumeTask(id);
  }

  async resumeTask(id: string): Promise<TaskRecord> {
    // A paused loop may still be finishing its current model call. Wait for
    // its checkpoint before starting a second loop over the same event log.
    const active = this.executions.get(id);
    if (active !== undefined) await active.settled;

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
    await this.launch(record, current.status === "paused");
    return this.getTask(id);
  }

  async cancelTask(id: string): Promise<TaskRecord> {
    const execution = this.executions.get(id);
    const record = await this.registry.transition(id, "cancelled");
    this.publishTaskStatus(record);
    execution?.control.cancel("user");
    return record;
  }

  /**
   * Delete a task, its run directory, and every indexed vulnerability that
   * belongs to it. There is no partial delete: a kept snapshot would come back
   * on the next startup scan.
   */
  async deleteTask(id: string): Promise<void> {
    this.getTask(id);
    const execution = this.executions.get(id);
    if (execution !== undefined) {
      execution.control.cancel("delete");
      await execution.settled;
    }
    this.noteDiscussions?.clearTask(id);
    const record = await this.registry.delete(id);
    this.vulnIndex?.deleteRunDir(record.runDir);
    this.runtimes.delete(id);
    this.runtimePromises.delete(id);
    this.specs.delete(id);
    this.executions.delete(id);
  }

  /**
   * Vulnerability search over the global index. `scope: "current"` limits
   * results to tasks in this backend's working directory.
   */
  listVulnerabilities(query: VulnQuery = {}, scope: VulnScope = "all"): VulnListResult {
    if (this.vulnIndex === undefined) return { total: 0, items: [] };
    return this.vulnIndex.list(scope === "current" ? { ...query, runsRoot: this.runsRoot } : query);
  }

  getVulnerability(uid: string): IndexedVulnerability {
    const item = this.vulnIndex?.get(uid);
    if (item === undefined) {
      throw new AttackgraphError("NOT_FOUND", "vulnerability not found", { uid });
    }
    return item;
  }

  vulnerabilityStats(scope: VulnScope = "all"): VulnStats {
    if (this.vulnIndex === undefined) {
      return {
        total: 0,
        bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        tasks: [],
      };
    }
    return this.vulnIndex.stats(scope === "current" ? this.runsRoot : undefined);
  }

  /** True while an executor loop is attached to the task. */
  isExecuting(id: string): boolean {
    return this.executions.has(id);
  }

  /** SVC-3: start the Agent runtime for a running task. */
  private async launch(record: TaskRecord, resume: boolean): Promise<void> {
    if (this.executor === undefined) return;
    const runtime = await this.runtimeFor(record);
    const store = createEventGraphToolStore(
      runtime.events,
      record.chains[0] ?? "root",
      "attackgraph",
    );
    const spec = await this.specFor(record);

    let control: TaskExecutionControl;
    try {
      control = await this.executor.start({
        task: record,
        ...(spec === undefined ? {} : { spec }),
        events: runtime.events,
        store,
        ...(resume ? { resume: true } : {}),
      });
    } catch (error) {
      await this.finishExecution(record.id, {
        status: "error",
        error: {
          code: "AGENT_ERROR",
          message: error instanceof Error ? error.message : String(error),
        },
      });
      return;
    }

    // The task may have been paused, cancelled, or deleted while `start` was
    // loading state. Do not let a stale loop run against a non-running task.
    if (this.registry.get(record.id)?.status !== "running") {
      control.cancel("state-changed");
    }

    const settled = control.result
      .then((outcome) => this.finishExecution(record.id, outcome))
      .catch((error: unknown) =>
        this.finishExecution(record.id, {
          status: "error",
          error: {
            code: "AGENT_ERROR",
            message: error instanceof Error ? error.message : String(error),
          },
        }),
      )
      .finally(() => {
        this.executions.delete(record.id);
      });
    this.executions.set(record.id, { control, settled });
  }

  /** Map one loop outcome onto the persisted task state machine. */
  private async finishExecution(id: string, outcome: TaskExecutionOutcome): Promise<void> {
    const record = this.registry.get(id);
    if (record === undefined || this.shuttingDown) return;

    try {
      let next: TaskRecord | undefined;
      if (outcome.status === "completed" && record.status === "running") {
        next = await this.registry.transition(id, "completed", { outcome: "success" });
      } else if (outcome.status === "error" && record.status === "running") {
        next = await this.registry.transition(id, "completed", {
          outcome: "error",
          ...(outcome.error === undefined ? {} : { errorSummary: outcome.error.message }),
        });
      } else if (outcome.status === "cancelled" && record.status === "running") {
        // A pause that lands while `start` is still booting cancels the stale
        // loop; the task must stay paused instead of becoming cancelled.
        next = await this.registry.transition(id, "cancelled");
      } else if (outcome.status === "paused" && record.status === "running") {
        next = await this.registry.transition(id, "paused", { pauseReason: "user" });
      }
      if (next !== undefined) this.publishTaskStatus(next);
      await this.syncTaskVulnerabilities(id);
    } catch {
      // A concurrent explicit transition already persisted the terminal state.
    }
  }

  /** Best-effort index refresh after the executor writes report artifacts. */
  private async syncTaskVulnerabilities(id: string): Promise<void> {
    if (this.vulnIndex === undefined) return;
    const record = this.registry.get(id);
    if (record === undefined) return;
    try {
      await this.vulnIndex.syncTask(record, this.runsRoot);
    } catch {
      // The run directory remains authoritative; the next startup reindex retries.
    }
  }

  private async specFor(record: TaskRecord): Promise<TaskSpec | undefined> {
    const cached = this.specs.get(record.id);
    if (cached !== undefined) return cached;
    try {
      const raw: unknown = JSON.parse(await readFile(join(record.runDir, TASK_SPEC_FILE), "utf8"));
      const parsed = TaskSpecSchema.safeParse(stripLegacySandboxResources(raw));
      if (!parsed.success) return undefined;
      this.specs.set(record.id, parsed.data);
      return parsed.data;
    } catch {
      return undefined;
    }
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
    return this.projectionFor(id, chain);
  }

  private async projectionFor(id: string, chain: string): Promise<GraphProjection> {
    await this.assertChain(id, chain);
    return (await this.runtimeFor(this.getTask(id))).events.projectionOf(chain);
  }

  /** Start a read-only discussion for one operator annotation (`U*`). */
  async startNoteDiscussion(
    id: string,
    chain: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<NoteDiscussionStartResult> {
    const parsed = NoteDiscussionStartInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    return this.requireNoteDiscussions().start(id, chain, parsed.data, signal);
  }

  /** Continue an existing note discussion; the session owns its frozen context. */
  async replyNoteDiscussion(
    id: string,
    chain: string,
    sessionId: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<NoteDiscussionReplyResult> {
    const parsed = NoteDiscussionMessageInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    return this.requireNoteDiscussions().reply(id, chain, sessionId, parsed.data, signal);
  }

  /** Close a discussion session; called when the popup closes. */
  endNoteDiscussion(id: string, chain: string, sessionId: string): void {
    this.noteDiscussions?.delete(id, chain, sessionId);
  }

  private requireNoteDiscussions(): NoteDiscussionService {
    if (this.noteDiscussions === undefined) {
      throw new AttackgraphError("AGENT_ERROR", "未配置模型，无法生成注释讨论");
    }
    return this.noteDiscussions;
  }

  /** Create an operator annotation node (`U*`); the Agent never authors these. */
  async createUserNode(id: string, chain: string, input: unknown): Promise<UserNodeResult> {
    const parsed = UserNodeAddSchema.safeParse(input);
    if (!parsed.success) {
      throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    await this.assertChain(id, chain);
    const runtime = await this.runtimeFor(this.getTask(id));
    const { result, value } = await runtime.events.appendWithProjection(chain, (projection) => {
      const nodeId = nextUserNodeId(new Set(projection.nodes.map((node) => node.id)));
      this.assertNoteTargets(chain, projection, parsed.data.anchor);
      return {
        inputs: [
          {
            op: "node.add" as const,
            data: {
              id: nodeId,
              type: "note" as const,
              status: "ready" as const,
              title: deriveNoteTitle(parsed.data.lines),
              lines: parsed.data.lines,
              refs: [],
              anchor: parsed.data.anchor,
            },
            agent: "user",
          },
        ],
        value: nodeId,
      };
    });
    return this.userNodeResult(runtime, chain, result.revision, value);
  }

  /** Operator notes may bind only to a visible node in their own chain. */
  private assertNoteTargets(chain: string, projection: GraphProjection, anchor: string): void {
    const visible = projection.nodes.some((node) => node.id === anchor && !node.archived);
    if (!visible) {
      throw new AttackgraphError("VALIDATION_ERROR", "绑定节点不存在或已归档", {
        chain,
        anchor,
      });
    }
  }

  private userNodeResult(
    runtime: TaskRuntime,
    chain: string,
    revision: number,
    nodeId: string,
  ): UserNodeResult {
    const node = runtime.events.projectionOf(chain).nodes.find((item) => item.id === nodeId);
    if (node === undefined) {
      throw new AttackgraphError("INTERNAL_ERROR", "用户节点写入后不可见", { node: nodeId });
    }
    return { chain, revision, node };
  }

  async layout(id: string, chain: string): Promise<LayoutResult> {
    const projection = await this.graph(id, chain);
    const runtime = await this.runtimeFor(this.getTask(id));
    const previous = await runtime.cache.read(chain);
    // Layout owns note positions: they are placed deterministically around
    // their anchors, so legacy drag overrides must not pull them elsewhere.
    const noteIds = new Set(
      projection.nodes.filter((node) => node.type === "note").map((node) => node.id),
    );
    const positions = Object.fromEntries(
      Object.entries(await runtime.positions.read(chain)).filter(([id]) => !noteIds.has(id)),
    );

    if (
      previous !== null &&
      isLayoutFresh(previous, projection) &&
      previous.revision === projection.revision
    ) {
      return applyPositionOverrides(previous, positions);
    }

    const { layout } = await layoutIncremental(projection, previous);
    await runtime.cache.write(layout);
    return applyPositionOverrides(layout, positions);
  }

  /** Persist an operator drag position; layout responses overlay these over ELK output. */
  async setUserNodePosition(
    id: string,
    chain: string,
    nodeId: string,
    input: unknown,
  ): Promise<{ chain: string; node: string; position: NodePosition }> {
    const parsed = NodePositionSchema.safeParse(input);
    if (!parsed.success) {
      throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error), {
        issues: parsed.error.issues,
      });
    }
    await this.assertChain(id, chain);
    const runtime = await this.runtimeFor(this.getTask(id));
    const node = runtime.events.projectionOf(chain).nodes.find((item) => item.id === nodeId);
    if (node === undefined) {
      throw new AttackgraphError("NOT_FOUND", "node not found in chain", { chain, node: nodeId });
    }
    if (node.type !== "note") {
      throw new AttackgraphError("VALIDATION_ERROR", "只能移动用户创建的注释节点", {
        node: nodeId,
      });
    }
    if (node.archived) {
      throw new AttackgraphError("CONFLICT", "node is archived", { node: nodeId });
    }
    const positions = await runtime.positions.set(chain, nodeId, parsed.data);
    return { chain, node: nodeId, position: positions[nodeId] ?? parsed.data };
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
      positions: new FileUserPositionStore(join(record.runDir, RUN_DIRS.layout)),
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
