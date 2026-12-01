import type { ChainSummary } from "@attackgraph/core";
import type { LayoutResult } from "@attackgraph/layout";
import type { Vulnerability } from "@attackgraph/reports";
import type {
  GlobalConfigUpdate,
  GlobalConfigView,
  GraphProjection,
  ModelCatalog,
  TaskConfigFile,
  TaskRecord,
} from "@attackgraph/shared";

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
  runsRoot: string;
  runDir: string;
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
  runsRoot: string;
  runDir: string;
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
  runDir?: string;
  /** `current` limits results to tasks in the backend's working directory. */
  scope?: "current" | "all";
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
  to: string;
  kind: string;
  body: string;
  refs?: string[];
}

/** 任务资产视图：按类型分组，服务端从攻击图推导后返回。 */
export interface TaskAssetView {
  taskId: string;
  revision: number;
  groups: Record<string, AssetView[]>;
}

export interface AssetView {
  id: string;
  kind: string;
  name: string;
  canonical: string;
  attributes: Record<string, string>;
  firstSeenAt: string;
  lastSeenAt: string;
  sourceNodes: string[];
  confidence: "confirmed" | "inferred";
}

/**
 * 请求/响应通道。键名就是 IPC 频道名，值与 `AttackgraphApiClient` 的方法签名一致。
 */
export interface AttackgraphInvokeMap {
  "attackgraph:health": { input: undefined; output: { status: string } };
  "attackgraph:models": { input: undefined; output: ModelCatalog };

  "attackgraph:config:read": { input: undefined; output: GlobalConfigView };
  "attackgraph:config:update": { input: GlobalConfigUpdate; output: GlobalConfigView };

  "attackgraph:tasks:list": { input: undefined; output: TaskRecord[] };
  "attackgraph:tasks:get": { input: { taskId: string }; output: TaskRecord };
  "attackgraph:tasks:create": { input: TaskConfigFile; output: TaskRecord };
  "attackgraph:tasks:delete": { input: { taskId: string }; output: undefined };
  "attackgraph:tasks:pause": { input: { taskId: string }; output: TaskRecord };
  "attackgraph:tasks:resume": { input: { taskId: string }; output: TaskRecord };
  "attackgraph:tasks:cancel": { input: { taskId: string }; output: TaskRecord };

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

  "attackgraph:task:assets": { input: { taskId: string }; output: TaskAssetView };
  "attackgraph:task:refresh-assets": { input: { taskId: string }; output: TaskAssetView };
  "attackgraph:task:messages": {
    input: { taskId: string; agent?: string };
    output: { taskId: string; messages: unknown[] };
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

  "attackgraph:vulns:list": { input: VulnQuery; output: VulnListResult };
  "attackgraph:vulns:stats": { input: { scope: "current" | "all" }; output: VulnStats };

  "attackgraph:shell:open-config-file": { input: undefined; output: { path: string } };
  "attackgraph:workspace:root": { input: undefined; output: { root: string } };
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
};

export type GraphRevisionPayload = { chain: string; revision: number };
export type ArtifactReadyPayload = { kind: string; path: string };

export interface AttackgraphEventMap {
  "task.status": TaskStatusPayload;
  "graph.revision": GraphRevisionPayload;
  "artifact.ready": ArtifactReadyPayload;
}

export type AttackgraphEventName = keyof AttackgraphEventMap;

export interface AttackgraphEventEnvelope {
  taskId: string;
  event: AttackgraphEventName;
  payload: AttackgraphEventMap[AttackgraphEventName];
}

export const ATTACKGRAPH_EVENT_CHANNEL = "attackgraph:event";
