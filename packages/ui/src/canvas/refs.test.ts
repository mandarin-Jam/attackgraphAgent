import type { GraphNode, GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  collectChainRefs,
  findCommunicationCounterpart,
  nodePlainText,
  parseCanvasRef,
} from "./refs.js";

function node(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: "N1",
    type: "communication",
    status: "success",
    title: "子任务结论",
    lines: ["发现凭据"],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

function projection(chain: string, nodes: GraphNode[]): GraphProjection {
  return { chain, title: chain, agent: "composer", revision: 2, nodes, edges: [] };
}

describe("parseCanvasRef", () => {
  it("parses chain and node refs", () => {
    expect(parseCanvasRef("sub-1")).toEqual({ chain: "sub-1" });
    expect(parseCanvasRef("sub-1/N3")).toEqual({ chain: "sub-1", node: "N3" });
  });

  it("rejects malformed refs", () => {
    expect(parseCanvasRef("")).toBeNull();
    expect(parseCanvasRef("/N1")).toBeNull();
    expect(parseCanvasRef("bad chain")).toBeNull();
    expect(parseCanvasRef("a/b/c")).toBeNull();
  });
});

describe("collectChainRefs", () => {
  it("collects unique outgoing refs and skips archived nodes", () => {
    const refs = collectChainRefs([
      projection("composer", [
        node({ id: "N1", title: "通信", refs: ["sub-1/N3", "sub-1/N3", "sub-2"] }),
        node({ id: "N2", refs: ["ignored/N1"], archived: true }),
      ]),
      projection("sub-1", [node({ id: "N1", refs: ["composer"] })]),
    ]);

    expect(refs).toEqual([
      {
        from: "composer",
        ref: "sub-1/N3",
        target: "sub-1",
        node: "N3",
        sourceNode: "N1",
        sourceTitle: "通信",
      },
      {
        from: "composer",
        ref: "sub-2",
        target: "sub-2",
        sourceNode: "N1",
        sourceTitle: "通信",
      },
      {
        from: "sub-1",
        ref: "composer",
        target: "composer",
        sourceNode: "N1",
        sourceTitle: "子任务结论",
      },
    ]);
  });

  it("ignores invalid refs", () => {
    expect(collectChainRefs([projection("composer", [node({ refs: ["bad ref"] })])])).toEqual([]);
  });
});

describe("findCommunicationCounterpart", () => {
  it("finds the communication node that cites the source chain", () => {
    const target = projection("composer", [
      node({ id: "N1", refs: ["sub-1"] }),
      node({ id: "N2", refs: ["sub-2"] }),
      node({ id: "N3", refs: ["sub-1"] }),
    ]);

    expect(findCommunicationCounterpart(target, { chain: "sub-1", nodeId: "N5" })?.id).toBe("N3");
  });

  it("accepts a ref that names the source node and skips non-matches", () => {
    const target = projection("sub-1", [
      node({ id: "N1", refs: ["composer/N2"] }),
      node({ id: "N2", type: "fact", refs: [] }),
      node({ id: "N3", refs: ["composer/N1"] }),
      node({ id: "N4", refs: ["composer/N2"], archived: true }),
    ]);

    expect(findCommunicationCounterpart(target, { chain: "composer", nodeId: "N2" })?.id).toBe(
      "N1",
    );
    expect(findCommunicationCounterpart(target, { chain: "other", nodeId: "N2" })).toBeUndefined();
  });
});

describe("nodePlainText", () => {
  it("joins the title and detail lines", () => {
    expect(nodePlainText(node({ title: "标题", lines: ["第一行", "第二行"] }))).toBe(
      "标题\n第一行\n第二行",
    );
    expect(nodePlainText(node({ lines: [] }))).toBe("子任务结论");
  });
});
