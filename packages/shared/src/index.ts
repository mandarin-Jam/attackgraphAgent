/** Event envelope version written to `events.jsonl` (DESIGN §6.1). */
export const EVENT_SCHEMA_VERSION = 1 as const;

/** Node types anchored to STIX 2.1 / ATT&CK (DESIGN §5.2). */
export const NODE_TYPES = [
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
