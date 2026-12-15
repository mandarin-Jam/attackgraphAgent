import { describe, expect, it } from "vitest";
import {
  EdgeAddSchema,
  GraphProjectionSchema,
  NodeAddInputSchema,
  NodeAddSchema,
  NodeUpdateSchema,
} from "./graph.js";

describe("node.add", () => {
  it("defaults lines and refs", () => {
    const parsed = NodeAddSchema.parse({
      type: "fact",
      status: "success",
      title: "GET /",
    });

    expect(parsed.lines).toEqual([]);
    expect(parsed.refs).toEqual([]);
  });

  it("stores a server-stamped message binding but never lets the agent set one", () => {
    const parsed = NodeAddSchema.parse({
      type: "fact",
      status: "success",
      title: "GET /",
      context: { messageId: "msg-1" },
    });
    expect(parsed.context).toEqual({ messageId: "msg-1" });

    expect(
      NodeAddInputSchema.safeParse({
        type: "fact",
        status: "success",
        title: "GET /",
        context: { messageId: "msg-1" },
      }).success,
    ).toBe(false);
  });

  it("requires a non-empty title", () => {
    expect(NodeAddSchema.safeParse({ type: "fact", status: "ready", title: "" }).success).toBe(
      false,
    );
    expect(
      NodeAddSchema.safeParse({ type: "fact", status: "ready", title: "  结论一句话  " }).success,
    ).toBe(true);
  });

  it("accepts suspicion nodes", () => {
    const parsed = NodeAddSchema.safeParse({
      type: "suspicion",
      status: "ready",
      title: "管理后台可能存在越权",
    });
    expect(parsed.success).toBe(true);
  });

  it("allows refs only on communication nodes", () => {
    const parsed = NodeAddSchema.safeParse({
      type: "communication",
      status: "success",
      title: "带引用的节点",
      refs: ["sub-1/C1"],
    });
    expect(parsed.success).toBe(true);

    for (const type of [
      "intent",
      "verification",
      "fact",
      "action",
      "suspicion",
      "milestone",
    ] as const) {
      const malformed = NodeAddSchema.safeParse({
        type,
        status: "success",
        title: "普通节点",
        refs: ["sub-1"],
      });
      expect(malformed.success, type).toBe(false);
    }
  });
});

describe("node.update", () => {
  it("requires status", () => {
    expect(NodeUpdateSchema.safeParse({ id: "N1" }).success).toBe(false);
    expect(NodeUpdateSchema.safeParse({ id: "N1", status: "success" }).success).toBe(true);
  });

  it("rejects content and type changes", () => {
    expect(NodeUpdateSchema.safeParse({ id: "N1", type: "fact" }).success).toBe(false);
    expect(NodeUpdateSchema.safeParse({ id: "N1", title: "renamed" }).success).toBe(false);
  });
});

describe("edge.add", () => {
  it("defaults kind and style", () => {
    const parsed = EdgeAddSchema.parse({ from: "N1", to: "N2" });
    expect(parsed).toEqual({ from: "N1", to: "N2", kind: "success", style: "" });
  });
});

describe("projection", () => {
  it("parses a complete canvas", () => {
    const projection = GraphProjectionSchema.parse({
      chain: "levitation",
      title: "Levitation",
      agent: "claude-code",
      revision: 3,
      nodes: [
        {
          id: "N1",
          type: "fact",
          status: "success",
          title: "GET /",
          lines: ["LSSF Session Portal"],
          refs: [],
          significance: null,
          archived: false,
        },
      ],
      edges: [],
    });

    expect(projection.nodes[0]?.id).toBe("N1");
  });
});
