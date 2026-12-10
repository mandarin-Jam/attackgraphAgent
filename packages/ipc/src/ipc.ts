import type { ChainSummary } from "@attackgraph/core";
import type { LayoutResult } from "@attackgraph/layout";
import type { Vulnerability } from "@attackgraph/reports";
import type {
  GlobalConfigUpdate,
  GlobalConfigView,
  GraphProjection,
  LogQuery,
  LogRecord,
  MailboxMessage,
  MessageKind,
  ModelCatalog,
  StagedAttachment,
  TaskAttachmentUpload,
  TaskCreateRequest,
  TaskRecord,
} from "@attackgraph/shared";

export type {
  LogLevel,
  LogQuery,
  LogRecord,
  MailboxMessage,
  MessageKind,
  StagedAttachment,
  TaskAttachment,
  TaskAttachmentUpload,
} from "@attackgraph/shared";

/** A local file chosen through the host file picker. */
export interface PickedFile {
  name: string;
  path: string;
  bytes: number;
}

export interface AttachResult {
  taskId: string;
  attachments: StagedAttachment[];
}

/**
 * 渲染进程 ↔ 主进程的 IPC 契约。
 *
 * 只有两份定义彼此对应：`AttackgraphInvokeMap` 描述请求/响应，
 * `AttackgraphEventMap` 描述主进程主动推送。两者都是纯类型，
 * 主进程与渲染进程共享同一份，避免契约漂移。
 */

export interface ApiErrorPayload {
  code: string;
  message: string;
  details?: Record<string, unknown>;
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

export interface IndexedVulnerability {
  uid: string;
  taskId: string;
  taskName: string;
  targets: string[];
  vulnerability: Vulnerability;
  indexedAt: string;
}

export interface VulnListResult {
  total: number;
  items: IndexedVulnerability[];
}

export interface IndexedTaskSummary {
  taskId: string;
  taskName: string;
  targets: string[];
  vulnerabilityCount: number;
}

export interface VulnStats {
  total: number;
  bySeverity: Record<string, number>;
  tasks: IndexedTaskSummary[];
}

export interface VulnQuery {
  q?: string;
  severity?: "critical" | "high" | "medium" | "low" | "info";
  taskId?: string;
  limit?: number;
  offset?: number;
}

export interface UserNodePositionResult {
  chain: string;
  node: string;
  position: { x: number; y: number };
}

export interface PostMessageInput {
  from: string;
  /** Ignored for operator messages: targets are inferred from refs. */
  to?: string;
  kind: MessageKind;
  body: string;
  refs?: string[];
}

/**
 * 请求/响应通道。键名就是 IPC 频道名，值与 `AttackgraphApiClient` 的方法签名一致。
 */
export interface SandboxShellTarget {
  containerId: string;
}

export interface AttackgraphInvokeMap {
  "attackgraph:health": { input: undefined; output: { status: string } };
  "attackgraph:models": { input: undefined; output: ModelCatalog };

  "attackgraph:config:read": { input: undefined; output: GlobalConfigView };
  "attackgraph:config:update": { input: GlobalConfigUpdate; output: GlobalConfigView };

  "attackgraph:tasks:list": { input: undefined; output: TaskRecord[] };
  "attackgraph:tasks:get": { input: { taskId: string }; output: TaskRecord };
  /** Create a task; `start:false` defers the loop until `tasks:start`. */
  "attackgraph:tasks:create": { input: TaskCreateRequest; output: TaskRecord };
  /** Start a task created with `start:false`. */
  "attackgraph:tasks:start": { input: { taskId: string }; output: TaskRecord };
  /** Copy host files into `workspace/attachments/` after the run dir exists. */
  "attackgraph:tasks:attach": { input: TaskAttachmentUpload; output: AttachResult };
  /** Open the OS file picker; returns absolute host paths for later staging. */
  "attackgraph:attachments:pick": { input: undefined; output: PickedFile[] };
  "attackgraph:tasks:delete": { input: { taskId: string }; output: undefined };
  "attackgraph:tasks:pause": { input: { taskId: string }; output: TaskRecord };
  "attackgraph:tasks:resume": { input: { taskId: string }; output: TaskRecord };
  /** Cancel is terminal and discards the task (run directory removed). */
  "attackgraph:tasks:cancel": { input: { taskId: string }; output: undefined };
  /** Archive: stop the loop and release the sandbox; the run becomes read-only. */
  "attackgraph:tasks:archive": { input: { taskId: string }; output: TaskRecord };

