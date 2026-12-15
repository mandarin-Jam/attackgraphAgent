import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Conversation } from "@attackgraph/agent";
import { type ChainSummary, summarizeChains } from "@attackgraph/core";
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
import {
  listStagedAttachments,
  listTaskArtifacts,
  taskRunPaths,
  type Vulnerability,
  writeJsonAtomic,
} from "@attackgraph/reports";
import {
  AttackgraphError,
  type ConversationEntry,
  formatZodError,
  GROUP_CHAT_ID,
  type GraphProjection,
  isResumableTaskState,
  isTerminalTaskState,
  type StagedAttachment,
  type TaskAttachmentUpload,
  type TaskRecord,
  type TaskSpec,
  TaskSpecSchema,
  type TaskState,
  USER_PARTICIPANT_ID,
  uniqueAttachmentNames,
} from "@attackgraph/shared";
import { AppLogger } from "./app-logger.js";
import { EventHub } from "./event-hub.js";
import { TaskEventStore } from "./event-store.js";
import { RUN_DIRS, RUN_FILES } from "./run-dir.js";
import {
  createEventGraphToolStore,
  type SandboxShellTarget,
  type TaskActivityPayload,
  type TaskExecutionControl,
  type TaskExecutionOutcome,
  type TaskExecutor,
  type TaskTurn,
} from "./task-executor.js";
import { TaskRegistry } from "./task-registry.js";
import { turnToConversationRecords } from "./turn-records.js";
import type {
  IndexedVulnerability,
  VulnIndex,
  VulnListResult,
  VulnQuery,
  VulnStats,
} from "./vuln-index.js";

const TASK_SPEC_FILE = "task-spec.json";

/** Upper bound per attachment; larger inputs belong in the sandbox by URL. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Upper bound across all attachments of one task. */
export const MAX_ATTACHMENTS_TOTAL_BYTES = 100 * 1024 * 1024;

/** Notes have no user-visible title; derive one for layout/search/SVG only. */

export interface TaskServiceOptions {
  runsRoot: string;
  now?: () => Date;
  idFactory?: (now: Date) => string;
  hub?: EventHub<TaskEvent>;
  /** SVC-3 / AGT-5: starts the Agent runtime on resume. */
  executor?: TaskExecutor;
  /** Global cross-task vulnerability index; optional in focused unit tests. */
  vulnIndex?: VulnIndex;
  /** Application log store; defaults to an in-memory logger. */
  logger?: AppLogger;
}

interface TaskRuntime {
  events: TaskEventStore;
  cache: FileLayoutCache;
  positions: FileUserPositionStore;
  conversation: Conversation;
  streamSeq: number;
}

interface ActiveExecution {
  control: TaskExecutionControl;
  settled: Promise<void>;
}

export interface ArtifactEntry {
  kind: string;
  name: string;
  bytes: number;
  modifiedAt: string;
}

export interface TaskReports {
  summary: string | null;
  vulnerabilities: Vulnerability[];
}

/** 任务事件：直接是结构化对象，不存在文本协议。 */
export type TaskEvent =
  | { event: "task.status"; payload: TaskStatusPayload }
  | { event: "graph.revision"; payload: GraphRevisionPayload }
  | { event: "agent.activity"; payload: AgentActivityPayload }
  | { event: "artifact.ready"; payload: ArtifactReadyPayload }
  | { event: "vulnerability.created"; payload: VulnerabilityCreatedPayload }
  | { event: "message.posted"; payload: MessagePostedPayload };

export interface TaskStatusPayload {
  id: string;
  status: string;
  pauseReason?: string;
  outcome?: string;
  errorSummary?: string;
  /** 终态结束时间；运行中的任务没有该字段。 */
  endedAt?: string;
}

export interface GraphRevisionPayload {
  chain: string;
  revision: number;
}

