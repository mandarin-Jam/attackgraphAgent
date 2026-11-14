import {
  AttackgraphError,
  type AttackgraphEvent,
  type GraphEdge,
  type GraphNode,
  type GraphProjection,
} from "@attackgraph/shared";
import { nextMilestoneNodeId, nextNodeId } from "./ids.js";

export interface ProjectOptions {
  /** Required only when the event list is empty. */
  chain?: string;
  /** Fallback agent when no `chain.create` or event provides one. */
  agent?: string;
}

export type ProjectionWarningCode =
  | "unknown_node"
  | "duplicate_node"
  | "chain_mismatch"
  | "apply_failed";

export interface ProjectionWarning {
  seq: number;
  op: string;
  code: ProjectionWarningCode;
  message: string;
}

export interface TolerantProjectionResult {
  projection: GraphProjection;
  /** Events skipped during replay, in log order. */
  warnings: ProjectionWarning[];
}

interface MutableProjection {
  chain: string;
  title: string;
  agent: string;
  revision: number;
  nodes: Map<string, GraphNode>;
  /** Insertion order, updated by `after` (DESIGN §6.2). */
  order: string[];
  edges: GraphEdge[];
}

function invariant(
  condition: boolean,
  message: string,
  details?: Record<string, unknown>,
): asserts condition {
  if (!condition) {
    throw new AttackgraphError("VALIDATION_ERROR", message, details);
  }
}

function parseIdAfter(projection: MutableProjection, after: string | undefined): number {
  if (after === undefined) return -1;
  return projection.order.indexOf(after);
}

function applyEvent(projection: MutableProjection, event: AttackgraphEvent): void {
  projection.revision = event.seq;

  switch (event.op) {
    case "chain.create": {
      if (event.data.title !== undefined) projection.title = event.data.title;
      projection.agent = event.data.agent ?? event.agent;
      return;
    }

    case "node.add": {
      const id = event.data.id ?? nextNodeId(new Set(projection.nodes.keys()));
      invariant(!projection.nodes.has(id), `duplicate node id: ${id}`, { id });

      const node: GraphNode = {
        id,
        type: event.data.type,
        status: event.data.status,
        title: event.data.title,
        lines: [...event.data.lines],
        refs: [...event.data.refs],
        ...(event.data.anchor === undefined ? {} : { anchor: event.data.anchor }),
        significance: null,
        archived: false,
      };

      projection.nodes.set(id, node);
      const afterIndex = parseIdAfter(projection, event.data.after);
      if (afterIndex === -1) {
        projection.order.push(id);
      } else {
        projection.order.splice(afterIndex + 1, 0, id);
      }
      return;
    }

    case "node.update": {
      const current = projection.nodes.get(event.data.id);
      invariant(current !== undefined, `node.update references unknown node: ${event.data.id}`, {
        id: event.data.id,
      });

      const next: GraphNode = {
        ...current,
        ...(event.data.status === undefined ? {} : { status: event.data.status }),
        ...(event.data.type === undefined ? {} : { type: event.data.type }),
        ...(event.data.title === undefined ? {} : { title: event.data.title }),
        ...(event.data.lines === undefined ? {} : { lines: [...event.data.lines] }),
        ...(event.data.refs === undefined ? {} : { refs: [...event.data.refs] }),
      };

      if (next.type !== "communication" && next.type !== "note") {
        invariant(next.refs.length === 0, "refs are only allowed on communication nodes", {
          id: next.id,
        });
      }
      if (next.type !== "milestone") {
        next.significance = null;
      }

      projection.nodes.set(next.id, next);
      return;
    }

    case "node.archive": {
      const current = projection.nodes.get(event.data.id);
      invariant(current !== undefined, `node.archive references unknown node: ${event.data.id}`, {
        id: event.data.id,
      });
      projection.nodes.set(current.id, { ...current, archived: true });
      return;
    }

    case "edge.add": {
      const { from, to, kind, label, style } = event.data;
      invariant(projection.nodes.has(from), `edge.add references unknown from node: ${from}`, {
        from,
      });
      invariant(projection.nodes.has(to), `edge.add references unknown to node: ${to}`, { to });

      const exists = projection.edges.some((edge) => edge.from === from && edge.to === to);
      if (!exists) {
        projection.edges.push({ from, to, kind, label, style });
      }
      return;
    }

    case "milestone.add": {
      const id = nextMilestoneNodeId(
        new Set(projection.nodes.keys()),
        event.data.significance.kind,
      );
      const node: GraphNode = {
        id,
        type: "milestone",
        status: event.data.status,
        title: event.data.title,
        lines: event.data.evidence === undefined ? [] : [event.data.evidence],
        refs: [],
        significance: {
          kind: event.data.significance.kind,
          value: event.data.significance.value,
          ...(event.data.significance.rule_id === undefined
            ? {}
            : { rule_id: event.data.significance.rule_id }),
        },
        archived: false,
      };

      projection.nodes.set(id, node);
      projection.order.push(id);
      return;
    }

    case "observe": {
      return;
    }
  }
}

