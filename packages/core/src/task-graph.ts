import {
  AttackgraphError,
  type GraphNode,
  type GraphProjection,
  MAX_REFS,
  nodeAllowsRefs,
  parseRef,
  RefSchema,
} from "@attackgraph/shared";

export interface RefSource {
  chain: string;
  node: string;
}

export interface RefTarget {
  chain: string;
  node?: string;
}

export type RefResolutionStatus = "resolved" | "dangling_chain" | "dangling_node";

/** One `communication.refs` entry resolved against the Task's other canvases. */
export interface RefResolution {
  ref: string;
  source: RefSource;
  target: RefTarget;
  status: RefResolutionStatus;
  /** The target node exists but is archived (still not navigable in the viewer). */
  targetArchived: boolean;
}

export interface RefBacklink extends RefSource {
  ref: string;
}

/** Cross-canvas reference index for one Task (DESIGN §4.3 / CORE-3). */
export interface TaskRefIndex {
  chains: readonly string[];
  refs: readonly RefResolution[];
  danglingRefs: readonly RefResolution[];
  /** Target chain -> communication nodes that reference it. */
  referencedBy: Readonly<Record<string, readonly RefBacklink[]>>;
}

export interface ChainSummary {
  chain: string;
  title: string;
  agent: string;
  revision: number;
  nodeCount: number;
  archivedCount: number;
  edgeCount: number;
  summaryCount: number;
  refCount: number;
}

function fail(message: string, details?: Record<string, unknown>): never {
  throw new AttackgraphError("VALIDATION_ERROR", message, details);
}

function indexChains(projections: readonly GraphProjection[]): Map<string, GraphProjection> {
  const byChain = new Map<string, GraphProjection>();

  for (const projection of projections) {
    if (byChain.has(projection.chain)) {
      fail(`duplicate chain in task: ${projection.chain}`, { chain: projection.chain });
    }
    byChain.set(projection.chain, projection);
  }

  return byChain;
}

function nodeIndex(projection: GraphProjection): Map<string, GraphNode> {
  return new Map(projection.nodes.map((node) => [node.id, node]));
}

/**
 * Resolve every `communication.refs` entry within one Task. References to a
 * missing chain or node are reported as dangling rather than rejected, because
 * sibling agents may create their canvas later (DESIGN C10).
 */
export function resolveTaskRefs(projections: readonly GraphProjection[]): TaskRefIndex {
  const byChain = indexChains(projections);
  const nodesByChain = new Map<string, Map<string, GraphNode>>();
  for (const [chain, projection] of byChain) {
    nodesByChain.set(chain, nodeIndex(projection));
  }

  const refs: RefResolution[] = [];
  const referencedBy: Record<string, RefBacklink[]> = {};

  for (const projection of projections) {
    for (const node of projection.nodes) {
      if (node.refs.length === 0) continue;

      if (!nodeAllowsRefs(node.type)) {
        fail("refs are only allowed on communication nodes", {
          chain: projection.chain,
          node: node.id,
        });
      }

      if (node.refs.length > MAX_REFS) {
        fail(`communication node exceeds ${MAX_REFS} refs`, {
          chain: projection.chain,
          node: node.id,
          count: node.refs.length,
        });
      }

      for (const ref of node.refs) {
        const parsed = RefSchema.safeParse(ref);
        if (!parsed.success) {
          fail("invalid ref", { chain: projection.chain, node: node.id, ref });
        }

        const target = parseRef(ref);
        const targetProjection = byChain.get(target.chain);
        // 链级引用指向对端最新的 communication 节点；链内没有通信节点时视为无目标。
        const chainNodes = nodesByChain.get(target.chain);
        const targetNode =
          target.node === undefined
            ? [...(chainNodes?.values() ?? [])].reverse().find((item) => nodeAllowsRefs(item.type))
            : chainNodes?.get(target.node);

        let status: RefResolutionStatus = "resolved";
        if (targetProjection === undefined) {
          status = "dangling_chain";
        } else if (target.chain === projection.chain) {
          fail("communication refs must point at another chain", {
            chain: projection.chain,
            node: node.id,
            ref,
          });
        } else if (targetNode === undefined) {
          status = "dangling_node";
        } else if (!nodeAllowsRefs(targetNode.type)) {
          fail("communication refs must point at a communication node", {
            chain: projection.chain,
            node: node.id,
            ref,
          });
        } else if (targetNode.archived) {
          fail("communication refs must point at a visible communication node", {
            chain: projection.chain,
            node: node.id,
            ref,
          });
        }

        const resolution: RefResolution = {
          ref,
          source: { chain: projection.chain, node: node.id },
          target,
          status,
          targetArchived: targetNode?.archived ?? false,
        };

        refs.push(resolution);

        const backlinks = referencedBy[target.chain] ?? [];
        backlinks.push({ chain: projection.chain, node: node.id, ref });
        referencedBy[target.chain] = backlinks;
      }
    }
  }

  return {
    chains: [...byChain.keys()],
    refs,
    danglingRefs: refs.filter((ref) => ref.status !== "resolved"),
    referencedBy,
  };
}

/**
 * Canvas list for `graph_chains`: counts include archived nodes, with
 * `archivedCount` reported separately. `summaryCount` counts visible milestone
 * nodes (graph summaries); `refCount` counts visible communication refs.
 */
export function summarizeChains(projections: readonly GraphProjection[]): ChainSummary[] {
  return projections.map((projection) => {
    const visible = projection.nodes.filter((node) => !node.archived);

    return {
      chain: projection.chain,
      title: projection.title,
      agent: projection.agent,
      revision: projection.revision,
      nodeCount: projection.nodes.length,
      archivedCount: projection.nodes.length - visible.length,
      edgeCount: projection.edges.length,
      summaryCount: visible.filter((node) => node.type === "milestone").length,
      refCount: visible
        .filter((node) => node.type === "communication")
        .reduce((total, node) => total + node.refs.length, 0),
    };
  });
}