/** 运行期实时活动：工具开始/结束与尚未提交的文本草稿。 */
export type AgentActivityPayload = TaskActivityPayload;

export interface ArtifactReadyPayload {
  kind: string;
  path: string;
}

export interface VulnerabilityCreatedPayload {
  id: string;
  title: string;
  severity: string;
}

/** 对话区新消息：mailbox 追加后立即推送，UI 无需轮询。 */
export interface MessagePostedPayload {
  id: string;
  seq: number;
  from: string;
  to: string;
  kind: string;
  body: string;
  refs: string[];
  createdAt: string;
  fromName?: string;
  fromRole?: string;
  toName?: string;
  toChain?: string;
  groupId?: string;
  /** 同一轮的推理/工具记录与回复共享该 id，UI 据此把过程折叠到回复下。 */
  turnId?: string;
  broadcast?: boolean;
}

export function taskStatusEvent(record: TaskRecord): TaskEvent {
  return {
    event: "task.status",
    payload: {
      id: record.id,
      status: record.status,
      ...(record.pauseReason === undefined ? {} : { pauseReason: record.pauseReason }),
      ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
      ...(record.errorSummary === undefined ? {} : { errorSummary: record.errorSummary }),
      ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }),
    },
  };
}

export function graphRevisionEvent(chain: string, revision: number): TaskEvent {
  return { event: "graph.revision", payload: { chain, revision } };
}

export function agentActivityEvent(activity: AgentActivityPayload): TaskEvent {
  return { event: "agent.activity", payload: activity };
}

export function vulnerabilityCreatedEvent(id: string, title: string, severity: string): TaskEvent {
  return { event: "vulnerability.created", payload: { id, title, severity } };
}

/** 对话区新消息事件：把 mailbox 追加实时推给 UI，避免 5s 轮询。 */
export function messagePostedEvent(message: ConversationEntry): TaskEvent {
  return {
    event: "message.posted",
    payload: {
      id: message.id,
      seq: message.seq,
      from: message.from,
      to: message.to,
      kind: message.kind,
      body: message.body,
      refs: [...message.refs],
      createdAt: message.createdAt,
      ...(message.fromName === undefined ? {} : { fromName: message.fromName }),
      ...(message.fromRole === undefined ? {} : { fromRole: message.fromRole }),
      ...(message.toName === undefined ? {} : { toName: message.toName }),
      ...(message.toChain === undefined ? {} : { toChain: message.toChain }),
      ...(message.turnId === undefined ? {} : { turnId: message.turnId }),
      ...(message.broadcast === undefined ? {} : { broadcast: message.broadcast }),
    },
  };
}

/**
 * Map an `@agent` name onto a known chain. Accepts an exact chain name, or a
 * unique prefix match so `@recon` reaches the `recon-1` agent.
 */
