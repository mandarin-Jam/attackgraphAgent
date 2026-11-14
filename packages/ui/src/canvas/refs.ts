import type { GraphNode, GraphProjection } from "@attackgraph/shared";
import { parseRef, RefSchema } from "@attackgraph/shared";

/** UI-5: cross-chain refs and plain-text node copy helpers. */

export interface ParsedCanvasRef {
  chain: string;
  node?: string;
}

export function parseCanvasRef(ref: string): ParsedCanvasRef | null {
  if (!RefSchema.safeParse(ref).success) return null;
  return parseRef(ref);
}

export interface CrossChainRef {
  from: string;
  ref: string;
  target: string;
  node?: string;
  sourceNode: string;
  sourceTitle: string;
}

/** Collect unique outgoing refs from communication nodes across projections. */
export function collectChainRefs(projections: readonly GraphProjection[]): CrossChainRef[] {
  const seen = new Set<string>();
  const refs: CrossChainRef[] = [];

  for (const projection of projections) {
    for (const node of projection.nodes) {
      if (node.archived) continue;
      for (const ref of node.refs) {
        const parsed = parseCanvasRef(ref);
        if (parsed === null) continue;
        const key = `${projection.chain}\u0000${ref}`;
        if (seen.has(key)) continue;
        seen.add(key);
        refs.push({
          from: projection.chain,
          ref,
          target: parsed.chain,
          ...(parsed.node === undefined ? {} : { node: parsed.node }),
          sourceNode: node.id,
          sourceTitle: node.title,
        });
      }
    }
  }
  return refs;
}

/** Plain-text representation copied from a node (title + detail lines). */
export function nodePlainText(node: GraphNode): string {
  return [node.title, ...node.lines].join("\n");
}
