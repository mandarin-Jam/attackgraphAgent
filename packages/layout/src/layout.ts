import type { GraphNode, GraphProjection } from "@attackgraph/shared";
import ElkConstructor, { type ELK, type ElkExtendedEdge, type ElkNode } from "elkjs";
import { measureNode } from "./measure.js";
import type {
  LayoutEdgeRoute,
  LayoutNodeBox,
  LayoutOptions,
  LayoutPoint,
  LayoutResult,
  NodeMeasurement,
} from "./types.js";

/** Pinned elkjs version; layout determinism depends on it (DESIGN F.5). */
export const ELK_VERSION = "0.12.1" as const;

/** Reference spacing from DESIGN §10.1. */
export const COLUMN_GAP = 120;
export const ROW_GAP = 40;

/**
 * Frozen layered-layout options. `MODEL_ORDER` cycle breaking and model-order
 * consideration keep results deterministic for identical input.
 */
export const DEFAULT_LAYOUT_OPTIONS: Readonly<Record<string, string>> = Object.freeze({
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
  "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
  "elk.layered.cycleBreaking.strategy": "MODEL_ORDER",
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.spacing.nodeNodeBetweenLayers": String(COLUMN_GAP),
  "elk.spacing.nodeNode": String(ROW_GAP),
  "elk.spacing.edgeNode": "20",
  "elk.spacing.edgeEdge": "10",
  "elk.randomSeed": "1",
});

/** LAY-1 baseline size, kept for callers that want a uniform grid. */
export function fixedNodeMeasurement(_node: GraphNode): NodeMeasurement {
  return { width: 240, height: 96 };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function point(value: { x: number; y: number }): LayoutPoint {
  return { x: round(value.x), y: round(value.y) };
}

function visibleGraph(projection: GraphProjection): {
  nodes: GraphNode[];
  edges: GraphProjection["edges"];
} {
  const nodes = projection.nodes.filter((node) => !node.archived);
  const visible = new Set(nodes.map((node) => node.id));
  const edges = projection.edges.filter((edge) => visible.has(edge.from) && visible.has(edge.to));
  return { nodes, edges };
}

/** Build the ELK input graph (LAY-2 keeps this pure and testable). */
export function buildElkGraph(
  projection: GraphProjection,
  measure: (node: GraphNode) => NodeMeasurement,
): ElkNode {
  const { nodes, edges } = visibleGraph(projection);

  return {
    id: "root",
    layoutOptions: { ...DEFAULT_LAYOUT_OPTIONS },
    children: nodes.map((node) => {
      const size = measure(node);
      return {
        id: node.id,
        width: size.width,
        height: size.height,
      };
    }),
    edges: edges.map(
      (edge, index): ElkExtendedEdge => ({
        id: `e${index + 1}`,
        sources: [edge.from],
        targets: [edge.to],
      }),
    ),
  };
}

function toResult(
  projection: GraphProjection,
  laidOut: ElkNode,
  edges: readonly ElkExtendedEdge[],
): LayoutResult {
  const nodes: LayoutNodeBox[] = (laidOut.children ?? []).map((child) => ({
    id: child.id,
    x: round(child.x ?? 0),
    y: round(child.y ?? 0),
    width: round(child.width ?? 0),
    height: round(child.height ?? 0),
  }));

  const routes: LayoutEdgeRoute[] = edges.map((edge) => {
    const sections = edge.sections ?? [];
    return {
      id: edge.id ?? "",
      from: edge.sources[0] ?? "",
      to: edge.targets[0] ?? "",
      sections: sections.map((section) => ({
        start: point(section.startPoint),
        end: point(section.endPoint),
        bends: (section.bendPoints ?? []).map(point),
      })),
    };
  });

  return {
    chain: projection.chain,
    revision: projection.revision,
    width: round(laidOut.width ?? 0),
    height: round(laidOut.height ?? 0),
    nodes,
    edges: routes,
  };
}

/**
 * Lay out one chain with the pinned ELK version. Pure with respect to the
 * projection: the same input revision yields byte-identical JSON.
 */
export async function layoutGraph(
  projection: GraphProjection,
  options: LayoutOptions = {},
): Promise<LayoutResult> {
  const measure = options.measure ?? measureNode;
  const graph = buildElkGraph(projection, measure);

  if ((graph.children ?? []).length === 0) {
    return {
      chain: projection.chain,
      revision: projection.revision,
      width: 0,
      height: 0,
      nodes: [],
      edges: [],
    };
  }

  // elkjs is CommonJS: Node's default import is `module.exports` (the
  // constructor), while its typings declare a default export.
  const ELKNode = ElkConstructor as unknown as new () => ELK;
  const elk = new ELKNode();
  const elkGraph = options.layoutOptions
    ? {
        ...graph,
        layoutOptions: { ...DEFAULT_LAYOUT_OPTIONS, ...options.layoutOptions },
      }
    : graph;

  const laidOut = await elk.layout(elkGraph);
  return toResult(projection, laidOut, (elkGraph.edges ?? []) as ElkExtendedEdge[]);
}
