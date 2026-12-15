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
  it("auto-assigns type-prefixed ids and honors explicit ids", () => {
    const projection = project([
      { op: "node.add", data: { type: "fact", status: "success", title: "one" } },
      { op: "node.add", data: { type: "fact", status: "success", title: "two" } },
      { op: "node.add", data: { id: "V9", type: "fact", status: "ready", title: "host" } },
    ]);

    expect(projection.nodes.map((node) => node.id)).toEqual(["F1", "F2", "V9"]);
    expect(projection.nodes.every((node) => node.archived)).toBe(false);
    expect(projection.nodes.every((node) => node.significance === null)).toBe(true);
  });

  it("inserts after the requested node", () => {
    const projection = project([
      { op: "node.add", data: { id: "A", type: "fact", status: "success", title: "a" } },
      { op: "node.add", data: { id: "B", type: "fact", status: "success", title: "b" } },
      {
        op: "node.add",
        data: {
          id: "C",
          type: "fact",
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
        { op: "node.add", data: { id: "A", type: "fact", status: "success", title: "a" } },
        { op: "node.add", data: { id: "A", type: "fact", status: "success", title: "b" } },
      ]),
    ).toThrow(AttackgraphError);
  });

  it("applies status-only node.update patches", () => {
    const projection = project([
      {
        op: "node.add",
        data: { id: "N1", type: "action", status: "running", title: "nmap", lines: ["start"] },
      },
      {
        op: "node.update",
        data: { id: "N1", status: "success" },
      },
    ]);

    expect(projection.nodes[0]).toMatchObject({
      id: "N1",
      status: "success",
      title: "nmap",
      // title/lines 是创建时的不变量，不随 update 改变。
      lines: ["start"],
    });
  });

  it("rejects append_lines on node.update", () => {
    expect(() =>
      project([
        { op: "node.add", data: { id: "N1", type: "action", status: "running", title: "nmap", lines: ["start"] } },
        { op: "node.update", data: { id: "N1", append_lines: ["80 端口开放"] } },
      ]),
    ).toThrowError(/Unrecognized key/);
  });

  it("rejects node.update that tries to change title, lines or refs", () => {
    for (const patch of [{ title: "late" }, { lines: ["late"] }, { refs: ["other/N1"] }]) {
      expect(() =>
        project([
          { op: "node.add", data: { id: "N1", type: "action", status: "running", title: "nmap" } },
          { op: "node.update", data: { id: "N1", status: "success", ...patch } },
        ]),
      ).toThrowError(/Unrecognized key/);
    }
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
        { op: "node.update", data: { id: "N1", type: "fact" } },
      ]),
    ).toThrow(AttackgraphError);
  });

  it("archives idempotently and keeps the node in the projection", () => {
    const projection = project([
      { op: "node.add", data: { id: "N1", type: "fact", status: "success", title: "a" } },
      { op: "node.archive", data: { id: "N1" } },
      { op: "node.archive", data: { id: "N1" } },
    ]);

    expect(projection.nodes).toHaveLength(1);
    expect(projection.nodes[0]?.archived).toBe(true);
  });
});

describe("edge projection", () => {
  it("adds edges and ignores duplicate endpoint pairs", () => {
    const projection = project([
      { op: "node.add", data: { id: "A", type: "action", status: "success", title: "a" } },
      { op: "node.add", data: { id: "B", type: "fact", status: "success", title: "b" } },
      { op: "edge.add", data: { from: "A", to: "B" } },
      { op: "edge.add", data: { from: "A", to: "B" } },
    ]);

    expect(projection.edges).toHaveLength(1);
    expect(projection.edges[0]).toMatchObject({ from: "A", to: "B" });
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

    expect(projection.nodes.map((node) => node.id)).toEqual(["M1", "M2"]);
    expect(projection.nodes[0]?.type).toBe("milestone");
    expect(projection.nodes[0]?.significance).toEqual({
      kind: "flag",
      value: "POCTF{a}",
      rule_id: "flag",
    });
  });

  it("uses M ids and evidence lines for non-flag milestones", () => {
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
      id: "M1",
      status: "success",
      lines: ["uid=0(root) gid=0(root)"],
    });
  });
});

describe("observe", () => {
  it("does not create nodes but advances the revision", () => {
    const projection = project([
      { op: "observe", data: { kind: "tool.bash", summary: "noise" } },
      { op: "node.add", data: { id: "N1", type: "fact", status: "success", title: "a" } },
    ]);

    expect(projection.nodes).toHaveLength(1);
    expect(projection.revision).toBe(2);
  });
});
