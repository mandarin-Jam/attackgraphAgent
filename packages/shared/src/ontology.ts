import { z } from "zod";

/**
 * Node types the Agent may author, following the reasoning-loop model.
 * Operator annotations are no longer node types: they become node references
 * carried by the user agent conversation.
 */
export const NODE_TYPES = [
  "intent",
  "suspicion",
  "action",
  "verification",
  "fact",
  "milestone",
  "communication",
] as const;

export type NodeType = (typeof NODE_TYPES)[number];

export interface NodeTypeDefinition {
  type: NodeType;
  label: string;
  description: string;
}

/** Canonical, human- and model-readable list of node types. */
export const NODE_TYPE_DEFINITIONS = [
  {
    type: "intent",
    label: "意图",
    description: "根据已有事实和其他 agent 信息，下一步想尝试什么。",
  },
  {
    type: "suspicion",
    label: "疑点",
    description: "推理中怀疑可能存在漏洞的接口、功能或配置。",
  },
  {
    type: "action",
    label: "行动",
    description: "由 intent 或 suspicion 驱动的执行指令或尝试。",
  },
  {
    type: "verification",
    label: "验证",
    description: "对疑点或意图执行动作后的验证结果；成立、不成立或不确定。",
  },
  {
    type: "fact",
    label: "事实",
    description: "当前推理链已经获得或已经证实的信息。",
  },
  {
    type: "milestone",
    label: "里程碑",
    description: "阶段性成果或任务总结；可由 graph_summary 创建。",
  },
  {
    type: "communication",
    label: "通信",
    description: "跨 chain 或跨 agent 的信息引用与回执；必须带 refs。",
  },
] as const satisfies readonly NodeTypeDefinition[];

/** Process status encoded by color. */
export const NODE_STATUSES = [
  "success",
  "fail",
  "partial",
  "running",
  "suspended",
  "ready",
  "abandoned",
] as const;

export type NodeStatus = (typeof NODE_STATUSES)[number];

export interface NodeStatusDefinition {
  status: NodeStatus;
  label: string;
  description: string;
}

/** Canonical status semantics; `running` is a semantic focus, not process state. */
export const NODE_STATUS_DEFINITIONS = [
  { status: "ready", label: "READY", description: "已创建但尚未开始推理。" },
  { status: "running", label: "RUNNING", description: "LLM 当前正在推理这个节点的语义。" },
  {
    status: "suspended",
    label: "SUSPENDED",
    description: "正在推理时被通信或暂停打断，保留上下文，可恢复。",
  },
  { status: "success", label: "SUCCESS", description: "语义已得到成功结论。" },
  { status: "fail", label: "FAIL", description: "语义已得到失败结论。" },
  { status: "partial", label: "PARTIAL", description: "语义只有部分结论，或存在附带信息。" },
  { status: "abandoned", label: "ABANDONED", description: "主动放弃，不再恢复。" },
] as const satisfies readonly NodeStatusDefinition[];

/** Edge line styles. */
export const EDGE_STYLES = ["", "dashed"] as const;

export const NodeTypeSchema = z.enum(NODE_TYPES);
export const NodeStatusSchema = z.enum(NODE_STATUSES);
export const EdgeStyleSchema = z.enum(EDGE_STYLES);

/** Task lifecycle states. */
export const TASK_STATES = ["pending", "running", "paused", "completed", "cancelled"] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const TaskStateSchema = z.enum(TASK_STATES);

/** Why a running task stopped. */
export const PAUSE_REASONS = ["user", "restart"] as const;

export type PauseReason = (typeof PAUSE_REASONS)[number];

export const PauseReasonSchema = z.enum(PAUSE_REASONS);

/** Terminal outcome of a finished task. */
export const TASK_OUTCOMES = ["success", "partial", "error"] as const;

export type TaskOutcome = (typeof TASK_OUTCOMES)[number];

export const TaskOutcomeSchema = z.enum(TASK_OUTCOMES);

/** Agent roles. root orchestrates, task executes, user relays intent. */
export const AGENT_ROLES = ["root", "task", "user"] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];

export const AgentRoleSchema = z.enum(AGENT_ROLES);
