import { AttackgraphError } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { EventLog, type NewEventInput } from "./event-log.js";
import { emptyProjection, projectEvents } from "./projection.js";

const NOW = "2026-11-13T02:00:00.000Z";

function project(inputs: readonly NewEventInput[], chain = "levitation") {
  const log = new EventLog({ chain, agent: "claude-code", now: () => NOW });
  log.append(inputs);
  return projectEvents(log.getEvents());
}

describe("chain metadata", () => {
  it("applies chain.create title and agent", () => {
    const projection = project([
      { op: "chain.create", data: { title: "Levitation", agent: "claude-code" } },
    ]);

    expect(projection).toMatchObject({
      chain: "levitation",
      title: "Levitation",
      agent: "claude-code",
      revision: 1,
    });
  });

  it("defaults title and agent when no chain.create exists", () => {
    const projection = project([
      { op: "observe", data: { kind: "tool.bash", summary: "ls" }, agent: "worker-1" },
    ]);

    expect(projection.title).toBe("levitation");
    expect(projection.agent).toBe("worker-1");
  });

  it("requires a chain for an empty log", () => {
    expect(() => projectEvents([])).toThrow(AttackgraphError);
    expect(emptyProjection("levitation").nodes).toEqual([]);
  });

  it("rejects mixed-chain event lists", () => {
    const log = new EventLog({ chain: "a", agent: "x", now: () => NOW });
    log.append([{ op: "observe", data: { kind: "tool.bash", summary: "ok" } }]);

    const other = new EventLog({ chain: "b", agent: "x", now: () => NOW });
    other.append([{ op: "observe", data: { kind: "tool.bash", summary: "ok" } }]);

    expect(() => projectEvents([...log.getEvents(), ...other.getEvents()])).toThrow(
      AttackgraphError,
    );
  });
});

describe("node projection", () => {
  it("auto-assigns N1, N2 and honors explicit ids", () => {
    const projection = project([
      { op: "node.add", data: { type: "observation", status: "success", title: "one" } },
      { op: "node.add", data: { type: "observation", status: "success", title: "two" } },
      { op: "node.add", data: { id: "V9", type: "asset", status: "ready", title: "host" } },
    ]);

    expect(projection.nodes.map((node) => node.id)).toEqual(["N1", "N2", "V9"]);
    expect(projection.nodes.every((node) => node.archived)).toBe(false);
    expect(projection.nodes.every((node) => node.significance === null)).toBe(true);
  });

  it("inserts after the requested node", () => {
    const projection = project([
      { op: "node.add", data: { id: "A", type: "observation", status: "success", title: "a" } },
      { op: "node.add", data: { id: "B", type: "observation", status: "success", title: "b" } },
      {
        op: "node.add",
        data: {
          id: "C",
          type: "observation",
          status: "success",
          title: "c",
          after: "A",
        },
      },
    ]);

    expect(projection.nodes.map((node) => node.id)).toEqual(["A", "C", "B"]);
  });

  it("rejects duplicate node ids", () => {
    expect(() =>
      project([
        { op: "node.add", data: { id: "A", type: "observation", status: "success", title: "a" } },
        { op: "node.add", data: { id: "A", type: "observation", status: "success", title: "b" } },
      ]),
    ).toThrow(AttackgraphError);
  });

  it("applies node.update patches", () => {
    const projection = project([
      {
        op: "node.add",
        data: { id: "N1", type: "action", status: "running", title: "nmap", lines: ["start"] },
      },
      {
        op: "node.update",
        data: { id: "N1", status: "success", title: "nmap 完成", lines: ["22/tcp open"] },
      },
    ]);

    expect(projection.nodes[0]).toMatchObject({
      id: "N1",
      status: "success",
      title: "nmap 完成",
      lines: ["22/tcp open"],
    });
  });

  it("rejects updates to unknown nodes", () => {
    expect(() =>
      project([{ op: "node.update", data: { id: "missing", status: "success" } }]),
    ).toThrow(AttackgraphError);
  });

  it("keeps refs only on communication nodes", () => {
    expect(() =>
      project([
        {
          op: "node.add",
          data: {
            type: "communication",
            status: "success",
            title: "引用子任务",
            refs: ["sub-1/FLAG"],
          },
        },
        { op: "node.update", data: { id: "N1", type: "asset" } },
      ]),
    ).toThrow(AttackgraphError);
  });

  it("archives idempotently and keeps the node in the projection", () => {
    const projection = project([
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "a" } },
      { op: "node.archive", data: { id: "N1" } },
      { op: "node.archive", data: { id: "N1" } },
    ]);

    expect(projection.nodes).toHaveLength(1);
    expect(projection.nodes[0]?.archived).toBe(true);
  });
});

