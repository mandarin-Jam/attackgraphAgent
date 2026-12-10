import type { ChainSummary } from "@attackgraph/core";
import type {
  ArtifactEntry,
  AttachResult,
  AttackgraphEventEnvelope,
  IndexedVulnerability,
  InvokeChannel,
  InvokeFailure,
  InvokeInput,
  InvokeOutput,
  InvokeResult,
  LogQuery,
  LogRecord,
  MailboxMessage,
  MessagePostedPayload,
  PickedFile,
  PostMessageInput,
  TaskReports,
  UserNodePositionResult,
  VulnListResult,
  VulnQuery,
  VulnStats,
} from "@attackgraph/ipc";

export type { PickedFile };

/** 运行进度事件：工具开始/结束、文本草稿、节点状态变化。 */
export type TaskProgressEvent = AttackgraphEventEnvelope & {
  event: "agent.activity" | "graph.progress";
};

import type { LayoutResult } from "@attackgraph/layout";
import type {
  GlobalConfigUpdate,
  GlobalConfigView,
  GraphProjection,
  ModelCatalog,
  TaskRecord,
  TaskSpec,
} from "@attackgraph/shared";

/**
 * UI-1: typed client over Electron IPC.
 *
 * 桌面端通过 preload 暴露的 `window.attackgraph` 调用主进程；
 * 没有该桥接时（例如直接在浏览器里打开构建产物）会立刻抛出说明性错误，
 * 而不会静默退化成别的传输方式。
 */

export type {
  ArtifactEntry,
  IndexedVulnerability,
  PostMessageInput,
  TaskReports,
  UserNodePositionResult,
  VulnListResult,
  VulnQuery,
  VulnStats,
};

export interface ApiErrorPayload {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export class ApiClientError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(payload: ApiErrorPayload) {
    super(payload.message);
    this.name = "ApiClientError";
    this.code = payload.code;
    this.details = payload.details;
  }
}

/** 事件订阅回调；`envelope.event` 区分具体类型。 */
export type TaskEventSink = (envelope: AttackgraphEventEnvelope) => void;

/** preload 注入的最小接口，与 desktop 包的 AttackgraphBridge 对应。 */
export interface IpcTransport {
  invoke(channel: string, input?: unknown): Promise<unknown>;
  subscribe(taskId: string, handler: TaskEventSink): () => void;
  openConfigFile?(): Promise<{ path: string }>;
  dataRoot?(): Promise<{ root: string }>;
  /** 打开系统文件选择器；非桌面端缺省。 */
  pickAttachments?(): Promise<PickedFile[]>;
  /** 把拖入的 `File` 换成宿主路径；非桌面端缺省。 */
  getFilePath?(file: File): string;
}

export interface ApiClientOptions {
  /** 传输实现；默认取 `window.attackgraph`。 */
  transport?: IpcTransport;
}

function defaultTransport(): IpcTransport {
  const bridge = typeof window === "undefined" ? undefined : window.attackgraph;
  if (bridge === undefined) {
    throw new ApiClientError({
      code: "IPC_UNAVAILABLE",
      message: "当前环境没有桌面 IPC 桥接，无法连接本地服务",
    });
  }
  return bridge;
}

function failureOf(reason: unknown): never {
  if (reason instanceof ApiClientError) throw reason;
  const candidate = reason as Partial<InvokeFailure> | undefined;
  if (typeof candidate?.message === "string") {
    throw new ApiClientError({
      code: typeof candidate.code === "string" ? candidate.code : "IPC_ERROR",
      message: candidate.message,
      ...(candidate.details === undefined ? {} : { details: candidate.details }),
    });
  }
  throw new ApiClientError({
    code: "IPC_ERROR",
    message: reason instanceof Error ? reason.message : String(reason),
  });
}

export class AttackgraphApiClient {
  private readonly transport: IpcTransport;

  constructor(options: ApiClientOptions = {}) {
    this.transport = options.transport ?? defaultTransport();
  }

  health(): Promise<{ status: string }> {
    return this.call("attackgraph:health", undefined);
  }