function resolveAgentName(name: string, known: ReadonlySet<string>): string | undefined {
  const target = name.trim();
  if (target === "") return undefined;
  if (known.has(target)) return target;
  const matches = [...known].filter((chain) => chain.startsWith(target));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Server-side task orchestration (SVC-3): owns registry-backed records, the
 * per-task event store, layout cache, and task-level event notifications.
 */
export class TaskService {
  readonly hub: EventHub<TaskEvent>;
  /** Application log store shared with the host process. */
  readonly logger: AppLogger;

  private readonly registry: TaskRegistry;
  private readonly runsRoot: string;
  private readonly vulnIndex: VulnIndex | undefined;
  private readonly runtimes = new Map<string, TaskRuntime>();
  private readonly runtimePromises = new Map<string, Promise<TaskRuntime>>();
  private readonly executions = new Map<string, ActiveExecution>();
  private readonly specs = new Map<string, TaskSpec>();
  /** 进行中的销毁操作：并发取消/删除合并成一次，避免两个 rm 抢同一个目录。 */
  private readonly discards = new Map<string, Promise<void>>();
  private readonly executor: TaskExecutor | undefined;
  private initialized = false;
  private shuttingDown = false;

  constructor(options: TaskServiceOptions) {
    this.runsRoot = options.runsRoot;
    this.vulnIndex = options.vulnIndex;
    this.logger = options.logger ?? new AppLogger();
    this.registry = new TaskRegistry({
      runsRoot: options.runsRoot,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
    });
    this.hub = options.hub ?? new EventHub();
    this.executor = options.executor;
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
    // Nothing is auto-resumed, so managed containers/networks from an earlier
    // process are orphans. Cleanup is best effort and must not block startup.
    await this.executor?.reap?.().catch(() => undefined);
    const records = this.registry.list();
    this.logger.info("app", `服务启动：${records.length} 个既有任务`);
    await Promise.all(records.map((record) => this.runtimeFor(record)));
    await this.releaseStaleSuspends(records);
    this.initialized = true;
    return records;
  }

  /**
   * A node suspended for an operator reply has no run to resume it after a
   * restart (message delivery only resumes on the next turn), so it would stay
   * frozen on the canvas. Record it as a partial result instead: the reasoning
   * step survived, it just cannot continue. Replayed through the event log, so
   * the graph stays an append-only fact.
   */
  private async releaseStaleSuspends(records: readonly TaskRecord[]): Promise<void> {
    for (const record of records) {
      if (record.status === "archived") continue;
      try {
        const runtime = await this.runtimeFor(record);
        for (const chain of record.chains) {
          const suspended = runtime.events
            .projectionOf(chain)
            .nodes.filter((node) => node.status === "suspended");
          if (suspended.length === 0) continue;
          await runtime.events.append(
            chain,
            suspended.map((node) => ({
              op: "node.update" as const,
              data: { id: node.id, status: "partial" as const },
            })),
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn("app", `恢复 ${record.id} 的 suspended 节点失败：${message}`);
      }
    }
  }

  /**
   * Graceful shutdown: persist running tasks as restart-paused so a later
   * `init()` starts from a consistent state, then close SSE clients.
   */
  async stop(): Promise<void> {
    this.shuttingDown = true;
    this.logger.info("app", "服务关闭");
    const active = [...this.executions.values()];
    for (const execution of active) execution.control.cancel("shutdown");
    await Promise.allSettled(active.map((execution) => execution.settled));
    this.executions.clear();
    // Paused tasks have no live loop; release their retained sandboxes so a
    // process exit does not leak containers. Resume rebuilds them later.
    await this.executor?.shutdown?.();

    for (const record of this.registry.list()) {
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

  async createTask(spec: TaskSpec): Promise<TaskRecord> {
    const parsed = TaskSpecSchema.parse(spec);
    const record = await this.registry.create({
      name: parsed.name,
      targets: [...parsed.targets],
      model: parsed.model,
    });

    await this.runtimeFor(record);
    this.specs.set(record.id, parsed);
    await writeJsonAtomic(join(record.runDir, TASK_SPEC_FILE), parsed);
    this.vulnIndex?.createTask(record);
    this.publishTaskStatus(record);
    this.logger.info("task", `创建任务 ${record.id}：${record.name}`);
    return record;
  }

  /**
   * Stage user attachments into `workspace/attachments/`. Callers pass file
   * *contents*, so the service never trusts a host path from the renderer and
   * the same path works whether the host is local or remote. Names are
   * de-duplicated; a staged file never overwrites an existing attachment.
   */
  async attachFiles(input: TaskAttachmentUpload): Promise<StagedAttachment[]> {
    const record = this.getTask(input.taskId);
    if (isTerminalTaskState(record.status)) {
      throw new AttackgraphError("INVALID_STATE", "任务已归档，无法再添加附件", {
        taskId: record.id,
        status: record.status,
      });
    }
    if (input.files.length === 0) return listStagedAttachments(record.runDir);

    const decoded = input.files.map((file) => ({
      name: file.name,
      buffer:
        file.encoding === "base64"
          ? Buffer.from(file.content, "base64")
          : Buffer.from(file.content),
    }));
    let total = 0;
    for (const file of decoded) {
      if (file.buffer.length === 0) {
        throw new AttackgraphError("VALIDATION_ERROR", `附件内容为空：${file.name}`);
      }
      if (file.buffer.length > MAX_ATTACHMENT_BYTES) {
        throw new AttackgraphError("VALIDATION_ERROR", `单个附件不能超过 25 MB：${file.name}`, {
          name: file.name,
          bytes: file.buffer.length,
        });
      }
      total += file.buffer.length;
    }
    if (total > MAX_ATTACHMENTS_TOTAL_BYTES) {
      throw new AttackgraphError("VALIDATION_ERROR", "附件总大小不能超过 100 MB", { bytes: total });
    }

    const dir = taskRunPaths(record.runDir).attachmentsDir;
    await mkdir(dir, { recursive: true });
    const names = uniqueAttachmentNames(decoded.map((file) => file.name));
    for (const [index, file] of decoded.entries()) {
      await writeFile(join(dir, names[index] as string), file.buffer);
    }

    this.logger.info("task", `暂存附件 ${record.id}：${decoded.length} 个文件`);
    return listStagedAttachments(record.runDir);
  }

  /** Files already staged under `workspace/attachments/`, in name order. */
  async listAttachments(id: string): Promise<StagedAttachment[]> {
    return listStagedAttachments(this.getTask(id).runDir);
  }

  async pauseTask(id: string): Promise<TaskRecord> {
    const execution = this.executions.get(id);
    const record = await this.registry.transition(id, "paused", { pauseReason: "user" });
    this.publishTaskStatus(record);
    execution?.control.pause();
    this.logger.info("task", `暂停任务 ${id}`);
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

  async resumeTask(
    id: string,
    options: { awaitingInstruction?: boolean } = {},
  ): Promise<TaskRecord> {
    // A paused loop may still be finishing its current model call. Wait for
    // its checkpoint before starting a second loop over the same event log.
    const active = this.executions.get(id);
    if (active !== undefined) await active.settled;

    const current = this.getTask(id);
    // `completed` is resumable too: the run summarized and awaits instructions.
    if (!isResumableTaskState(current.status)) {
      throw new AttackgraphError("INVALID_STATE", "task cannot be resumed", {
        task: id,
        status: current.status,
      });
    }
    const record = await this.registry.transition(id, "running");
    this.publishTaskStatus(record);
    // Any non-fresh start is a resume: rebuild the sandbox and re-use graph state.
    await this.launch(record, current.status !== "pending", options);
    return this.getTask(id);
  }

  /** Mark a running task completed (agent summarized) so it stays resumable. */
  async markComplete(id: string): Promise<TaskRecord> {
    const record = await this.registry.transition(id, "completed", { outcome: "success" });
    this.publishTaskStatus(record);
    return record;
  }

  /**
   * Archive: the true end of a task. Stop the agent loop, release the sandbox
   * container, and leave the run directory read-only. Resuming is refused.
   */
  async archiveTask(id: string): Promise<TaskRecord> {
    const current = this.getTask(id);
    if (current.status === "archived") return current;

    const execution = this.executions.get(id);
    if (execution !== undefined) {
      // Cancel is how a live loop is stopped; the status is then archived.
      execution.control.cancel("archive");
      await execution.settled;
    }
    const record = await this.registry.transition(id, "archived");
    this.publishTaskStatus(record);
    await this.executor?.dispose?.(id);
    this.logger.info("task", `归档任务 ${id}`);
    return record;
  }

  /**
   * Cancel is a terminal discard: stop the loop, release the sandbox, and
   * delete the run directory. It never leaves a `cancelled` record behind.
   */
  async cancelTask(id: string): Promise<void> {
    await this.discardTask(id, "user", "取消并删除任务");
  }

  /**
   * Delete a task, its run directory, and every vulnerability bound to it.
   * The index delete cascades from the task row.
   */
  async deleteTask(id: string): Promise<void> {
    await this.discardTask(id, "delete", "删除任务");
  }

  /**
   * Stop the loop, release the sandbox, then drop the run directory.
   *
   * 顺序不能反：沙箱把 `<runDir>/workspace` 以 bind mount 挂进容器，容器还在
   * 运行时删除该目录，Windows 会返回 EPERM（目录被占用）。必须先拆沙箱。
   */
  private async discardTask(id: string, reason: string, logLabel: string): Promise<void> {
    // 并发调用（重复点击、列表与详情同时触发）复用同一次销毁：两条 rm 同时
    // 删除同一目录时 Windows 会返回 EPERM。
    const running = this.discards.get(id);
    if (running !== undefined) return running;

    const operation = this.runDiscard(id, reason, logLabel).finally(() => {
      this.discards.delete(id);
    });
    this.discards.set(id, operation);
    return operation;
  }

  private async runDiscard(id: string, reason: string, logLabel: string): Promise<void> {
    this.getTask(id);
    const execution = this.executions.get(id);
    if (execution !== undefined) {
      execution.control.cancel(reason);
      await execution.settled;
    }
    await this.executor?.dispose?.(id);
    await this.registry.delete(id);
    this.vulnIndex?.deleteTask(id);
    this.runtimes.delete(id);
    this.runtimePromises.delete(id);
    this.specs.delete(id);
    this.executions.delete(id);
    this.logger.info("task", `${logLabel} ${id}`);
  }

  /** Vulnerability search over the task-keyed index. */
  listVulnerabilities(query: VulnQuery = {}): VulnListResult {
    if (this.vulnIndex === undefined) return { total: 0, items: [] };
    return this.vulnIndex.list(query);
  }

  getVulnerability(uid: string): IndexedVulnerability {
    const item = this.vulnIndex?.get(uid);
    if (item === undefined) {
      throw new AttackgraphError("NOT_FOUND", "vulnerability not found", { uid });
    }
    return item;
  }

  vulnerabilityStats(): VulnStats {
    if (this.vulnIndex === undefined) {
      return {
        total: 0,
        bySeverity: { critical: 0, high: 0, medium: 0, low: 0, info: 0 },
        tasks: [],
      };
    }
    return this.vulnIndex.stats();
  }

  /** True while an executor loop is attached to the task. */
  isExecuting(id: string): boolean {
    return this.executions.has(id);
  }

  /** SVC-3: start the Agent runtime for a running task. */
  private async launch(
    record: TaskRecord,
    resume: boolean,
    options: { awaitingInstruction?: boolean } = {},
  ): Promise<void> {
    if (this.executor === undefined) return;
    const runtime = await this.runtimeFor(record);
    const store = createEventGraphToolStore(
      runtime.events,
      record.chains[0] ?? "composer",
      "attackgraph",
      runtime.conversation,
    );
    const agentId = "composer";
    const composerChain = record.chains[0] ?? "composer";
    // Graph tools bind new nodes to `<chain>/<nodeId>`s the model cites in the
    // reply, so the canvas can jump back to this turn's answer message.
    const nodeRefChains = record.chains.length === 0 ? [composerChain] : record.chains;
    const chainOf = (nodeRef: string): string =>
      nodeRefChains.find((candidate) => nodeRef.startsWith(`${candidate}/`)) ?? composerChain;
    const onTurn = (turn: TaskTurn): Promise<void> =>
      this.recordTurn(record.id, runtime.conversation, composerChain, agentId, turn, chainOf);
    const spec = await this.specFor(record);
    const vulnerabilities =
      this.vulnIndex === undefined
        ? undefined
        : {
            initial: this.vulnIndex.reportsForTask(record.id),
            save: (report: Vulnerability) => {
              this.vulnIndex?.ingestVulnerability(record.id, report);
              this.publishVulnerabilityCreated(record.id, report);
            },
          };

    // Give the prompt the attachments the user staged before this run starts.
    // This is a separate request field: `spec` is a strict, persisted schema.
    const attachments = await listStagedAttachments(record.runDir);

    let control: TaskExecutionControl;
    try {
      control = await this.executor.start({
        task: record,
        ...(spec === undefined ? {} : { spec }),
        ...(attachments.length === 0 ? {} : { stagedAttachments: attachments }),
        events: runtime.events,
        store,
        conversation: runtime.conversation,
        ...(vulnerabilities === undefined ? {} : { vulnerabilities }),
        ...(resume ? { resume: true } : {}),
        ...(options.awaitingInstruction === true ? { awaitingInstruction: true } : {}),
        onActivity: (activity) => this.publishAgentActivity(record.id, activity),
        onTurn,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error("task", `启动失败 ${record.id}：${message}`);
      await this.finishExecution(record.id, {
        status: "error",
        error: { code: "AGENT_ERROR", message },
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
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error("task", `运行异常 ${record.id}：${message}`);
        return this.finishExecution(record.id, {
          status: "error",
          error: { code: "AGENT_ERROR", message },
        });
      })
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
      // `completed` keeps the sandbox alive so the user can continue the task;
      // the container is released on archive, cancel, or app shutdown.
      if (outcome.status === "completed" && record.status === "running") {
        next = await this.registry.transition(id, "completed", { outcome: "success" });
      } else if (outcome.status === "error" && record.status === "running") {
        next = await this.registry.transition(id, "completed", {
          outcome: "error",
          ...(outcome.error === undefined ? {} : { errorSummary: outcome.error.message }),
        });
      } else if (outcome.status === "cancelled" && record.status === "running") {
        // A pause that lands while `start` is still booting cancels the stale
        // loop; the task must stay paused instead of being discarded.
        next = await this.registry.transition(id, "paused", { pauseReason: "user" });
      } else if (outcome.status === "paused" && record.status === "running") {
        next = await this.registry.transition(id, "paused", { pauseReason: "user" });
      }
      if (next !== undefined) {
        this.logger.info("task", `任务 ${id} 状态：${next.status}`);
        this.publishTaskStatus(next);
      }
      if (outcome.status === "error") {
        this.logger.error("task", `任务 ${id} 失败：${outcome.error?.message ?? "未知错误"}`);
      }
    } catch {
      // A concurrent explicit transition already persisted the terminal state.
    }
  }

  private async specFor(record: TaskRecord): Promise<TaskSpec | undefined> {
    const cached = this.specs.get(record.id);
    if (cached !== undefined) return cached;
    try {
      const raw: unknown = JSON.parse(await readFile(join(record.runDir, TASK_SPEC_FILE), "utf8"));
      const parsed = TaskSpecSchema.safeParse(raw);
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

  async layout(id: string, chain: string): Promise<LayoutResult> {
    const projection = await this.graph(id, chain);
    const runtime = await this.runtimeFor(this.getTask(id));
    const previous = await runtime.cache.read(chain);
    const positions = await runtime.positions.read(chain);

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

  /**
   * The task's whole conversation timeline, oldest first.
   *
   * Returns every record — operator messages, agent-to-agent traffic, and the
   * model's own reasoning/tool/text output. The panel decides what to show;
   * filtering here would hide the process records a reply is folded with.
   *
   * `agent` is accepted for compatibility but no longer filters: the panel has
   * its own speaker filter, and a server-side filter cannot express "keep the
   * reasoning of the retained speakers".
   */
  async messages(id: string, _agent?: string): Promise<ConversationEntry[]> {
    const record = this.getTask(id);
    const runtime = await this.runtimeFor(record);
    return runtime.conversation.stream();
  }

  /**
   * Post an operator message into the task's group chat.
   *
   * Group-chat semantics: one message, one record. The operator writes to the
   * room, not to a mailbox copy per agent, so the panel shows a single bubble
   * regardless of how many agents read it.
   *
   * Routing:
   * 1. `to` — an explicit `@agent` mention; only that chain acts on it;
   * 2. otherwise everyone (`broadcast`).
   *
   * Delivery is decided at read time by `pendingFor`, which matches addressed
   * messages and room-wide ones, so no per-recipient duplicates are written.
   */
  async postMessage(
    id: string,
    input: {
      from: string;
      to?: string;
      body: string;
      broadcast?: boolean;
    },
  ): Promise<ConversationEntry[]> {
    const record = this.getTask(id);
    if (record.status === "cancelled" || record.status === "archived") {
      throw new AttackgraphError("INVALID_STATE", "task is finished", { task: id });
    }
    // Any waiting state wakes on an operator message: `completed` acts on the
    // instruction, `paused` is told to answer first (chat-only). A run that
    // ended with `outcome: "error"` and a `pending` task are not resumable here:
    // accepting the message would leave the operator waiting forever, so reject
    // it and say what to do instead.
    const operator = input.from === USER_PARTICIPANT_ID;
    const failed = record.status === "completed" && record.outcome === "error";
    if (operator && (failed || record.status === "pending")) {
      throw new AttackgraphError(
        "INVALID_STATE",
        failed
          ? "任务已因错误结束，消息未发送；请新建任务或重新发起"
          : "任务尚未启动，消息未发送；请先启动任务",
        { task: id, status: record.status },
      );
    }
    const waking = operator && (record.status === "completed" || record.status === "paused");
    const runtime = await this.runtimeFor(record);
    if (!operator) {
      // Non-operator callers keep the explicit target (tests / host tools).
      return [
        await runtime.conversation.append({
          from: input.from,
          to: input.to ?? "composer",
          kind: "message",
          body: input.body,
        }),
      ];
    }

    const targets = await this.resolveOperatorTargets(runtime, input);
    const roomWide = targets.broadcast;
    // One record for the room. A mention still has a concrete `to` so only that
    // agent acts; a room-wide message is addressed to the room itself.
    const message = await runtime.conversation.append({
      from: USER_PARTICIPANT_ID,
      fromName: "操作者",
      fromChain: "",
      to: roomWide ? GROUP_CHAT_ID : (targets.chains[0] ?? GROUP_CHAT_ID),
      toName: roomWide ? "群聊" : (targets.chains[0] ?? "群聊"),
      ...(roomWide ? {} : { toChain: targets.chains[0] }),
      kind: "message",
      body: input.body,
      ...(roomWide ? { broadcast: true } : {}),
    });

    // 先把操作者指令写入 mailbox，再唤醒任务，保证唤醒后的首轮读得到这条消息。
    if (waking) await this.resumeTask(id, { awaitingInstruction: true });
    return [message];
  }

  /**
   * Resolve operator routing: explicit `@agent`, otherwise the whole room.
   * `broadcast` means "every agent should look at this", which is a single
   * room-wide record rather than a fan-out.
   */
  private async resolveOperatorTargets(
    runtime: TaskRuntime,
    input: { to?: string; broadcast?: boolean },
  ): Promise<{ chains: string[]; broadcast: boolean }> {
    const known = new Set(["composer", ...runtime.events.chainNames()]);

    const explicit = input.to === undefined ? undefined : resolveAgentName(input.to, known);
    if (explicit !== undefined) return { chains: [explicit], broadcast: false };

    return { chains: [...known].sort(), broadcast: true };
  }

  /**
   * Persist one structured turn into the conversation.
   *
   * Every output the model produces is recorded — reasoning, tool calls, and
   * text. These are display-only kinds: they go to the operator's timeline and
   * are never delivered to another agent.
   */
  private async recordTurn(
    taskId: string,
    conversation: Conversation,
    chain: string,
    agentId: string,
    turn: TaskTurn,
    chainOf?: (nodeRef: string) => string,
  ): Promise<void> {
    // One record batch per model call: a step keeps its own bubble, and the
    // answer-only close carries the run's turn id so the chat folds the run's
    // process under the single reply it produced.
    const records = turnToConversationRecords(turn, {
      agentId,
      agentName: chain,
      chain,
      role: "composer",
      turnId: turn.turnId ?? randomUUID(),
      // Citations are how the reply links back to the canvas: keep only refs that
      // name this task's chains, so a stray `foo/bar` in prose stays plain text.
      ...(chainOf === undefined
        ? {}
        : {
            resolveRef: (nodeRef: string, refChain: string) =>
              chainOf(nodeRef) === refChain ? nodeRef : undefined,
          }),
    });
    for (const record of records) {
      try {
        await conversation.append(record);
      } catch (error) {
        // Narrating the run must never break the run itself.
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn("task", `写入会话记录失败 ${taskId}：${message}`);
      }
    }
  }

  /** Target container for the host-side ttyd terminal. */
  async sandboxShellTarget(id: string): Promise<SandboxShellTarget> {
    this.getTask(id);
    const executor = this.executor;
    if (executor?.shellTarget === undefined) {
      throw new AttackgraphError("INVALID_STATE", "当前运行时未提供沙箱终端");
    }
    return executor.shellTarget(id);
  }

  async reports(id: string): Promise<TaskReports> {
    const record = this.getTask(id);
    let summary: string | null = null;

    try {
      summary = await readFile(join(record.runDir, RUN_FILES.taskSummary), "utf8");
    } catch {
      summary = null;
    }

    return { summary, vulnerabilities: this.vulnIndex?.reportsForTask(id) ?? [] };
  }

  /** 新订阅者的首帧：当前任务状态。 */
  taskStatusFrame(id: string): TaskEvent {
    return taskStatusEvent(this.getTask(id));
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
      conversation: new Conversation({
        dir: join(record.runDir, RUN_DIRS.messages),
        // 追加即推送：对话区不必轮询 mailbox。
        onAppend: (message) => this.publishMessagePosted(record.id, message),
      }),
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
    this.hub.publish(record.id, runtime.streamSeq, taskStatusEvent(record));
  }

  private publishGraphRevision(taskId: string, chain: string, revision: number): void {
    const runtime = this.runtimes.get(taskId);
    if (runtime === undefined) return;
    runtime.streamSeq += 1;
    this.hub.publish(taskId, runtime.streamSeq, graphRevisionEvent(chain, revision));
  }

  private publishVulnerabilityCreated(taskId: string, report: Vulnerability): void {
    const runtime = this.runtimes.get(taskId);
    if (runtime === undefined) return;
    runtime.streamSeq += 1;
    this.hub.publish(
      taskId,
      runtime.streamSeq,
      vulnerabilityCreatedEvent(report.id, report.title, report.severity),
    );
  }

  private publishAgentActivity(taskId: string, activity: AgentActivityPayload): void {
    const runtime = this.runtimes.get(taskId);
    if (runtime === undefined) return;
    runtime.streamSeq += 1;
    this.hub.publish(taskId, runtime.streamSeq, agentActivityEvent(activity));
  }

  private publishMessagePosted(taskId: string, message: ConversationEntry): void {
    const runtime = this.runtimes.get(taskId);
    if (runtime === undefined) return;
    runtime.streamSeq += 1;
    this.hub.publish(taskId, runtime.streamSeq, messagePostedEvent(message));
  }

  /** Exposed for tests and future lifecycle code. */
  stateOf(id: string): TaskState {
    return this.getTask(id).status;
  }
}
