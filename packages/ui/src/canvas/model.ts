import type { LayoutEdgeSection, LayoutResult } from "@attackgraph/layout";
import type {
  GraphEdge,
  GraphNode,
  GraphProjection,
  NodeStatus,
  NodeType,
} from "@attackgraph/shared";

/** UI-4: pure projection from server graph + layout into read-only flow data. */

export interface CanvasFilters {
  search: string;
  status: NodeStatus | "all";
  type: NodeType | "all";
}

export const EMPTY_FILTERS: CanvasFilters = { search: "", status: "all", type: "all" };

export interface GraphNodeData extends Record<string, unknown> {
  node: GraphNode;
  onOpenRef?: (ref: string) => void;
  highlighted?: boolean;
}

export interface RoutedEdgeData extends Record<string, unknown> {
  edge: GraphEdge;
  sections: LayoutEdgeSection[];
}

export interface FlowNode {
  id: string;
  type: "graphNode";
  position: { x: number; y: number };
  width: number;
  height: number;
  draggable: false;
  selectable: boolean;
  data: GraphNodeData;
}

export interface FlowEdge {
  id: string;
  type: "routedEdge";
  source: string;
  target: string;
  selectable: false;
  data: RoutedEdgeData;
}

export interface FlowGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
  totalNodes: number;
  totalEdges: number;
}

function searchableText(node: GraphNode): string {
  return [node.id, node.title, ...node.lines].join("\n").toLocaleLowerCase();
}

export function matchesFilters(node: GraphNode, filters: CanvasFilters): boolean {
  if (filters.status !== "all" && node.status !== filters.status) return false;
  if (filters.type !== "all" && node.type !== filters.type) return false;
  const query = filters.search.trim().toLocaleLowerCase();
  if (query.length === 0) return true;
  return searchableText(node).includes(query);
}

export function truncateEdgeLabel(label: string, max = 16): string {
  return label.length > max ? `${label.slice(0, max)}…` : label;
}

export function buildFlowGraph(
  projection: GraphProjection,
  layout: LayoutResult,
  filters: CanvasFilters = EMPTY_FILTERS,
): FlowGraph {
  const boxes = new Map(layout.nodes.map((box) => [box.id, box]));
  const candidates = projection.nodes.filter((node) => !node.archived && boxes.has(node.id));
  const visible = candidates.filter((node) => matchesFilters(node, filters));
  const visibleIds = new Set(visible.map((node) => node.id));
  const sections = new Map(
    layout.edges.map((route) => [`${route.from}\u0000${route.to}`, route.sections]),
  );

  return {
    nodes: visible.map((node) => {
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
        data: { node },
      };
    }),
    edges: projection.edges
      .filter((edge) => visibleIds.has(edge.from) && visibleIds.has(edge.to))
      .map((edge) => ({
        id: `${edge.from}->${edge.to}:${edge.label}`,
        type: "routedEdge",
        source: edge.from,
        target: edge.to,
        selectable: false,
        data: {
          edge,
          sections: sections.get(`${edge.from}\u0000${edge.to}`) ?? [],
        },
      })),
    totalNodes: candidates.length,
    totalEdges: projection.edges.length,
  };
}
