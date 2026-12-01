import type { ChainSummary } from "@attackgraph/core";
import type {
  ArtifactEntry,
  AttackgraphEventEnvelope,
  IndexedVulnerability,
  InvokeChannel,
  InvokeFailure,
  InvokeInput,
  InvokeOutput,
  InvokeResult,
  PostMessageInput,
  TaskAssets,
  TaskReports,
  UserNodePositionResult,
  VulnListResult,
  VulnQuery,
  VulnStats,
} from "@attackgraph/ipc";
import type { LayoutResult } from "@attackgraph/layout";
import type { Vulnerability } from "@attackgraph/reports";
import type {
  GlobalConfigUpdate,
  GlobalConfigView,
  GraphNode,
  GraphProjection,
  ModelCatalog,
  TaskConfigFile,
  TaskRecord,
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
  TaskAssets,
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
  workspaceRoot?(): Promise<{ root: string }>;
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

  createTask(config: TaskConfigFile): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:create", config);
  }

  deleteTask(taskId: string): Promise<void> {
    return this.call("attackgraph:tasks:delete", { taskId });
  }

  listVulnerabilities(query: VulnQuery = {}): Promise<VulnListResult> {
    return this.call("attackgraph:vulns:list", query);
  }

  vulnerabilityStats(scope: "current" | "all" = "all"): Promise<VulnStats> {
    return this.call("attackgraph:vulns:stats", { scope });
  }

  pauseTask(taskId: string): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:pause", { taskId });
  }

  resumeTask(taskId: string): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:resume", { taskId });
  }

  cancelTask(taskId: string): Promise<TaskRecord> {
    return this.call("attackgraph:tasks:cancel", { taskId });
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

  /** Derived asset view for the task asset page. */
  assets(taskId: string): Promise<TaskAssets> {
    return this.call("attackgraph:task:assets", { taskId });
  }

  /** Inter-agent mailbox history for the persistent chat panel. */
  messages(taskId: string, agent?: string): Promise<{ taskId: string; messages: unknown[] }> {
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

  /** 订阅任务实时事件；返回取消订阅函数。 */
  watchTask(taskId: string, handler: TaskEventSink): () => void {
    return this.transport.subscribe(taskId, handler);
  }

  openConfigFile(): Promise<{ path: string }> {
    if (this.transport.openConfigFile === undefined) {
      return Promise.reject(
        new ApiClientError({ code: "IPC_UNAVAILABLE", message: "桌面端不支持打开配置文件" }),
      );
    }
    return this.transport.openConfigFile();
  }

  workspaceRoot(): Promise<{ root: string }> {
    if (this.transport.workspaceRoot === undefined) {
      return Promise.reject(
        new ApiClientError({ code: "IPC_UNAVAILABLE", message: "桌面端不支持读取工作区" }),
      );
    }
    return this.transport.workspaceRoot();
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

export type { GraphNode, Vulnerability };