  listModels(): Promise<ModelCatalog> {
    return this.call("attackgraph:models", undefined);
  }

  /** 读取配置（密钥已脱敏，只有 has_api_key）。 */
  getConfig(): Promise<GlobalConfigView> {
    return this.call("attackgraph:config:read", undefined);
  }

  /** 写入配置；`api_key` 留空表示保留原值。 */
  updateConfig(patch: GlobalConfigUpdate): Promise<GlobalConfigView> {
    return this.call("attackgraph:config:update", patch);
  }

  listTasks(): Promise<TaskRecord[]> {
    return this.call("attackgraph:tasks:list", undefined);
  }

  getTask(taskId: string): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:get", { taskId });
  }

  /** 创建任务；`start:false` 时不启动，等附件就绪后再调用 `startTask`。 */
  createTask(spec: TaskSpec, options: { start?: boolean } = {}): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:create", {
      spec,
      ...(options.start === undefined ? {} : { start: options.start }),
    });
  }

  /** 启动一个以 `start:false` 创建的任务。 */
  startTask(taskId: string): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:start", { taskId });
  }

  /**
   * 把已选中的本地文件复制进任务的 `workspace/attachments/`。
   * 只传宿主路径：主进程读取内容后再交给服务端落盘。
   */
  attachFiles(taskId: string, paths: string[]): Promise<AttachResult> {
    return this.call("attackgraph:tasks:attach", { taskId, paths } as never);
  }

  /** 打开系统文件选择器；没有桌面桥接时返回空列表。 */
  async pickAttachments(): Promise<PickedFile[]> {
    if (this.transport.pickAttachments === undefined) return [];
    try {
      return await this.transport.pickAttachments();
    } catch (reason) {
      failureOf(reason);
    }
  }

  /** 拖入文件的宿主路径；桌面端缺失或拿不到时返回空串。 */
  filePath(file: File): string {
    return this.transport.getFilePath?.(file) ?? "";
  }

  deleteTask(taskId: string): Promise<void> {
    return this.call("attackgraph:tasks:delete", { taskId });
  }

  listVulnerabilities(query: VulnQuery = {}): Promise<VulnListResult> {
    return this.call("attackgraph:vulns:list", query);
  }

  getVulnerability(uid: string): Promise<IndexedVulnerability> {
    return this.call("attackgraph:vulns:get", { uid });
  }

  vulnerabilityStats(): Promise<VulnStats> {
    return this.call("attackgraph:vulns:stats", undefined);
  }

  /** 应用日志：主进程/服务端/渲染端共用同一份记录。 */
  listLogs(query: LogQuery = {}): Promise<LogRecord[]> {
    return this.call("attackgraph:logs:list", query);
  }

  appendLog(record: LogRecord): Promise<{ accepted: boolean }> {
    return this.call("attackgraph:logs:append", record);
  }

  clearLogs(): Promise<{ cleared: boolean }> {
    return this.call("attackgraph:logs:clear", undefined);
  }

  logFile(): Promise<{ path: string }> {
    return this.call("attackgraph:logs:file", undefined);
  }

  pauseTask(taskId: string): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:pause", { taskId });
  }

  resumeTask(taskId: string): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:resume", { taskId });
  }

  /** 取消即终态：停止会话、释放容器并删除任务。 */
  cancelTask(taskId: string): Promise<void> {
    return this.call("attackgraph:tasks:cancel", { taskId });
  }

  /** 归档：停止 agent 会话并释放容器；任务变为只读。 */
  archiveTask(taskId: string): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:archive", { taskId });
  }

  chains(taskId: string): Promise<ChainSummary[]> {
    return this.call("attackgraph:chains:list", { taskId });
  }

  graph(taskId: string, chain: string): Promise<GraphProjection> {
    return this.call("attackgraph:chains:graph", { taskId, chain });
  }

  layout(taskId: string, chain: string): Promise<LayoutResult> {
    return this.call("attackgraph:chains:layout", { taskId, chain });
  }

  setUserNodePosition(
    taskId: string,
    chain: string,
    nodeId: string,
    position: { x: number; y: number },
  ): Promise<UserNodePositionResult> {
    return this.call("attackgraph:chains:set-position", { taskId, chain, nodeId, position });
  }

  /** 画布导出用的 SVG 文本；取代了原来的 `<img src>` 直连地址。 */
  svg(taskId: string, chain: string, revision?: number): Promise<string> {
    return this.call("attackgraph:chains:svg", {
      taskId,
      chain,
      ...(revision === undefined ? {} : { revision }),
    });
  }

  /** Inter-agent mailbox history for the persistent chat panel. */
  messages(
    taskId: string,
    agent?: string,
  ): Promise<{ taskId: string; messages: MailboxMessage[] }> {
    return this.call("attackgraph:task:messages", {
      taskId,
      ...(agent === undefined ? {} : { agent }),
    });
  }

  /** Post a message from the user agent. */
  postMessage(taskId: string, input: PostMessageInput): Promise<unknown> {
    return this.call("attackgraph:task:post-message", { taskId, message: input });
  }

  artifacts(taskId: string): Promise<{ taskId: string; artifacts: ArtifactEntry[] }> {
    return this.call("attackgraph:task:artifacts", { taskId });
  }

  reports(taskId: string): Promise<TaskReports> {
    return this.call("attackgraph:task:reports", { taskId });
  }

  /** Open the host-side ttyd terminal for a task container. */
  openSandboxTerminal(taskId: string): Promise<{ url: string }> {
    return this.call("attackgraph:sandbox-terminal:open", { taskId });
  }

  closeSandboxTerminal(taskId: string): Promise<{ closed: boolean }> {
    return this.call("attackgraph:sandbox-terminal:close", { taskId });
  }

  /** 订阅任务实时事件；返回取消订阅函数。 */
  watchTask(taskId: string, handler: TaskEventSink): () => void {
    return this.transport.subscribe(taskId, handler);
  }

  /** 订阅对话区新消息（`message.posted` 事件）；返回取消订阅函数。 */
  subscribeMessages(taskId: string, handler: (message: MessagePostedPayload) => void): () => void {
    return this.transport.subscribe(taskId, (envelope) => {
      if (envelope.event === "message.posted") {
        handler(envelope.payload as MessagePostedPayload);
      }
    });
  }

  /** 订阅运行进度：工具活动与节点状态变化。 */
  subscribeProgress(taskId: string, handler: (progress: TaskProgressEvent) => void): () => void {
    return this.transport.subscribe(taskId, (envelope) => {
      // The transport shares one channel for every task event; only forward the
      // two progress kinds so the handler's contract matches what it receives.
      if (envelope.event === "agent.activity" || envelope.event === "graph.progress") {
        handler(envelope as TaskProgressEvent);
      }
    });
  }

  openConfigFile(): Promise<{ path: string }> {
    if (this.transport.openConfigFile === undefined) {
      return Promise.reject(
        new ApiClientError({ code: "IPC_UNAVAILABLE", message: "桌面端不支持打开配置文件" }),
      );
    }
    return this.transport.openConfigFile();
  }

  dataRoot(): Promise<{ root: string }> {
    if (this.transport.dataRoot === undefined) {
      return Promise.reject(
        new ApiClientError({ code: "IPC_UNAVAILABLE", message: "桌面端不支持读取工作区" }),
      );
    }
    return this.transport.dataRoot();
  }

  private async call<C extends InvokeChannel>(
    channel: C,
    input: InvokeInput<C>,
  ): Promise<InvokeOutput<C>> {
    try {
      const value: unknown = await this.transport.invoke(channel, input);
      return value as InvokeOutput<C>;
    } catch (reason) {
      failureOf(reason);
    }
  }
}

/** 供测试复用：把一段失败结果转成异常。 */
export function invokeResultError(result: InvokeResult<never>): never {
  if (result.ok) throw new Error("调用成功，不应走到这里");
  failureOf(result.error);
}
