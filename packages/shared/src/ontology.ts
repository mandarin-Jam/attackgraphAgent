import { z } from "zod";

/** Node types the Agent may author, anchored to STIX 2.1 / ATT&CK (DESIGN §5.2). */
export const AGENT_NODE_TYPES = [
  "observation",
  "indicator",
  "asset",
  "action",
  "exploit",
  "vulnerability",
  "goal",
  "milestone",
  "report",
  "communication",
] as const;

export type AgentNodeType = (typeof AGENT_NODE_TYPES)[number];

/** All node types; `note` is reserved for operator annotations. */
export const NODE_TYPES = [...AGENT_NODE_TYPES, "note"] as const;

export type NodeType = (typeof NODE_TYPES)[number];

/** Process status encoded by color (DESIGN §5.1). */
export const NODE_STATUSES = [
  "success",
  "fail",
  "partial",
  "running",
  "ready",
  "abandoned",
] as const;

export type NodeStatus = (typeof NODE_STATUSES)[number];

/** Edge line styles (DESIGN §4.4). */
export const EDGE_STYLES = ["", "dashed"] as const;

export type EdgeStyle = (typeof EDGE_STYLES)[number];

export const AgentNodeTypeSchema = z.enum(AGENT_NODE_TYPES);
export const NodeTypeSchema = z.enum(NODE_TYPES);
export const NodeStatusSchema = z.enum(NODE_STATUSES);
export const EdgeStyleSchema = z.enum(EDGE_STYLES);

/** Task run mode (IMPLEMENTATION §2.1). */
export const TASK_MODES = ["single", "multi"] as const;

export type TaskMode = (typeof TASK_MODES)[number];

/** Task lifecycle states (DESIGN F.8). */
export const TASK_STATES = ["pending", "running", "paused", "completed", "cancelled"] as const;

export type TaskState = (typeof TASK_STATES)[number];

export const PAUSE_REASONS = ["user", "restart"] as const;

export type PauseReason = (typeof PAUSE_REASONS)[number];

/** Terminal outcomes; `error` carries failure details (DESIGN F.8). */
export const TASK_OUTCOMES = ["success", "partial", "error"] as const;

export type TaskOutcome = (typeof TASK_OUTCOMES)[number];

export const TaskModeSchema = z.enum(TASK_MODES);
export const TaskStateSchema = z.enum(TASK_STATES);
export const PauseReasonSchema = z.enum(PAUSE_REASONS);
export const TaskOutcomeSchema = z.enum(TASK_OUTCOMES);
