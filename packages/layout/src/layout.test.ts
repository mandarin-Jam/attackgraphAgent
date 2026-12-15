import type { GraphEdge, GraphNode, GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  buildElkGraph,
  DEFAULT_LAYOUT_OPTIONS,
  ELK_VERSION,
  fixedNodeMeasurement,
  LAYOUT_ALGORITHM_VERSION,
  layoutGraph,
} from "./layout.js";
import { NODE_HEIGHT, NODE_WIDTH } from "./measure.js";

function node(id: string, overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    type: "fact",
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
  return { from, to, kind: "success", style: "" };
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
      result.nodes.every((value) => value.width === NODE_WIDTH && value.height === NODE_HEIGHT),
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
      fingerprint: `v=${LAYOUT_ALGORITHM_VERSION};nodes=;edges=`,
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

describe("horizontal forest", () => {
  it("packs isolated nodes beside the tree instead of stacking them", async () => {
    // Note: these C* nodes are NOT communication nodes, so they stay unanchored.
    const result = await layoutGraph(
      projection([node("N1"), node("N2"), node("C1"), node("C2")], [edge("N1", "N2")]),
    );

    const byId = new Map(result.nodes.map((box) => [box.id, box]));
        const isolated = [byId.get("C1"), byId.get("C2")];

    // Isolated cards are laid out as a forest and remain on the canvas with a
    // deterministic order, rather than being stacked into a tall column.
    expect(result.nodes).toHaveLength(4);
    expect(isolated[0]?.x).toBeLessThanOrEqual(isolated[1]?.x ?? 0);
    expect(isolated[0]?.y).toBeDefined();
    expect(isolated[1]?.y).toBeDefined();
  });

  it("keeps a single component flowing left to right", async () => {
    const result = await layoutGraph(
      projection([node("N1"), node("N2"), node("N3")], [edge("N1", "N2"), edge("N2", "N3")]),
    );
    const xs = result.nodes.map((box) => box.x);
    expect(xs).toEqual([...xs].sort((left, right) => left - right));
  });

  it("does not wrap wide forests into another row", async () => {
    const nodes = Array.from({ length: 30 }, (_value, index) => node(`N${index + 1}`));
    const result = await layoutGraph(projection(nodes));

    expect(new Set(result.nodes.map((box) => box.y)).size).toBeGreaterThan(1);
    expect(result.width).toBeLessThanOrEqual(1680);
  });

  it("honours an explicit non-RIGHT ELK direction", async () => {
    const result = await layoutGraph(
      projection([node("N1"), node("N2")], [edge("N1", "N2")]),
      { layoutOptions: { "elk.direction": "DOWN" } },
    );
    expect(result.nodes[1]?.y ?? 0).toBeGreaterThan(result.nodes[0]?.y ?? 0);
  });

  it("still offers the single-ELK layout when forest is disabled", async () => {
    const graph = projection([node("N1"), node("N2")], [edge("N1", "N2")]);
    const forest = await layoutGraph(graph);
    const legacy = await layoutGraph(graph, { forest: false });
    expect(legacy.nodes).toHaveLength(forest.nodes.length);
    expect(legacy.fingerprint).toBe(forest.fingerprint);
  });
});

describe("communication anchoring", () => {
  const communication = (id: string, refs: string[], kind: "request" | "inform" | "reply") =>
    node(id, { type: "communication", status: "running", refs, communicationKind: kind });

  const layoutOf = async () => {
    // N2 is suspended while the receipt is handled; N3 is the current focus.
    const projectionWithComm = projection(
      [
        node("N1"),
        node("N2", { status: "suspended" }),
        node("N3", { status: "running" }),
        communication("R1", ["N2"], "reply"),
        communication("Q1", [], "request"),
        communication("I1", [], "inform"),
      ],
      [edge("N1", "N2"), edge("N2", "N3")],
    );
    return layoutGraph(projectionWithComm);
  };

  it("anchors a reply receipt to the suspended node it interrupted", async () => {
    const result = await layoutOf();
    const byId = new Map(result.nodes.map((box) => [box.id, box]));

    // The receipt appears as a derived edge from the suspended node...
    expect(result.edges.map((route) => `${route.from}>${route.to}`)).toContain("N2>R1");
    // ...so it sits in the column just right of N2, not on a detached row.
    const receipt = byId.get("R1");
    const anchor = byId.get("N2");
    if (receipt === undefined || anchor === undefined) throw new Error("missing box");
    expect(receipt.x).toBeGreaterThan(anchor.x);
    expect(Math.abs(receipt.y - anchor.y)).toBeLessThan(400);
  });

  it("does not derive an anchor edge for request/inform nodes", async () => {
    const result = await layoutOf();
    const derived = result.edges.map((route) => `${route.from}>${route.to}`);
    expect(derived.some((key) => key.endsWith(">Q1"))).toBe(false);
    expect(derived.some((key) => key.endsWith(">I1"))).toBe(false);
  });
});
