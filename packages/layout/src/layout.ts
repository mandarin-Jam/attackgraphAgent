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
  // NETWORK_SIMPLEX is quadratic on dense 200-node graphs (>20 s in LAY-6
  // benchmarks); BRANDES_KOEPF keeps the same layered result well under 1 s.
  "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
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

/**
 * Edges participating in layout. Operator notes are isolated in the stored
 * projection, so their immutable `anchor` binding is materialized here: ELK
 * then places each note next to the node it annotates instead of piling
 * unconnected notes on top of existing cards.
 */
export function layoutEdges(
  projection: GraphProjection,
  visible: ReadonlySet<string>,
): GraphProjection["edges"] {
  const edges = projection.edges.filter((edge) => visible.has(edge.from) && visible.has(edge.to));
  const seen = new Set(edges.map((edge) => `${edge.from}\u0000${edge.to}`));
  for (const node of projection.nodes) {
    if (node.archived || node.type !== "note" || node.anchor === undefined) continue;
    if (!visible.has(node.id) || !visible.has(node.anchor)) continue;
    const key = `${node.anchor}\u0000${node.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ from: node.anchor, to: node.id, kind: "success", label: "绑定", style: "" });
  }
  return edges;
}

function visibleGraph(projection: GraphProjection): {
  nodes: GraphNode[];
  edges: GraphProjection["edges"];
} {
  const nodes = projection.nodes.filter((node) => !node.archived);
  const visible = new Set(nodes.map((node) => node.id));
  return { nodes, edges: layoutEdges(projection, visible) };
}

/**
 * Structural fingerprint (DESIGN F.5.3): only node/edge identity and type
 * changes invalidate a cached layout; status and text changes do not.
 */
export function structuralFingerprint(projection: GraphProjection): string {
  const { nodes, edges } = visibleGraph(projection);
  const nodePart = nodes.map((node) => `${node.id}:${node.type}`).join(",");
  const edgePart = edges.map((edge) => `${edge.from}>${edge.to}`).join(",");
  return `nodes=${nodePart};edges=${edgePart}`;
}

export interface ElkGraphBuildOptions {
  /** Previous coordinates used as interactive hints. */
  positions?: ReadonlyMap<string, { x: number; y: number }>;
  /** Extra layout options merged over the frozen defaults. */
  layoutOptions?: Readonly<Record<string, string>>;
}

/** Build the ELK input graph (LAY-2 keeps this pure and testable). */
export function buildElkGraph(
  projection: GraphProjection,
  measure: (node: GraphNode) => NodeMeasurement,
  options: ElkGraphBuildOptions = {},
): ElkNode {
  const { nodes, edges } = visibleGraph(projection);
  const layoutOptions = { ...DEFAULT_LAYOUT_OPTIONS, ...options.layoutOptions };

  return {
    id: "root",
    layoutOptions,
    children: nodes.map((node) => {
      const size = measure(node);
      const position = options.positions?.get(node.id);
      return {
        id: node.id,
        width: size.width,
        height: size.height,
        ...(position === undefined ? {} : { x: position.x, y: position.y }),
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
    fingerprint: structuralFingerprint(projection),
    width: round(laidOut.width ?? 0),
    height: round(laidOut.height ?? 0),
    nodes,
    edges: routes,
  };
}

function emptyLayout(projection: GraphProjection): LayoutResult {
  return {
    chain: projection.chain,
    revision: projection.revision,
    fingerprint: structuralFingerprint(projection),
    width: 0,
    height: 0,
    nodes: [],
    edges: [],
  };
}

// elkjs is CommonJS: Node's default import is `module.exports` (the
// constructor), while its typings declare a default export.
const ELKNode = ElkConstructor as unknown as new () => ELK;

/** Execute a prepared ELK graph and adapt the result. */
export async function executeLayout(
  projection: GraphProjection,
  graph: ElkNode,
): Promise<LayoutResult> {
  if ((graph.children ?? []).length === 0) {
    return emptyLayout(projection);
  }

  const elk = new ELKNode();
  const laidOut = await elk.layout(graph);
  return toResult(projection, laidOut, (graph.edges ?? []) as ElkExtendedEdge[]);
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
  const graph = buildElkGraph(projection, measure, {
    ...(options.layoutOptions === undefined ? {} : { layoutOptions: options.layoutOptions }),
  });
  return executeLayout(projection, graph);
}
