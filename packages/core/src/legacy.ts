/**
 * Historical log compatibility (DESIGN §7.1, §7.4). Normalization happens at
 * read time only; persisted history is never rewritten.
 */

/**
 * v0.4/v0.5 node type aliases (DESIGN §4.2), plus the v1 types removed from
 * the ontology so existing run logs still replay.
 */
export const LEGACY_NODE_TYPES = {
  info: "observation",
  lead: "observation",
  rootcause: "vulnerability",
  comm: "communication",
  decision: "observation",
  indicator: "observation",
  exploit: "action",
  goal: "milestone",
} as const satisfies Record<string, string>;

/** Removed operations are skipped during replay with a warning. */
export function isLegacyOp(op: string): boolean {
  return op.startsWith("lane.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNodeType(value: unknown): unknown {
  if (typeof value !== "string") return value;
  return LEGACY_NODE_TYPES[value as keyof typeof LEGACY_NODE_TYPES] ?? value;
}

/**
 * Map legacy node types and drop removed `lane` fields before schema
 * validation. Unknown fields are otherwise left untouched so genuine schema
 * errors still surface.
 */
export function normalizeLegacyEvent(value: Record<string, unknown>): Record<string, unknown> {
  if (value.op !== "node.add" && value.op !== "node.update") {
    return value;
  }
  if (!isRecord(value.data)) {
    return value;
  }

  const data: Record<string, unknown> = { ...value.data };
  if (value.op === "node.add") {
    delete data.lane;
  }
  if (data.type !== undefined) {
    data.type = normalizeNodeType(data.type);
  }

  return { ...value, data };
}
