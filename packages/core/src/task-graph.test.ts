import { AttackgraphError, type GraphNode, type GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { resolveTaskRefs, summarizeChains } from "./task-graph.js";

function node(overrides: Partial<GraphNode> & Pick<GraphNode, "id">): GraphNode {
  return {
    id: overrides.id,
    type: overrides.type ?? "observation",
    status: overrides.status ?? "success",
    title: overrides.title ?? overrides.id,
    lines: overrides.lines ?? [],
    refs: overrides.refs ?? [],
    significance: overrides.significance ?? null,
    archived: overrides.archived ?? false,
  };
}

function projection(chain: string, nodes: GraphNode[] = []): GraphProjection {
  return {
    chain,
    title: chain,
    agent: "claude-code",
    revision: nodes.length,
    nodes,
    edges: [],
  };
}

function communication(id: string, refs: string[], archived = false): GraphNode {
  return node({ id, type: "communication", refs, archived });
}

describe("resolveTaskRefs", () => {
  it("resolves refs to a chain and to a chain/node", () => {
    const index = resolveTaskRefs([
      projection("root", [communication("C1", ["sub-1", "sub-1/FLAG"])]),
      projection("sub-1", [node({ id: "FLAG", type: "milestone" })]),
    ]);

    expect(index.refs).toHaveLength(2);
    expect(index.refs.map((ref) => ref.status)).toEqual(["resolved", "resolved"]);
    expect(index.refs[1]?.target).toEqual({ chain: "sub-1", node: "FLAG" });
    expect(index.danglingRefs).toEqual([]);
  });

  it("marks missing chains and missing nodes as dangling", () => {
    const index = resolveTaskRefs([
      projection("root", [communication("C1", ["missing-chain", "sub-1/NOPE"])]),
      projection("sub-1"),
    ]);

    expect(index.danglingRefs.map((ref) => [ref.ref, ref.status])).toEqual([
      ["missing-chain", "dangling_chain"],
      ["sub-1/NOPE", "dangling_node"],
    ]);
  });

  it("flags archived targets without calling them dangling", () => {
    const index = resolveTaskRefs([
      projection("root", [communication("C1", ["sub-1/OLD"])]),
      projection("sub-1", [node({ id: "OLD", archived: true })]),
    ]);

    expect(index.refs[0]?.status).toBe("resolved");
    expect(index.refs[0]?.targetArchived).toBe(true);
  });

  it("builds the reverse index per target chain", () => {
    const index = resolveTaskRefs([
      projection("root", [communication("C1", ["sub-1", "sub-2/TWO"])]),
      projection("sub-1"),
      projection("sub-2", [node({ id: "TWO" })]),
    ]);

    expect(index.referencedBy["sub-1"]).toEqual([{ chain: "root", node: "C1", ref: "sub-1" }]);
    expect(index.referencedBy["sub-2"]).toEqual([{ chain: "root", node: "C1", ref: "sub-2/TWO" }]);
  });

  it("treats each Task independently; unknown chains are dangling", () => {
    const index = resolveTaskRefs([projection("root", [communication("C1", ["other-task"])])]);

    expect(index.chains).toEqual(["root"]);
    expect(index.danglingRefs[0]?.ref).toBe("other-task");
  });

  it("rejects duplicate chains", () => {
    expect(() => resolveTaskRefs([projection("root"), projection("root")])).toThrow(
      AttackgraphError,
    );
  });

  it("rejects refs on non-communication nodes", () => {
    expect(() =>
      resolveTaskRefs([projection("root", [node({ id: "N1", refs: ["sub-1"] })])]),
    ).toThrow(AttackgraphError);
  });

  it("rejects malformed refs", () => {
    expect(() => resolveTaskRefs([projection("root", [communication("C1", ["bad ref"])])])).toThrow(
      AttackgraphError,
    );
  });

  it("rejects more than the ref limit", () => {
    const refs = Array.from({ length: 9 }, (_, index) => `chain-${index}`);
    expect(() => resolveTaskRefs([projection("root", [communication("C1", refs)])])).toThrow(
      AttackgraphError,
    );
  });
});

describe("summarizeChains", () => {
  it("reports counts for the canvas list", () => {
    const root = projection("root", [
      communication("C1", ["sub-1"]),
      node({ id: "R1", type: "report" }),
      node({ id: "OLD", archived: true }),
    ]);
    root.edges.push({ from: "C1", to: "R1", kind: "success", label: "", style: "" });

    const [summary] = summarizeChains([root]);

    expect(summary).toMatchObject({
      chain: "root",
      nodeCount: 3,
      archivedCount: 1,
      edgeCount: 1,
      summaryCount: 1,
      refCount: 1,
    });
  });
});