  "attackgraph:chains:list": { input: { taskId: string }; output: ChainSummary[] };
  "attackgraph:chains:graph": {
    input: { taskId: string; chain: string };
    output: GraphProjection;
  };
  "attackgraph:chains:layout": { input: { taskId: string; chain: string }; output: LayoutResult };
  "attackgraph:chains:svg": {
    input: { taskId: string; chain: string; revision?: number };
    output: string;
  };
  "attackgraph:chains:set-position": {
    input: {
      taskId: string;
      chain: string;
      nodeId: string;
      position: { x: number; y: number };
    };
    output: UserNodePositionResult;
  };

  "attackgraph:task:messages": {
    input: { taskId: string; agent?: string };
    output: { taskId: string; messages: MailboxMessage[] };
  };
  "attackgraph:task:post-message": {
    input: { taskId: string; message: PostMessageInput };
    output: unknown;
  };
  "attackgraph:task:artifacts": {
    input: { taskId: string };
    output: { taskId: string; artifacts: ArtifactEntry[] };
  };
  "attackgraph:task:reports": { input: { taskId: string }; output: TaskReports };

  "attackgraph:sandbox-shell:target": {
    input: { taskId: string };
    output: SandboxShellTarget;
  };
  /** Host-side ttyd bridge: opens a loopback web terminal for the container. */
  "attackgraph:sandbox-terminal:open": {
    input: { taskId: string };
    output: { url: string };
  };
  "attackgraph:sandbox-terminal:close": {
    input: { taskId: string };
    output: { closed: boolean };
  };

  "attackgraph:vulns:list": { input: VulnQuery; output: VulnListResult };
  "attackgraph:vulns:get": { input: { uid: string }; output: IndexedVulnerability };
  "attackgraph:vulns:stats": { input: undefined; output: VulnStats };

  "attackgraph:logs:list": { input: LogQuery; output: LogRecord[] };
  "attackgraph:logs:append": { input: LogRecord; output: { accepted: boolean } };
  "attackgraph:logs:clear": { input: undefined; output: { cleared: boolean } };
  "attackgraph:logs:file": { input: undefined; output: { path: string } };

  "attackgraph:shell:open-config-file": { input: undefined; output: { path: string } };
  "attackgraph:data:root": { input: undefined; output: { root: string } };
}

export type InvokeChannel = keyof AttackgraphInvokeMap;
export type InvokeInput<C extends InvokeChannel> = AttackgraphInvokeMap[C]["input"];
export type InvokeOutput<C extends InvokeChannel> = AttackgraphInvokeMap[C]["output"];

/** 主进程在返回前把错误包成这个形状，避免 Electron 丢失自定义字段。 */
export interface InvokeFailure {
  __attackgraphError: true;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type InvokeResult<T> = { ok: true; value: T } | { ok: false; error: InvokeFailure };

/**
 * 主进程推送的事件。所有订阅共用一个频道名，靠 `event` 字段区分，
 * 订阅时只解绑自己的监听器。
 */
export type TaskStatusPayload = {
  id: string;
  status: string;
  pauseReason?: string;
  outcome?: string;
  errorSummary?: string;
  endedAt?: string;
};

export type GraphRevisionPayload = { chain: string; revision: number };
/** 单个节点状态/标题变化，供对话区显示"正在做什么"。 */
export type GraphProgressPayload = {
  chain: string;
  revision: number;
  nodeId: string;
  status: string;
  title: string;
};
/** 运行期实时活动：工具开始/结束与尚未提交的文本草稿。 */
export type AgentActivityPayload =
  | { kind: "tool_start" | "tool_end"; tool: string }
  | { kind: "text_delta"; text: string };
export type ArtifactReadyPayload = { kind: string; path: string };
export type VulnerabilityCreatedPayload = { id: string; title: string; severity: string };
/** 对话区新消息（SSE 式推送，替代轮询）。 */
export type MessagePostedPayload = {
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
  broadcast?: boolean;
};

export interface AttackgraphEventMap {
  "task.status": TaskStatusPayload;
  "graph.revision": GraphRevisionPayload;
  "graph.progress": GraphProgressPayload;
  "agent.activity": AgentActivityPayload;
  "artifact.ready": ArtifactReadyPayload;
  /** 任务内新增/更新一条漏洞报告（供漏洞栏实时刷新）。 */
  "vulnerability.created": VulnerabilityCreatedPayload;
  /** 对话区新消息（供聊天面板实时追加）。 */
  "message.posted": MessagePostedPayload;
}

export type AttackgraphEventName = keyof AttackgraphEventMap;

export interface AttackgraphEventEnvelope {
  taskId: string;
  event: AttackgraphEventName;
  payload: AttackgraphEventMap[AttackgraphEventName];
}

export const ATTACKGRAPH_EVENT_CHANNEL = "attackgraph:event";
