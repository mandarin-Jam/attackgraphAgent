import type { LayoutResult } from "@attackgraph/layout";
import { type GraphNode, type GraphProjection, NODE_TYPES } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  buildFlowGraph,
  EMPTY_FILTERS,
  filtersActive,
  matchesFilters,
  NODE_TYPE_LABELS,
} from "./model.js";

function node(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "N1",
    type: "fact",
    status: "success",
    title: "发现登录接口",
    lines: ["POST /login"],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

const projection: GraphProjection = {
  chain: "root",
  title: "主画布",
  agent: "root",
  revision: 4,
  nodes: [
    node(),
    node({
      id: "N2",
      type: "action",
      status: "partial",
      title: "SQL 注入利用",
      lines: ["' OR 1=1", "返回 302"],
    }),
    node({ id: "N3", type: "milestone", status: "running", title: "任务总结", lines: [] }),
    node({ id: "N4", type: "fact", status: "fail", title: "归档节点", archived: true }),
    node({ id: "N5", type: "fact", status: "success", title: "无布局节点" }),
  ],
  edges: [
    { from: "N1", to: "N2", kind: "success", style: "" },
    { from: "N2", to: "N3", kind: "partial", style: "dashed" },
    { from: "N1", to: "N4", kind: "success", style: "" },
    { from: "N4", to: "N5", kind: "success", style: "" },
  ],
};

const layout: LayoutResult = {
  chain: "root",
  revision: 4,
  fingerprint: "fp",
  width: 1200,
  height: 400,
  nodes: [
    { id: "N1", x: 24, y: 40, width: 220, height: 100 },
    { id: "N2", x: 364, y: 40, width: 240, height: 120 },
    { id: "N3", x: 724, y: 40, width: 200, height: 90 },
    { id: "N4", x: 24, y: 200, width: 220, height: 100 },
  ],
  edges: [
    {
      id: "e1",
      from: "N1",
      to: "N2",
      sections: [
        {
          start: { x: 244, y: 90 },
          end: { x: 364, y: 90 },
          bends: [{ x: 304, y: 90 }],
        },
      ],
    },
  ],
};

describe("matchesFilters", () => {
  it("matches by node type only", () => {
    const target = node({ id: "N2", type: "action" });
    expect(matchesFilters(target, { type: "all" })).toBe(true);
    expect(matchesFilters(target, { type: "action" })).toBe(true);
    expect(matchesFilters(target, { type: "milestone" })).toBe(false);
  });
});

describe("filtersActive", () => {
  it("is active only for a concrete type", () => {
    expect(filtersActive(EMPTY_FILTERS)).toBe(false);
    expect(filtersActive({ type: "fact" })).toBe(true);
  });
});

describe("buildFlowGraph", () => {
  it("maps all layout nodes and keeps edges between them", () => {
    const flow = buildFlowGraph(projection, layout);

    expect(flow.totalNodes).toBe(3);
    expect(flow.matchedNodes).toBe(3);
    expect(flow.nodes.map((item) => item.id)).toEqual(["N1", "N2", "N3"]);
    expect(flow.nodes[1]).toMatchObject({
      type: "graphNode",
      position: { x: 364, y: 40 },
      width: 240,
      height: 120,
      draggable: false,
    });
    expect(flow.nodes.every((item) => item.data.dimmed === false)).toBe(true);
    expect(flow.totalEdges).toBe(2);
    expect(flow.edges.map((edge) => edge.id)).toEqual(["N1->N2", "N2->N3"]);
    const first = flow.edges[0];
    const second = flow.edges[1];
    expect(first?.type).toBe("routedEdge");
    expect(second?.type).toBe("routedEdge");
    if (first?.type === "routedEdge" && second?.type === "routedEdge") {
      expect(second.data.edge.style).toBe("dashed");
      expect(first.data.sections).toHaveLength(1);
      expect(second.data.sections).toEqual([]);
    }
    expect(flow.edges.every((edge) => edge.data.dimmed === false)).toBe(true);
  });

  it("keeps every node visible and dims non-matches when filters are active", () => {
    const flow = buildFlowGraph(projection, layout, { type: "fact" });

    expect(flow.nodes.map((item) => item.id)).toEqual(["N1", "N2", "N3"]);
    expect(flow.nodes.map((item) => item.data.dimmed)).toEqual([false, true, true]);
    expect(flow.edges.map((edge) => edge.data.dimmed)).toEqual([true, true]);
    expect(flow.matchedNodes).toBe(1);
    expect(flow.totalNodes).toBe(3);
    expect(flow.totalEdges).toBe(2);
  });

  it("dims all nodes and edges when no node has the selected type", () => {
    const flow = buildFlowGraph(projection, layout, {
      ...EMPTY_FILTERS,
      type: "note",
    });
    expect(flow.nodes).toHaveLength(3);
    expect(flow.nodes.every((item) => item.data.dimmed === true)).toBe(true);
    expect(flow.edges.every((edge) => edge.data.dimmed === true)).toBe(true);
    expect(flow.matchedNodes).toBe(0);
  });

  it("keeps layout ownership of every position, including operator notes", () => {
    const userProjection: GraphProjection = {
      ...projection,
      nodes: [node({ id: "U1", type: "note", title: "人工备注" })],
      edges: [],
    };
    const userLayout: LayoutResult = {
      ...layout,
      nodes: [{ id: "U1", x: 1, y: 2, width: 100, height: 50 }],
      edges: [],
    };

    const flow = buildFlowGraph(userProjection, userLayout);
    expect(flow.nodes[0]).toMatchObject({ id: "U1", position: { x: 1, y: 2 }, draggable: false });
  });

  it("can hide operator notes while keeping the main graph intact", () => {
    const annotated: GraphProjection = {
      ...projection,
      nodes: [...projection.nodes, node({ id: "U1", type: "note", title: "人工备注" })],
    };
    const annotatedLayout: LayoutResult = {
      ...layout,
      nodes: [...layout.nodes, { id: "U1", x: 500, y: 40, width: 220, height: 96 }],
    };

    const shown = buildFlowGraph(annotated, annotatedLayout);
    const hidden = buildFlowGraph(annotated, annotatedLayout, EMPTY_FILTERS, {
      includeNotes: false,
    });

    expect(shown.nodes.map((item) => item.id)).toContain("U1");
    expect(hidden.nodes.map((item) => item.id)).toEqual(["N1", "N2", "N3"]);
    expect(hidden.edges).toEqual(shown.edges);
  });

  it("leaves in-progress highlighting to node status, not node order", () => {
    const graph = buildFlowGraph(projection, layout);
    expect(graph.nodes.some((item) => "latest" in item.data)).toBe(false);
    expect(graph.nodes.find((item) => item.id === "N3")?.data.node.status).toBe("running");
  });

  it("labels every node type in Chinese for display only", () => {
    for (const type of [...NODE_TYPES, "note" as const]) {
      expect(NODE_TYPE_LABELS[type]).toMatch(/[一-鿿]/);
    }
    expect(NODE_TYPE_LABELS.intent).toBe("意图");
    expect(NODE_TYPE_LABELS.suspicion).toBe("疑点");
    expect(NODE_TYPE_LABELS.verification).toBe("验证");
  });
});
