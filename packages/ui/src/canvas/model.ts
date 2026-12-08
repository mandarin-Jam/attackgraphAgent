import type { LayoutEdgeSection, LayoutResult } from "@attackgraph/layout";
import type { GraphEdge, GraphNode, GraphProjection, NodeType } from "@attackgraph/shared";
import type { EdgeMarker } from "@xyflow/react";

/** UI-4: pure projection from server graph + layout into read-only flow data. */

/** Display-only Chinese labels; persisted node types stay in English. */
export const NODE_TYPE_LABELS: Readonly<Record<NodeType, string>> = Object.freeze({
  intent: "意图",
  suspicion: "疑点",
  action: "行动",
  verification: "验证",
  fact: "事实",
  milestone: "里程碑",
  communication: "通信",
});

export interface CanvasFilters {
  type: NodeType | "all";
}

export const EMPTY_FILTERS: CanvasFilters = { type: "all" };

export interface GraphNodeData extends Record<string, unknown> {
  node: GraphNode;
  onOpenRef?: (ref: string) => void;
  onFocusNode?: (nodeId: string) => void;
  /** Pushes this node into the chat as a reference. */
  onReference?: () => void;
  highlighted?: boolean;
  /** Filters highlight matches instead of hiding non-matches. */
  dimmed?: boolean;
}

export interface RoutedEdgeData extends Record<string, unknown> {
  edge: GraphEdge;
  sections: LayoutEdgeSection[];
  dimmed?: boolean;
}

export interface FlowNode {
  id: string;
  type: "graphNode";
  position: { x: number; y: number };
  width: number;
  height: number;
  /** Layout owns every position; operators cannot drag nodes. */
  draggable: boolean;
  selectable: boolean;
  data: GraphNodeData;
}

export interface FlowRoutedEdge {
  id: string;
  type: "routedEdge";
  source: string;
  target: string;
  selectable: false;
  data: RoutedEdgeData;
  /** Direction-only edge: an arrowhead, never a text label. */
  markerEnd?: EdgeMarker;
}

export type FlowEdge = FlowRoutedEdge;

export interface FlowGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
  /** Nodes present in the layout (all non-archived nodes). */
  totalNodes: number;
  totalEdges: number;
  /** Nodes matching the active filters; equals totalNodes when no filter is active. */
  matchedNodes: number;
}

export function filtersActive(filters: CanvasFilters): boolean {
  return filters.type !== "all";
}

export function matchesFilters(node: GraphNode, filters: CanvasFilters): boolean {
  return filters.type === "all" || node.type === filters.type;
}

export type FlowGraphOptions = Record<string, never>;

export function buildFlowGraph(
  projection: GraphProjection,
  layout: LayoutResult,
  filters: CanvasFilters = EMPTY_FILTERS,
  _options: FlowGraphOptions = {},
): FlowGraph {
  const boxes = new Map(layout.nodes.map((box) => [box.id, box]));
  const candidates = projection.nodes.filter((node) => !node.archived && boxes.has(node.id));
  const candidateIds = new Set(candidates.map((node) => node.id));
  const active = filtersActive(filters);
  const matchedIds = new Set(
    candidates.filter((node) => matchesFilters(node, filters)).map((node) => node.id),
  );
  const edges = projection.edges.filter(
    (edge) => candidateIds.has(edge.from) && candidateIds.has(edge.to),
  );
  const sections = new Map(
    layout.edges.map((route) => [`${route.from}\u0000${route.to}`, route.sections]),
  );
  // 布局派生边同样只在两端都有框时渲染；这里保留既有行为。
  const hasRecorded = new Set(projection.edges.map((edge) => `${edge.from}\u0000${edge.to}`));
  const extraEdges = layout.edges
    .filter(
      (route) =>
        !hasRecorded.has(`${route.from}\u0000${route.to}`) &&
        candidateIds.has(route.from) &&
        candidateIds.has(route.to),
    )
    .map((route) => {
      const target = candidates.find((node) => node.id === route.to);
      return {
        from: route.from,
        to: route.to,
        kind: target?.status ?? "success",
        style: "dashed" as const,
      };
    });
  const allEdges = [...edges, ...extraEdges];

  return {
    nodes: candidates.map((node) => {
      const box = boxes.get(node.id);
      if (box === undefined) throw new Error(`layout box missing for ${node.id}`);
      return {
        id: node.id,
        type: "graphNode",
        position: { x: box.x, y: box.y },
        width: box.width,
        height: box.height,
        draggable: false,
        selectable: true,
        data: {
          node,
          dimmed: active && !matchedIds.has(node.id),
        },
      };
    }),
    edges: allEdges.map((edge, index) => ({
      // Index keeps two edges between the same pair (e.g. a message node and a
      // link back to it) as separate routes instead of merging them.
      id: `${edge.from}->${edge.to}#${index}`,
      type: "routedEdge",
      source: edge.from,
      target: edge.to,
      selectable: false,
      data: {
        edge,
        sections: sections.get(`${edge.from}\u0000${edge.to}`) ?? [],
        dimmed: active && (!matchedIds.has(edge.from) || !matchedIds.has(edge.to)),
      },
    })),
    totalNodes: candidates.length,
    totalEdges: allEdges.length,
    matchedNodes: active ? matchedIds.size : candidates.length,
  };
}
