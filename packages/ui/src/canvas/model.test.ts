import type { LayoutResult } from "@attackgraph/layout";
import type { GraphNode, GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  buildFlowGraph,
  EMPTY_FILTERS,
  filtersActive,
  matchesFilters,
  truncateEdgeLabel,
} from "./model.js";

function node(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "N1",
    type: "observation",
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
      type: "exploit",
      status: "partial",
      title: "SQL 注入利用",
      lines: ["' OR 1=1", "返回 302"],
    }),
    node({ id: "N3", type: "report", status: "running", title: "任务总结", lines: [] }),
    node({ id: "N4", type: "observation", status: "fail", title: "归档节点", archived: true }),
    node({ id: "N5", type: "asset", status: "success", title: "无布局节点" }),
  ],
  edges: [
    { from: "N1", to: "N2", kind: "success", label: "利用", style: "" },
    { from: "N2", to: "N3", kind: "partial", label: "汇总", style: "dashed" },
    { from: "N1", to: "N4", kind: "success", label: "已归档", style: "" },
    { from: "N4", to: "N5", kind: "success", label: "不可见", style: "" },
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
  it("matches title, lines, and id case-insensitively", () => {
    expect(matchesFilters(node(), { ...EMPTY_FILTERS, search: "登录" })).toBe(true);
    expect(matchesFilters(node(), { ...EMPTY_FILTERS, search: "post /LOGIN" })).toBe(true);
    expect(matchesFilters(node(), { ...EMPTY_FILTERS, search: "n1" })).toBe(true);
    expect(matchesFilters(node(), { ...EMPTY_FILTERS, search: "不存在" })).toBe(false);
  });

  it("combines status and type filters", () => {
    const target = node({ id: "N2", type: "exploit", status: "partial" });
    expect(matchesFilters(target, { search: "", status: "partial", type: "exploit" })).toBe(true);
    expect(matchesFilters(target, { search: "", status: "success", type: "all" })).toBe(false);
    expect(matchesFilters(target, { search: "", status: "all", type: "report" })).toBe(false);
  });
});

describe("filtersActive", () => {
  it("treats empty search and all-status/type as inactive", () => {
    expect(filtersActive(EMPTY_FILTERS)).toBe(false);
    expect(filtersActive({ ...EMPTY_FILTERS, search: "  " })).toBe(false);
    expect(filtersActive({ ...EMPTY_FILTERS, search: "login" })).toBe(true);
    expect(filtersActive({ ...EMPTY_FILTERS, status: "success" })).toBe(true);
    expect(filtersActive({ ...EMPTY_FILTERS, type: "asset" })).toBe(true);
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
    expect(flow.edges.map((edge) => edge.id)).toEqual(["N1->N2:利用", "N2->N3:汇总"]);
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
    const flow = buildFlowGraph(projection, layout, {
      search: "",
      status: "success",
      type: "observation",
    });

    expect(flow.nodes.map((item) => item.id)).toEqual(["N1", "N2", "N3"]);
    expect(flow.nodes.map((item) => item.data.dimmed)).toEqual([false, true, true]);
    expect(flow.edges.map((edge) => edge.data.dimmed)).toEqual([true, true]);
    expect(flow.matchedNodes).toBe(1);
    expect(flow.totalNodes).toBe(3);
    expect(flow.totalEdges).toBe(2);
  });

  it("dims all nodes and edges when the search has no match", () => {
    const flow = buildFlowGraph(projection, layout, {
      ...EMPTY_FILTERS,
      search: "missing",
    });
    expect(flow.nodes).toHaveLength(3);
    expect(flow.nodes.every((item) => item.data.dimmed === true)).toBe(true);
    expect(flow.edges.every((edge) => edge.data.dimmed === true)).toBe(true);
    expect(flow.matchedNodes).toBe(0);
  });

  it("allows operator nodes to be dragged while agent nodes stay fixed", () => {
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
    expect(flow.nodes[0]).toMatchObject({ id: "U1", position: { x: 1, y: 2 }, draggable: true });
  });

  it("truncates long edge labels", () => {
    expect(truncateEdgeLabel("short")).toBe("short");
    expect(truncateEdgeLabel("12345678901234567")).toBe("1234567890123456…");
  });
});
