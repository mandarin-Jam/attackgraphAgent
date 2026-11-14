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

/** Draft/inline editor state attached to a note flow node. */
export interface NoteEditorData {
  lines: string;
  refs: string[];
  saving: boolean;
  error: string | null;
  onChangeLines: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onRemoveRef: (ref: string) => void;
}

export interface GraphNodeData extends Record<string, unknown> {
  node: GraphNode;
  onOpenRef?: (ref: string) => void;
  onFocusNode?: (nodeId: string) => void;
  onEdit?: () => void;
  highlighted?: boolean;
  /** Filters highlight matches instead of hiding non-matches. */
  dimmed?: boolean;
  /** Inline note editing; only present for the active note. */
  editing?: NoteEditorData;
  /** Operators may drop reference lines while editing. */
  connectable?: boolean;
}

export interface RoutedEdgeData extends Record<string, unknown> {
  edge: GraphEdge;
  sections: LayoutEdgeSection[];
  dimmed?: boolean;
}

export interface ReferenceEdgeData extends Record<string, unknown> {
  /** `binding` links a note to its anchor; `reference` is operator-drawn. */
  kind: "binding" | "reference";
  noteId: string;
  targetId: string;
  draft: boolean;
  dimmed?: boolean;
}

export interface FlowNode {
  id: string;
  type: "graphNode";
  position: { x: number; y: number };
  width: number;
  height: number;
  /** Operator annotations may be dragged; Agent nodes stay read-only. */
  draggable: boolean;
  selectable: boolean;
  /** Only note nodes (and the active editor) participate in connections. */
  connectable?: boolean;
  data: GraphNodeData;
}

export interface FlowRoutedEdge {
  id: string;
  type: "routedEdge";
  source: string;
  target: string;
  selectable: false;
  data: RoutedEdgeData;
}

export interface FlowReferenceEdge {
  id: string;
  type: "referenceEdge";
  source: string;
  target: string;
  /** Operator-drawn references can be clicked; binding lines cannot. */
  selectable: boolean;
  data: ReferenceEdgeData;
}

export type FlowEdge = FlowRoutedEdge | FlowReferenceEdge;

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
  return filters.search.trim() !== "" || filters.status !== "all" || filters.type !== "all";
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
        draggable: node.type === "note",
        selectable: true,
        connectable: node.type === "note",
        data: { node, dimmed: active && !matchedIds.has(node.id) },
      };
    }),
    edges: edges.map((edge) => ({
      id: `${edge.from}->${edge.to}:${edge.label}`,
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
    totalEdges: edges.length,
    matchedNodes: active ? matchedIds.size : candidates.length,
  };
}
