import type { GraphEdge, GraphNode, GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { isLargeStructuralChange, layoutIncremental, seedNodePositions } from "./incremental.js";
import { layoutGraph, structuralFingerprint } from "./layout.js";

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

function projection(nodes: GraphNode[], edges: GraphEdge[] = [], revision = 1): GraphProjection {
  return {
    chain: "task",
    title: "task",
    agent: "claude",
    nodes,
    edges,
    revision,
  };
}

describe("structuralFingerprint", () => {
  it("ignores status and text changes", () => {
    const first = projection([node("N1")]);
    const second = projection([node("N1", { status: "fail", title: "changed", lines: ["new"] })]);

    expect(structuralFingerprint(second)).toBe(structuralFingerprint(first));
  });

  it("changes when nodes, types, or edges change", () => {
    const base = structuralFingerprint(projection([node("N1")]));

    expect(structuralFingerprint(projection([node("N1"), node("N2")]))).not.toBe(base);
    expect(structuralFingerprint(projection([node("N1", { type: "exploit" })]))).not.toBe(base);
    expect(
      structuralFingerprint(projection([node("N1"), node("N2")], [edge("N1", "N2")])),
    ).not.toBe(base);
  });

  it("ignores archived nodes", () => {
    const first = projection([node("N1")]);
    const second = projection([node("N1"), node("N2", { archived: true })]);
    expect(structuralFingerprint(second)).toBe(structuralFingerprint(first));
  });
});

describe("seedNodePositions", () => {
  const previous = {
    chain: "task",
    revision: 1,
    fingerprint: "old",
    width: 1000,
    height: 500,
    nodes: [
      { id: "N1", x: 0, y: 40, width: 220, height: 80 },
      { id: "N2", x: 340, y: 40, width: 220, height: 80 },
    ],
    edges: [],
  };

  it("places a new successor to the right of a known predecessor", () => {
    const positions = seedNodePositions(
      projection([node("N1"), node("N2"), node("N3")], [edge("N1", "N3")]),
      previous,
    );

    expect(positions.get("N3")).toEqual({ x: 0 + 220 + 120, y: 40 });
  });

  it("places a new predecessor to the left of a known successor", () => {
    const positions = seedNodePositions(
      projection([node("N0"), node("N1")], [edge("N0", "N1")]),
      previous,
    );

    expect(positions.get("N0")).toEqual({ x: Math.max(0, 0 - 120 - 220), y: 40 });
  });

  it("does not seed known or archived nodes", () => {
    const positions = seedNodePositions(
      projection([node("N1"), node("N9", { archived: true })]),
      previous,
    );
    expect(positions.size).toBe(0);
  });
});

describe("isLargeStructuralChange", () => {
  it("is false for a small addition", async () => {
    const previous = await layoutGraph(projection([node("N1"), node("N2")], [edge("N1", "N2")]));
    expect(
      isLargeStructuralChange(
        previous,
        projection([node("N1"), node("N2"), node("N3")], [edge("N1", "N2")]),
      ),
    ).toBe(false);
  });

  it("is true when most elements changed", async () => {
    const base = Array.from({ length: 6 }, (_value, index) => node(`N${index + 1}`));
    const previous = await layoutGraph(projection(base));

    const replacement = Array.from({ length: 6 }, (_value, index) => node(`M${index + 1}`));
    expect(isLargeStructuralChange(previous, projection(replacement))).toBe(true);
  });
});

describe("layoutIncremental", () => {
  it("reuses coordinates when the structure is unchanged", async () => {
    const first = projection([node("N1"), node("N2")], [edge("N1", "N2")], 3);
    const previous = await layoutGraph(first);

    const renamed = projection(
      [node("N1", { title: "renamed", status: "fail" }), node("N2")],
      [edge("N1", "N2")],
      4,
    );

    const result = await layoutIncremental(renamed, previous);

    expect(result.strategy).toBe("cached");
    expect(result.layout.revision).toBe(4);
    expect(result.layout.nodes).toEqual(previous.nodes);
  });

  it("does a full layout without a previous result", async () => {
    const result = await layoutIncremental(projection([node("N1")]), null);
    expect(result.strategy).toBe("full");
    expect(result.layout.nodes).toHaveLength(1);
  });

  it("lays out an added node incrementally and keeps old nodes in place", async () => {
    const base = projection([node("N1"), node("N2")], [edge("N1", "N2")], 1);
    const previous = await layoutGraph(base);
    const oldPositions = new Map(previous.nodes.map((box) => [box.id, box]));

    const extended = projection(
      [node("N1"), node("N2"), node("N3")],
      [edge("N1", "N2"), edge("N2", "N3")],
      2,
    );
    const result = await layoutIncremental(extended, previous);

    expect(result.strategy).toBe("incremental");
    expect(result.layout.nodes.map((box) => box.id)).toEqual(["N1", "N2", "N3"]);

    const n1 = result.layout.nodes.find((box) => box.id === "N1");
    const n2 = result.layout.nodes.find((box) => box.id === "N2");
    expect(n1?.x).toBe(oldPositions.get("N1")?.x);
    expect(n2?.x).toBe(oldPositions.get("N2")?.x);

    const n3 = result.layout.nodes.find((box) => box.id === "N3");
    expect(n3?.x).toBeGreaterThan(n2?.x ?? 0);
  });
});