describe("operator node projection", () => {
  it("keeps operator notes as a dedicated type across updates", () => {
    const projection = project([
      {
        op: "node.add",
        data: {
          id: "U1",
          type: "note",
          status: "ready",
          title: "待验证假设",
          anchor: "N1",
        },
      },
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "扫描" } },
      {
        op: "node.update",
        data: { id: "U1", status: "success", lines: ["已验证"], refs: ["N1"] },
      },
    ]);

    expect(projection.nodes[0]).toMatchObject({
      id: "U1",
      type: "note",
      status: "success",
      lines: ["已验证"],
      refs: ["N1"],
      anchor: "N1",
    });
    expect(projection.nodes[1]).not.toHaveProperty("type", "note");
  });
});

describe("edge projection", () => {
  it("adds edges and ignores duplicate endpoint pairs", () => {
    const projection = project([
      { op: "node.add", data: { id: "A", type: "action", status: "success", title: "a" } },
      { op: "node.add", data: { id: "B", type: "observation", status: "success", title: "b" } },
      { op: "edge.add", data: { from: "A", to: "B", label: "导致" } },
      { op: "edge.add", data: { from: "A", to: "B", label: "重复" } },
    ]);

    expect(projection.edges).toHaveLength(1);
    expect(projection.edges[0]).toMatchObject({ from: "A", to: "B", label: "导致" });
  });

  it("rejects edges whose endpoints do not exist", () => {
    expect(() => project([{ op: "edge.add", data: { from: "A", to: "B" } }])).toThrow(
      AttackgraphError,
    );
  });
});

describe("milestone projection", () => {
  it("auto-ids flags and derives significance", () => {
    const projection = project([
      {
        op: "milestone.add",
        data: {
          title: "FLAG: POCTF{a}",
          significance: { kind: "flag", value: "POCTF{a}", rule_id: "flag" },
        },
      },
      {
        op: "milestone.add",
        data: {
          title: "FLAG: POCTF{b}",
          significance: { kind: "flag", value: "POCTF{b}", rule_id: "flag" },
        },
      },
    ]);

    expect(projection.nodes.map((node) => node.id)).toEqual(["FLAG", "FLAG2"]);
    expect(projection.nodes[0]?.type).toBe("milestone");
    expect(projection.nodes[0]?.significance).toEqual({
      kind: "flag",
      value: "POCTF{a}",
      rule_id: "flag",
    });
  });

  it("uses MS ids and evidence lines for non-flag milestones", () => {
    const projection = project([
      {
        op: "milestone.add",
        data: {
          title: "root shell",
          status: "success",
          significance: { kind: "root", value: "uid=0(root)" },
          evidence: "uid=0(root) gid=0(root)",
        },
      },
    ]);

    expect(projection.nodes[0]).toMatchObject({
      id: "MS1",
      status: "success",
      lines: ["uid=0(root) gid=0(root)"],
    });
  });
});

describe("observe", () => {
  it("does not create nodes but advances the revision", () => {
    const projection = project([
      { op: "observe", data: { kind: "tool.bash", summary: "noise" } },
      { op: "node.add", data: { id: "N1", type: "observation", status: "success", title: "a" } },
    ]);

    expect(projection.nodes).toHaveLength(1);
    expect(projection.revision).toBe(2);
  });
});
