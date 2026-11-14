import { describe, expect, it } from "vitest";
import {
  EdgeAddSchema,
  GraphProjectionSchema,
  NodeAddSchema,
  NodeUpdateSchema,
  StoredNodeAddSchema,
  UserNodeAddSchema,
  UserNodeUpdateSchema,
} from "./graph.js";

describe("node.add", () => {
  it("defaults lines and refs", () => {
    const parsed = NodeAddSchema.parse({
      type: "observation",
      status: "success",
      title: "GET /",
    });

    expect(parsed.lines).toEqual([]);
    expect(parsed.refs).toEqual([]);
  });

  it("allows refs on communication nodes only", () => {
    const communication = NodeAddSchema.safeParse({
      type: "communication",
      status: "success",
      title: "用了子任务的凭证",
      refs: ["sub-1/FLAG"],
    });
    expect(communication.success).toBe(true);

    const observation = NodeAddSchema.safeParse({
      type: "observation",
      status: "success",
      title: "普通观测",
      refs: ["sub-1"],
    });
    expect(observation.success).toBe(false);
  });
});

describe("node.update", () => {
  it("requires at least one mutable field", () => {
    expect(NodeUpdateSchema.safeParse({ id: "N1" }).success).toBe(false);
    expect(NodeUpdateSchema.safeParse({ id: "N1", status: "success" }).success).toBe(true);
  });

  it("rejects refs when the target type is explicitly non-communication", () => {
    expect(
      NodeUpdateSchema.safeParse({
        id: "N1",
        type: "asset",
        refs: ["other-chain"],
      }).success,
    ).toBe(false);
  });
});

describe("operator nodes", () => {
  it("reserves the note type for stored events, not Agent adds", () => {
    const input = { type: "note", status: "success", title: "人工备注" };
    expect(NodeAddSchema.safeParse(input).success).toBe(false);
    expect(StoredNodeAddSchema.parse(input).type).toBe("note");
  });

  it("allows bindings only on stored note events", () => {
    const note = StoredNodeAddSchema.parse({
      type: "note",
      status: "ready",
      title: "人工备注",
      anchor: "N1",
    });
    expect(note).toMatchObject({ anchor: "N1", refs: [] });

    expect(
      StoredNodeAddSchema.safeParse({
        type: "note",
        status: "ready",
        title: "人工备注",
        anchor: "N1",
        refs: ["N2"],
      }).success,
    ).toBe(false);

    expect(
      StoredNodeAddSchema.safeParse({
        type: "observation",
        status: "success",
        title: "普通节点",
        anchor: "N1",
      }).success,
    ).toBe(false);
  });

  it("accepts an anchor with content", () => {
    expect(UserNodeAddSchema.parse({ anchor: "N1" })).toEqual({
      anchor: "N1",
      lines: [],
    });
    expect(UserNodeAddSchema.parse({ anchor: "N1", lines: ["检查 /admin"] })).toEqual({
      anchor: "N1",
      lines: ["检查 /admin"],
    });
    expect(UserNodeAddSchema.safeParse({ lines: ["无绑定"] }).success).toBe(false);
    expect(UserNodeAddSchema.safeParse({ anchor: "N1", type: "exploit" }).success).toBe(false);
    expect(UserNodeAddSchema.safeParse({ anchor: "N1", title: "多余标题" }).success).toBe(false);
    expect(UserNodeAddSchema.safeParse({ anchor: "N1", status: "success" }).success).toBe(false);
    expect(UserNodeAddSchema.safeParse({ anchor: "N1", refs: ["N2"] }).success).toBe(false);
  });

  it("requires at least one change when updating an operator node", () => {
    expect(UserNodeUpdateSchema.safeParse({}).success).toBe(false);
    expect(UserNodeUpdateSchema.safeParse({ lines: ["新内容"] }).success).toBe(true);
    expect(UserNodeUpdateSchema.safeParse({ refs: ["N2"] }).success).toBe(false);
    expect(UserNodeUpdateSchema.safeParse({ title: "新标题" }).success).toBe(false);
  });
});

describe("edge.add", () => {
  it("defaults kind, label, and style", () => {
    const parsed = EdgeAddSchema.parse({ from: "N1", to: "N2" });
    expect(parsed).toEqual({ from: "N1", to: "N2", kind: "success", label: "", style: "" });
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
          type: "observation",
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
