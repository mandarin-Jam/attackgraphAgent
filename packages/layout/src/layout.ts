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

/**
 * Bumped whenever the produced geometry changes (measure or packing rules).
 * It is part of the structural fingerprint, so cached `layout/<chain>.json`
 * files written by an older algorithm are recomputed instead of reused.
 */
export const LAYOUT_ALGORITHM_VERSION = "forest-3" as const;

/** Reference spacing for the horizontal forest layout. */
export const COLUMN_GAP = 96;
export const ROW_GAP = 32;
/** Gap between two trees (connected components) in the same row. */
export const COMPONENT_GAP = 96;
/** Vertical gap between forest rows. */
export const ROW_BAND_GAP = 120;
/** Wrap to a new row beyond this width so one wide chain cannot explode the canvas. */
export const FOREST_MAX_ROW_WIDTH = 4400;

/**
 * Frozen layered-layout options. `MODEL_ORDER` cycle breaking and model-order
 * consideration keep results deterministic for identical input.
 */
export const DEFAULT_LAYOUT_OPTIONS: Readonly<Record<string, string>> = Object.freeze({
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.edgeRouting": "ORTHOGONAL",
  // One connected component per ELK run; the forest packer places trees.
  "elk.separateConnectedComponents": "false",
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
 * Edges participating in the main attack-chain layout. Only visible endpoints
 * take part; archived nodes and their edges are dropped.
 */
export function layoutEdges(
  projection: GraphProjection,
  visible: ReadonlySet<string>,
): GraphProjection["edges"] {
  return projection.edges.filter((edge) => visible.has(edge.from) && visible.has(edge.to));
}

/**
 * Node ids referenced by a communication node's `refs` that exist in the same
 * chain (`refs` may also be `chain` or `chain/node` across chains).
 */
function communicationRefTargets(node: GraphNode, visible: ReadonlySet<string>): string[] {
  if (node.type !== "communication") return [];
  const targets: string[] = [];
  for (const ref of node.refs) {
    const slash = ref.indexOf("/");
    const candidate = slash === -1 ? ref : ref.slice(slash + 1);
    if (candidate !== node.id && visible.has(candidate)) targets.push(candidate);
  }
  return targets;
}

/**
 * Only a reply (the receipt the recipient writes while handling a message)
 * anchors to the node it interrupted. A request/inform is the sender's own
 * message and stays in the inference chain; anchoring it would tear the main
 * reasoning flow apart. A node with no recorded kind keeps the legacy behavior
 * (anchor) so pre-existing runs still lay out sensibly.
 */
function shouldAnchorCommunication(node: GraphNode): boolean {
  return (
    node.type === "communication" &&
    node.communicationKind !== "request" &&
    node.communicationKind !== "inform"
  );
}

/**
 * The runtime records communication nodes without an explicit edge, so as a
 * bare node each one becomes its own connected component and floats on a row
 * of its own. Anchor an edge-less receipt to the suspended node it was
 * handling (falling back to a running one) so the layout mounts it on that
 * branch instead of listing it separately.
 *
 * These edges are derived for layout only: the projection the UI renders keeps
 * the recorded (edge-less) graph, so no synthetic edges reach the data model.
 */
export function attachCommunicationEdges(
  nodes: readonly GraphNode[],
  edges: GraphProjection["edges"],
): GraphProjection["edges"] {
  if (nodes.length === 0) return edges;
  const ids = new Set(nodes.map((node) => node.id));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const degree = new Map<string, number>();
  for (const edge of edges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
  }

  const extra: GraphProjection["edges"] = [];
  // A repeated anchor (two receipts on the same node) must not collide on the
  // `from>to` cache key the UI routes by.
  const anchored = new Set<string>();
  for (const node of nodes) {
    if (!shouldAnchorCommunication(node) || (degree.get(node.id) ?? 0) > 0) continue;
    const candidates = communicationRefTargets(node, ids);
    if (candidates.length === 0) continue;
    // Prefer the suspended focus the receipt was handling, then a running one;
    // otherwise fall back to the last referenced node.
    const anchor =
      candidates.find((id) => byId.get(id)?.status === "suspended") ??
      candidates.find((id) => byId.get(id)?.status === "running") ??
      candidates.at(-1);
    if (anchor === undefined) continue;
    const key = `${anchor}>${node.id}`;
    if (anchored.has(key)) continue;
    anchored.add(key);
    extra.push({ from: anchor, to: node.id, kind: node.status, style: "dashed" });
  }
  return extra.length === 0 ? edges : [...edges, ...extra];
}

function visibleGraph(projection: GraphProjection): {
  nodes: GraphNode[];
  edges: GraphProjection["edges"];
} {
  const nodes = projection.nodes.filter((node) => !node.archived);
  const visible = new Set(nodes.map((node) => node.id));
  return { nodes, edges: attachCommunicationEdges(nodes, layoutEdges(projection, visible)) };
}

/**
 * Structural fingerprint (DESIGN F.5.3): only node/edge identity and type
 * changes invalidate a cached layout; status and text changes do not.
 */
export function structuralFingerprint(projection: GraphProjection): string {
  const { nodes, edges } = visibleGraph(projection);
  const nodePart = nodes.map((node) => `${node.id}:${node.type}`).join(",");
  // Includes derived communication anchors so their targets invalidate the
  // cache like any recorded edge.
  const edgePart = edges.map((edge) => `${edge.from}>${edge.to}`).join(",");
  return `v=${LAYOUT_ALGORITHM_VERSION};nodes=${nodePart};edges=${edgePart}`;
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

/**
 * Split the visible graph into connected components (undirected). Each
 * component becomes one tree in the forest.
 */
export function connectedComponents(
  nodes: readonly GraphNode[],
  edges: GraphProjection["edges"],
): { nodes: GraphNode[]; edges: GraphProjection["edges"] }[] {
  const neighbours = new Map<string, Set<string>>();
  for (const node of nodes) neighbours.set(node.id, new Set());
  for (const edge of edges) {
    neighbours.get(edge.from)?.add(edge.to);
    neighbours.get(edge.to)?.add(edge.from);
  }

  const order = new Map(nodes.map((node, index) => [node.id, index]));
  const seen = new Set<string>();
  const components: { nodes: GraphNode[]; edges: GraphProjection["edges"] }[] = [];

  for (const node of nodes) {
    if (seen.has(node.id)) continue;
    const queue = [node.id];
    seen.add(node.id);
    const members = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift() as string;
      members.add(current);
      for (const next of neighbours.get(current) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    const groupNodes = nodes.filter((item) => members.has(item.id));
    const groupEdges = edges.filter((edge) => members.has(edge.from) && members.has(edge.to));
    components.push({ nodes: groupNodes, edges: groupEdges });
  }

  // Bigger trees first; ties broken by original node order so runs are stable.
  return components.sort((left, right) => {
    if (right.nodes.length !== left.nodes.length) return right.nodes.length - left.nodes.length;
    const leftIndex = Math.min(...left.nodes.map((item) => order.get(item.id) ?? 0));
    const rightIndex = Math.min(...right.nodes.map((item) => order.get(item.id) ?? 0));
    return leftIndex - rightIndex;
  });
}

function shiftRoute(route: LayoutEdgeRoute, dx: number, dy: number): LayoutEdgeRoute {
  const move = (value: LayoutPoint): LayoutPoint => ({
    x: round(value.x + dx),
    y: round(value.y + dy),
  });
  return {
    ...route,
    sections: route.sections.map((section) => ({
      start: move(section.start),
      end: move(section.end),
      bends: section.bends.map(move),
    })),
  };
}

/**
 * Shift previous coordinates of one component so its smallest x/y becomes 0.
 * ELK hints are interpreted relative to the graph root, so global forest
 * coordinates must be rebased per component.
 */
function localHints(
  nodes: readonly GraphNode[],
  positions: ReadonlyMap<string, { x: number; y: number }> | undefined,
): Map<string, { x: number; y: number }> | undefined {
  if (positions === undefined) return undefined;
  const found: { id: string; x: number; y: number }[] = [];
  for (const node of nodes) {
    const hint = positions.get(node.id);
    if (hint !== undefined) found.push({ id: node.id, ...hint });
  }
  if (found.length === 0) return undefined;
  const originX = Math.min(...found.map((item) => item.x));
  const originY = Math.min(...found.map((item) => item.y));
  return new Map(found.map((item) => [item.id, { x: item.x - originX, y: item.y - originY }]));
}

/**
 * Horizontal forest: every connected component is laid out left→right on its
 * own, then trees are packed side by side in rows. Isolated nodes become
 * single-card trees instead of being stretched into a tall ELK column.
 */
export async function layoutForest(
  projection: GraphProjection,
  measure: (node: GraphNode) => NodeMeasurement,
  hints: ElkGraphBuildOptions = {},
): Promise<LayoutResult> {
  const { nodes, edges } = visibleGraph(projection);
  if (nodes.length === 0) return emptyLayout(projection);

  const components = connectedComponents(nodes, edges);
  const placed: {
    box: LayoutNodeBox[];
    routes: LayoutEdgeRoute[];
    width: number;
    height: number;
  }[] = [];

  for (const component of components) {
    if (component.edges.length === 0) {
      // Single card (or several isolated cards already split into singletons).
      const only = component.nodes[0];
      if (only === undefined) continue;
      const size = measure(only);
      placed.push({
        box: [{ id: only.id, x: 0, y: 0, width: size.width, height: size.height }],
        routes: [],
        width: size.width,
        height: size.height,
      });
      continue;
    }

    // Hints are component-local: shift the seeded subset so the smallest
    // previous coordinate sits at the origin of this component's ELK run.
    const localPositions = localHints(component.nodes, hints.positions);
    const scoped: GraphProjection = {
      ...projection,
      nodes: component.nodes,
      edges: component.edges,
    };
    const graph = buildElkGraph(scoped, measure, {
      ...(localPositions === undefined ? {} : { positions: localPositions }),
      ...(hints.layoutOptions === undefined ? {} : { layoutOptions: hints.layoutOptions }),
    });
    const local = await executeLayout(scoped, graph);
    placed.push({
      box: local.nodes,
      routes: local.edges,
      width: local.width,
      height: local.height,
    });
  }

  const boxes: LayoutNodeBox[] = [];
  const routes: LayoutEdgeRoute[] = [];
  let cursorX = 0;
  let rowY = 0;
  let rowHeight = 0;
  let maxWidth = 0;

  for (const item of placed) {
    const wouldOverflow = cursorX > 0 && cursorX + item.width > FOREST_MAX_ROW_WIDTH;
    if (wouldOverflow) {
      rowY += rowHeight + ROW_BAND_GAP;
      cursorX = 0;
      rowHeight = 0;
    }
    for (const box of item.box) {
      boxes.push({
        id: box.id,
        x: round(box.x + cursorX),
        y: round(box.y + rowY),
        width: box.width,
        height: box.height,
      });
    }
    for (const route of item.routes) routes.push(shiftRoute(route, cursorX, rowY));
    cursorX += item.width + COMPONENT_GAP;
    rowHeight = Math.max(rowHeight, item.height);
    maxWidth = Math.max(maxWidth, cursorX - COMPONENT_GAP);
  }

  const totalHeight = rowY + rowHeight;
  const byId = new Map(boxes.map((box) => [box.id, box]));
  const ordered = nodes
    .map((node) => byId.get(node.id))
    .filter((box): box is LayoutNodeBox => box !== undefined);

  return {
    chain: projection.chain,
    revision: projection.revision,
    fingerprint: structuralFingerprint(projection),
    width: round(maxWidth),
    height: round(totalHeight),
    nodes: ordered,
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
  if (options.forest === false) {
    const graph = buildElkGraph(projection, measure, {
      ...(options.layoutOptions === undefined ? {} : { layoutOptions: options.layoutOptions }),
    });
    return executeLayout(projection, graph);
  }
  return layoutForest(
    projection,
    measure,
    options.layoutOptions === undefined ? {} : { layoutOptions: options.layoutOptions },
  );
}
