import type { GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { EventLog } from "./event-log.js";
import { projectEvents } from "./projection.js";
import { frontierNodeIds, planSummary } from "./summary.js";

function projection(nodes: GraphProjection["nodes"], edges: GraphProjection["edges"] = []) {
  return {
    chain: "task",
    title: "task",
    agent: "claude",
    nodes,
    edges,
    revision: 0,
  } satisfies GraphProjection;
}

function node(
  id: string,
  overrides: Partial<GraphProjection["nodes"][number]> = {},
): GraphProjection["nodes"][number] {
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

describe("frontierNodeIds", () => {
  it("returns visible nodes without successors", () => {
    const graph = projection(
      [node("N1"), node("N2"), node("N3")],
      [{ from: "N1", to: "N2", kind: "success", label: "", style: "" }],
    );
    expect(frontierNodeIds(graph.nodes, graph.edges)).toEqual(["N2", "N3"]);
  });

  it("ignores archived nodes and edges into them", () => {
    const graph = projection(
      [node("N1"), node("N2", { archived: true })],
      [{ from: "N1", to: "N2", kind: "success", label: "", style: "" }],
    );
    expect(frontierNodeIds(graph.nodes, graph.edges)).toEqual(["N1"]);
  });

  it("returns every visible node when there are no edges", () => {
    const graph = projection([node("N1"), node("N2", { archived: true })]);
    expect(frontierNodeIds(graph.nodes, graph.edges)).toEqual(["N1"]);
  });
});

describe("planSummary", () => {
  it("emits a report node followed by frontier edges", () => {
    const graph = projection(
      [node("N1"), node("N2"), node("N3")],
      [{ from: "N1", to: "N2", kind: "success", label: "", style: "" }],
    );

    const plan = planSummary({
      projection: graph,
      title: "Task summary",
      lines: ["did the thing"],
      status: "partial",
    });

    expect(plan.summaryId).toBe("N4");
    expect(plan.targetNodeIds).toEqual(["N2", "N3"]);
    expect(plan.events).toEqual([
      {
        op: "node.add",
        data: {
          id: "N4",
          type: "report",
          status: "partial",
          title: "Task summary",
          lines: ["did the thing"],
        },
      },
      { op: "edge.add", data: { from: "N2", to: "N4", kind: "success" } },
      { op: "edge.add", data: { from: "N3", to: "N4", kind: "success" } },
    ]);
  });

  it("defaults status to success and lines to empty", () => {
    const plan = planSummary({
      projection: projection([node("N1")]),
      title: "Done",
    });

    expect(plan.events[0]).toEqual({
      op: "node.add",
      data: { id: "N2", type: "report", status: "success", title: "Done", lines: [] },
    });
  });

  it("connects an explicit node_ids subset instead of the frontier", () => {
    const graph = projection(
      [node("N1"), node("N2"), node("N3")],
      [{ from: "N1", to: "N2", kind: "success", label: "", style: "" }],
    );

    const plan = planSummary({
      projection: graph,
      title: "Summary",
      nodeIds: ["N1", "N1"],
    });

    expect(plan.targetNodeIds).toEqual(["N1"]);
  });

  it("rejects unknown node_ids", () => {
    expect(() =>
      planSummary({
        projection: projection([node("N1")]),
        title: "Summary",
        nodeIds: ["N9"],
      }),
    ).toThrowError(/unknown node/);
  });

  it("rejects an empty title", () => {
    expect(() => planSummary({ projection: projection([]), title: "" })).toThrowError(
      /too small|at least/i,
    );
  });

  it("rejects unsupported summary statuses", () => {
    expect(() =>
      planSummary({
        projection: projection([]),
        title: "Summary",
        // @ts-expect-error runtime guard for JS callers
        status: "running",
      }),
    ).toThrow();
  });

  it("creates only the report node for an empty graph", () => {
    const plan = planSummary({ projection: projection([]), title: "Empty" });
    expect(plan.summaryId).toBe("N1");
    expect(plan.events).toHaveLength(1);
  });

  it("does not mutate the projection", () => {
    const graph = projection([node("N1")]);
    const before = JSON.parse(JSON.stringify(graph));
    planSummary({ projection: graph, title: "Summary" });
    expect(graph).toEqual(before);
  });

  it("produces a batch that projects into a valid graph", () => {
    const graph = projection(
      [node("N1"), node("N2")],
      [{ from: "N1", to: "N2", kind: "success", label: "", style: "" }],
    );
    const plan = planSummary({ projection: graph, title: "Summary" });

    const log = new EventLog({ chain: "task", agent: "claude" });
    log.append([
      {
        op: "node.add",
        data: { id: "N1", type: "observation", status: "success", title: "one" },
      },
      {
        op: "node.add",
        data: { id: "N2", type: "observation", status: "success", title: "two" },
      },
      { op: "edge.add", data: { from: "N1", to: "N2", kind: "success" } },
    ]);
    log.append(plan.events);

    const replayed = projectEvents(log.getEvents());
    expect(replayed.nodes.at(-1)).toMatchObject({ id: "N3", type: "report", title: "Summary" });
    expect(replayed.edges).toContainEqual({
      from: "N2",
      to: "N3",
      kind: "success",
      label: "",
      style: "",
    });
  });
});
