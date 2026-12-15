import { AttackgraphError, type GraphNode, type GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { resolveTaskRefs, summarizeChains } from "./task-graph.js";

function node(overrides: Partial<GraphNode> & Pick<GraphNode, "id">): GraphNode {
  return {
    id: overrides.id,
    type: overrides.type ?? "fact",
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
  it("resolves refs between communication nodes", () => {
    const index = resolveTaskRefs([
      projection("composer", [communication("C1", ["task-1", "task-1/C2"])]),
      projection("task-1", [communication("C2", ["composer/C1"])]),
    ]);
    expect(index.refs.map((ref) => ref.status)).toEqual(["resolved", "resolved", "resolved"]);
    expect(index.refs[1]?.target).toEqual({ chain: "task-1", node: "C2" });
    expect(index.danglingRefs).toEqual([]);
  });

  it("marks missing chains and missing nodes as dangling", () => {
    const index = resolveTaskRefs([
      projection("composer", [communication("C1", ["missing-chain", "task-1/NOPE"])]),
      projection("task-1"),
    ]);

    expect(index.danglingRefs.map((ref) => [ref.ref, ref.status])).toEqual([
      ["missing-chain", "dangling_chain"],
      ["task-1/NOPE", "dangling_node"],
    ]);
  });

  it("rejects refs to non-communication nodes", () => {
    expect(() =>
      resolveTaskRefs([
        projection("composer", [communication("C1", ["task-1/FLAG"])]),
        projection("task-1", [node({ id: "FLAG", type: "milestone" })]),
      ]),
    ).toThrow(/communication node/);
  });

  it("rejects refs that stay on the same chain", () => {
    expect(() =>
      resolveTaskRefs([
        projection("composer", [communication("C1", ["composer/C2"]), communication("C2", [])]),
      ]),
    ).toThrow(AttackgraphError);
  });

  it("rejects archived communication targets", () => {
    expect(() =>
      resolveTaskRefs([
        projection("composer", [communication("C1", ["task-1/C2"])]),
        projection("task-1", [communication("C2", [], true)]),
      ]),
    ).toThrow(AttackgraphError);
  });

  it("builds the reverse index per target chain", () => {
    const index = resolveTaskRefs([
      projection("composer", [communication("C1", ["task-1", "task-2/C3"])]),
      projection("task-1", [communication("C2", [])]),
      projection("task-2", [communication("C3", [])]),
    ]);

    expect(index.referencedBy["task-1"]).toEqual([
      { chain: "composer", node: "C1", ref: "task-1" },
    ]);
    expect(index.referencedBy["task-2"]).toEqual([
      { chain: "composer", node: "C1", ref: "task-2/C3" },
    ]);
  });

  it("treats each Task independently; unknown chains are dangling", () => {
    const index = resolveTaskRefs([projection("composer", [communication("C1", ["other-task"])])]);

    expect(index.chains).toEqual(["composer"]);
    expect(index.danglingRefs[0]?.ref).toBe("other-task");
  });

  it("rejects duplicate chains", () => {
    expect(() => resolveTaskRefs([projection("composer"), projection("composer")])).toThrow(
      AttackgraphError,
    );
  });

  it("rejects refs on non-communication nodes", () => {
    expect(() =>
      resolveTaskRefs([projection("composer", [node({ id: "N1", refs: ["task-1"] })])]),
    ).toThrow(AttackgraphError);
  });

  it("rejects malformed refs", () => {
    expect(() =>
      resolveTaskRefs([projection("composer", [communication("C1", ["bad ref"])])]),
    ).toThrow(AttackgraphError);
  });

  it("rejects more than the ref limit", () => {
    const refs = Array.from({ length: 9 }, (_, index) => `chain-${index}`);
    expect(() => resolveTaskRefs([projection("composer", [communication("C1", refs)])])).toThrow(
      AttackgraphError,
    );
  });
});

describe("summarizeChains", () => {
  it("reports counts for the canvas list", () => {
    const composer = projection("composer", [
      communication("C1", ["task-1"]),
      node({ id: "R1", type: "milestone" }),
      node({ id: "OLD", archived: true }),
    ]);
    composer.edges.push({ from: "C1", to: "R1", kind: "success", style: "" });

    const [summary] = summarizeChains([composer]);

    expect(summary).toMatchObject({
      chain: "composer",
      nodeCount: 3,
      archivedCount: 1,
      edgeCount: 1,
      summaryCount: 1,
      refCount: 1,
    });
  });
});
