import {
  AttackgraphError,
  type AttackgraphEvent,
  type GraphEdge,
  type GraphNode,
  type GraphProjection,
} from "@attackgraph/shared";

export interface ProjectOptions {
  /** Required only when the event list is empty. */
  chain?: string;
  /** Fallback agent when no `chain.create` or event provides one. */
  agent?: string;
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

/** `N1`, `N2`, ... skipping ids that already exist. */
function nextNodeId(used: ReadonlySet<string>): string {
  for (let index = 1; ; index += 1) {
    const candidate = `N${index}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** `FLAG`, `FLAG2`, ... for flags; `MS1`, `MS2`, ... otherwise (DESIGN §9.5). */
function nextMilestoneId(used: ReadonlySet<string>, kind: string): string {
  if (kind === "flag") {
    if (!used.has("FLAG")) return "FLAG";
    for (let index = 2; ; index += 1) {
      const candidate = `FLAG${index}`;
      if (!used.has(candidate)) return candidate;
    }
  }

  for (let index = 1; ; index += 1) {
    const candidate = `MS${index}`;
    if (!used.has(candidate)) return candidate;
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

      if (next.type !== "communication") {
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
      const id = nextMilestoneId(new Set(projection.nodes.keys()), event.data.significance.kind);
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

/**
 * Replay events into a single-chain projection (DESIGN §7.1).
 *
 * Strict by design: structural violations (unknown node references, duplicate
 * ids, edges with missing endpoints) throw. Tolerant replay belongs to CORE-6.
 */
export function projectEvents(
  events: readonly AttackgraphEvent[],
  options: ProjectOptions = {},
): GraphProjection {
  const first = events[0];
  const chain = options.chain ?? first?.chain;

  invariant(chain !== undefined, "cannot project an empty log without an explicit chain");

  for (const event of events) {
    invariant(
      event.chain === chain,
      `event chain mismatch: expected ${chain}, got ${event.chain}`,
      { seq: event.seq, chain: event.chain },
    );
  }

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
    applyEvent(projection, event);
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

/** Convenience helper for a single chain with no events yet. */
export function emptyProjection(chain: string, agent = ""): GraphProjection {
  return { chain, title: chain, agent, nodes: [], edges: [], revision: 0 };
}