function classifyWarning(message: string): ProjectionWarningCode {
  if (message.startsWith("duplicate node id")) return "duplicate_node";
  if (message.includes("references unknown")) return "unknown_node";
  return "apply_failed";
}

function buildProjection(
  events: readonly AttackgraphEvent[],
  options: ProjectOptions,
  onWarning?: (warning: ProjectionWarning) => void,
): GraphProjection {
  const first = events[0];
  const chain = options.chain ?? first?.chain;

  invariant(chain !== undefined, "cannot project an empty log without an explicit chain");

  const projection: MutableProjection = {
    chain,
    title: chain,
    agent: options.agent ?? first?.agent ?? "",
    revision: 0,
    nodes: new Map(),
    order: [],
    edges: [],
  };

  for (const event of events) {
    if (event.chain !== chain) {
      const message = `event chain mismatch: expected ${chain}, got ${event.chain}`;
      if (onWarning === undefined) {
        invariant(false, message, { seq: event.seq, chain: event.chain });
      }
      onWarning({ seq: event.seq, op: event.op, code: "chain_mismatch", message });
      continue;
    }

    try {
      applyEvent(projection, event);
    } catch (error) {
      if (onWarning === undefined) throw error;

      const message = error instanceof Error ? error.message : String(error);
      onWarning({
        seq: event.seq,
        op: event.op,
        code: classifyWarning(message),
        message,
      });
      projection.revision = Math.max(projection.revision, event.seq);
    }
  }

  return {
    chain: projection.chain,
    title: projection.title,
    agent: projection.agent,
    nodes: projection.order.map((id) => {
      const node = projection.nodes.get(id);
      invariant(node !== undefined, `internal projection error: missing node ${id}`, { id });
      return node;
    }),
    edges: projection.edges,
    revision: projection.revision,
  };
}

/**
 * Replay events into a single-chain projection (DESIGN §7.1).
 *
 * Strict by design: structural violations (unknown node references, duplicate
 * ids, edges with missing endpoints) throw. Use `projectEventsTolerant` when
 * rehydrating a log from disk.
 */
export function projectEvents(
  events: readonly AttackgraphEvent[],
  options: ProjectOptions = {},
): GraphProjection {
  return buildProjection(events, options);
}

/**
 * Tolerant replay for damaged or partially migrated logs (DESIGN §7.4):
 * structurally invalid events are skipped and reported instead of aborting
 * startup. Revision still advances past skipped events.
 */
export function projectEventsTolerant(
  events: readonly AttackgraphEvent[],
  options: ProjectOptions = {},
): TolerantProjectionResult {
  const warnings: ProjectionWarning[] = [];
  const projection = buildProjection(events, options, (warning) => warnings.push(warning));
  return { projection, warnings };
}

/** Convenience helper for a single chain with no events yet. */
export function emptyProjection(chain: string, agent = ""): GraphProjection {
  return { chain, title: chain, agent, nodes: [], edges: [], revision: 0 };
}
