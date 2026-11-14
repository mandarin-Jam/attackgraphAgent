import type { GraphEdge, GraphNode, GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  buildElkGraph,
  DEFAULT_LAYOUT_OPTIONS,
  ELK_VERSION,
  fixedNodeMeasurement,
  layoutGraph,
} from "./layout.js";
import { BODY_PADDING_Y, HEADER_HEIGHT, NODE_MIN_WIDTH, TITLE_LINE_HEIGHT } from "./measure.js";

function node(id: string, overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    type: "observation",
    status: "success",
    title: `node ${id}`,
    lines: [],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

function edge(from: string, to: string): GraphEdge {
  return { from, to, kind: "success", label: "", style: "" };
}

function projection(nodes: GraphNode[], edges: GraphEdge[] = []): GraphProjection {
  return {
    chain: "task",
    title: "task",
    agent: "claude",
    nodes,
    edges,
    revision: 7,
  };
}

describe("buildElkGraph", () => {
  it("omits archived nodes and their edges", () => {
    const graph = buildElkGraph(
      projection([node("N1"), node("N2", { archived: true })], [edge("N1", "N2")]),
      fixedNodeMeasurement,
    );

    expect(graph.children?.map((child) => child.id)).toEqual(["N1"]);
    expect(graph.edges).toEqual([]);
  });

  it("uses stable edge ids derived from projection order", () => {
    const graph = buildElkGraph(
      projection([node("N1"), node("N2")], [edge("N1", "N2")]),
      fixedNodeMeasurement,
    );
    expect(graph.edges?.map((value) => value.id)).toEqual(["e1"]);
  });

  it("applies the frozen layout options", () => {
    const graph = buildElkGraph(projection([node("N1")]), fixedNodeMeasurement);
    expect(graph.layoutOptions).toEqual(DEFAULT_LAYOUT_OPTIONS);
    expect(ELK_VERSION).toBe("0.12.1");
  });

  it("turns note anchors into layout edges", () => {
    const graph = buildElkGraph(
      projection([node("N1"), node("U1", { type: "note", title: "备注", anchor: "N1" })]),
      fixedNodeMeasurement,
    );

    expect(graph.edges).toEqual([{ id: "e1", sources: ["N1"], targets: ["U1"] }]);
  });
});

describe("layoutGraph", () => {
  it("lays out a linear chain left to right", async () => {
    const result = await layoutGraph(
      projection([node("N1"), node("N2"), node("N3")], [edge("N1", "N2"), edge("N2", "N3")]),
    );

    expect(result.chain).toBe("task");
    expect(result.revision).toBe(7);
    expect(result.nodes.map((value) => value.id)).toEqual(["N1", "N2", "N3"]);
    expect(
      result.nodes.every(
        (value) =>
          value.width === NODE_MIN_WIDTH &&
          value.height === HEADER_HEIGHT + BODY_PADDING_Y * 2 + TITLE_LINE_HEIGHT,
      ),
    ).toBe(true);

    const [first, second, third] = result.nodes;
    expect(first?.x).toBeLessThan(second?.x ?? 0);
    expect(second?.x).toBeLessThan(third?.x ?? 0);

    expect(result.edges.map((value) => [value.from, value.to])).toEqual([
      ["N1", "N2"],
      ["N2", "N3"],
    ]);
    expect(result.edges[0]?.sections).toHaveLength(1);
    expect(result.width).toBeGreaterThan(0);
    expect(result.height).toBeGreaterThan(0);
  });

  it("places a note in the layer right of its anchor", async () => {
    const result = await layoutGraph(
      projection([node("N1"), node("U1", { type: "note", title: "备注", anchor: "N1" })]),
    );
    const anchor = result.nodes.find((value) => value.id === "N1");
    const note = result.nodes.find((value) => value.id === "U1");

    expect(anchor).toBeDefined();
    expect(note).toBeDefined();
    expect((note?.x ?? 0) - ((anchor?.x ?? 0) + (anchor?.width ?? 0))).toBe(120);
    expect(note?.y).toBe(anchor?.y);
  });

  it("is deterministic for identical input", async () => {
    const graph = projection(
      [node("N1"), node("N2"), node("N3"), node("N4")],
      [edge("N1", "N2"), edge("N1", "N3"), edge("N2", "N4"), edge("N3", "N4")],
    );

    const first = await layoutGraph(graph);
    const second = await layoutGraph(graph);
    expect(second).toEqual(first);
  });

  it("returns an empty layout for an empty graph", async () => {
    await expect(layoutGraph(projection([]))).resolves.toEqual({
      chain: "task",
      revision: 7,
      fingerprint: "nodes=;edges=",
      width: 0,
      height: 0,
      nodes: [],
      edges: [],
    });
  });

  it("honours a custom measurement function", async () => {
    const result = await layoutGraph(projection([node("N1")]), {
      measure: () => ({ width: 500, height: 200 }),
    });
    expect(result.nodes[0]).toMatchObject({ width: 500, height: 200 });
  });

  it("rounds coordinates to two decimals", async () => {
    const result = await layoutGraph(projection([node("N1"), node("N2")], [edge("N1", "N2")]));
    for (const value of result.nodes) {
      expect(value.x).toBe(Math.round(value.x * 100) / 100);
      expect(value.y).toBe(Math.round(value.y * 100) / 100);
    }
    for (const route of result.edges) {
      for (const section of route.sections) {
        expect(section.start.x).toBe(Math.round(section.start.x * 100) / 100);
      }
    }
  });
});
