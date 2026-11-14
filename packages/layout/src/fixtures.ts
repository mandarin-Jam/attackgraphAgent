import type {
  GraphEdge,
  GraphNode,
  GraphProjection,
  NodeStatus,
  NodeType,
} from "@attackgraph/shared";

const TYPES: NodeType[] = [
  "observation",
  "indicator",
  "asset",
  "action",
  "exploit",
  "vulnerability",
  "goal",
  "milestone",
  "report",
  "communication",
];

const STATUSES: NodeStatus[] = ["success", "fail", "partial", "running", "ready", "abandoned"];

function node(index: number): GraphNode {
  const id = `N${index}`;
  return {
    id,
    type: TYPES[(index - 1) % TYPES.length] ?? "observation",
    status: STATUSES[(index - 1) % STATUSES.length] ?? "ready",
    title: `step ${index}: probe target ${index}`,
    lines: index % 3 === 0 ? [`detail line for ${id}`, "second line"] : [],
    refs: [],
    significance: null,
    archived: false,
  };
}

function edge(from: number, to: number): GraphEdge {
  return {
    from: `N${from}`,
    to: `N${to}`,
    kind: to % 2 === 0 ? "success" : "partial",
    label: `e${from}-${to}`,
    style: to % 5 === 0 ? "dashed" : "",
  };
}

/** Fixed 20-node fixture used by golden layout/SVG hash tests. */
export function goldenProjection(): GraphProjection {
  const edges: GraphEdge[] = [];
  for (let index = 1; index < 20; index += 1) edges.push(edge(index, index + 1));
  edges.push(edge(1, 12), edge(2, 13), edge(5, 15), edge(8, 18));

  return {
    chain: "golden",
    title: "Golden layout",
    agent: "claude",
    nodes: Array.from({ length: 20 }, (_value, index) => node(index + 1)),
    edges,
    revision: 42,
  };
}

/** Deterministic wide graph for the 200-node performance benchmark. */
export function largeProjection(count = 200): GraphProjection {
  const nodes = Array.from({ length: count }, (_value, index) => node(index + 1));
  const edges: GraphEdge[] = [];
  for (let index = 2; index <= count; index += 1) {
    edges.push(edge(index - 1, index));
    if (index > 10) edges.push(edge(index - 10, index));
  }

  return {
    chain: "large",
    title: "Large layout",
    agent: "claude",
    nodes,
    edges,
    revision: 1,
  };
}
