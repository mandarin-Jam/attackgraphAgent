import type { AttackgraphEvent } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { EventLog, parseEventLog } from "./event-log.js";
import { LEGACY_NODE_TYPES, normalizeLegacyEvent } from "./legacy.js";
import { projectEvents, projectEventsTolerant } from "./projection.js";

const TS = "2026-11-13T02:00:00.000Z";

function rawEvent(seq: number, op: string, data: unknown): Record<string, unknown> {
  return { v: 1, seq, ts: TS, chain: "task", agent: "claude", op, client_event_id: null, data };
}

function jsonl(...events: Record<string, unknown>[]): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

function event(seq: number, op: string, data: unknown): AttackgraphEvent {
  const parsed = parseEventLog(jsonl(rawEvent(seq, op, data)));
  const value = parsed.events[0];
  if (value === undefined) throw new Error("test event failed to parse");
  return value;
}

describe("legacy event normalization", () => {
  it("skips lane.* operations and keeps valid events", () => {
    const text = jsonl(
      rawEvent(1, "chain.create", {}),
      rawEvent(2, "lane.add", { id: "recon", title: "Recon" }),
      rawEvent(3, "lane.rename", { id: "recon", title: "Recon 2" }),
      rawEvent(4, "lane.pack", { id: "recon", nodes: ["N1"] }),
      rawEvent(5, "node.add", {
        type: "info",
        status: "success",
        title: "legacy node",
      }),
    );

    const { events, warnings, revision } = parseEventLog(text);

    expect(events).toHaveLength(2);
    expect(revision).toBe(5);
    expect(warnings.filter((warning) => warning.code === "legacy_op")).toHaveLength(3);
  });

  it("maps every legacy node type during replay", () => {
    for (const [legacy, current] of Object.entries(LEGACY_NODE_TYPES)) {
      const { events, warnings } = parseEventLog(
        jsonl(rawEvent(1, "node.add", { type: legacy, status: "success", title: "node" })),
      );

      expect(warnings).toEqual([]);
      expect(events[0]?.op === "node.add" && events[0].data.type).toBe(current);
    }
  });

  it("maps removed v1 node types during replay", () => {
    const removed = [
      ["indicator", "observation"],
      ["exploit", "action"],
      ["goal", "milestone"],
    ] as const;

    for (const [legacy, current] of removed) {
      const { events } = parseEventLog(
        jsonl(rawEvent(1, "node.add", { type: legacy, status: "success", title: "node" })),
      );
      expect(events[0]?.op === "node.add" && events[0].data.type).toBe(current);
    }
  });

  it("maps legacy types in node.update", () => {
    const { events } = parseEventLog(jsonl(rawEvent(1, "node.update", { id: "N1", type: "lead" })));
    expect(events[0]?.op === "node.update" && events[0].data.type).toBe("observation");
  });

  it("drops the removed lane field from node.add", () => {
    const { events, warnings } = parseEventLog(
      jsonl(
        rawEvent(1, "node.add", {
          type: "observation",
          status: "success",
          title: "node",
          lane: "recon",
        }),
      ),
    );

    expect(warnings).toEqual([]);
    expect(events[0]?.op === "node.add" && "lane" in events[0].data).toBe(false);
  });

  it("still reports genuinely unknown operations", () => {
    const { events, warnings } = parseEventLog(jsonl(rawEvent(1, "node.remove", { id: "N1" })));
    expect(events).toEqual([]);
    expect(warnings[0]?.code).toBe("unknown_op");
  });

  it("leaves modern events untouched", () => {
    const value = rawEvent(1, "node.add", {
      type: "observation",
      status: "success",
      title: "node",
    });
    expect(normalizeLegacyEvent(value)).toEqual(value);
  });
});

describe("projectEventsTolerant", () => {
  const n1 = () =>
    event(1, "node.add", { id: "N1", type: "observation", status: "success", title: "one" });
  const n2 = () =>
    event(2, "node.add", { id: "N2", type: "observation", status: "success", title: "two" });
  const nodes = () => [n1(), n2()];

  it("skips an edge with a missing endpoint", () => {
    const events = [
      n1(),
      event(2, "edge.add", { from: "N1", to: "N9", kind: "success" }),
      event(3, "node.add", { id: "N2", type: "observation", status: "success", title: "two" }),
    ];

    const { projection, warnings } = projectEventsTolerant(events);

    expect(projection.nodes.map((node) => node.id)).toEqual(["N1", "N2"]);
    expect(projection.edges).toEqual([]);
    expect(projection.revision).toBe(3);
    expect(warnings).toEqual([expect.objectContaining({ seq: 2, code: "unknown_node" })]);
  });

  it("skips duplicate node ids and keeps the first node", () => {
    const events = [
      n1(),
      event(2, "node.add", { id: "N1", type: "observation", status: "success", title: "dup" }),
    ];

    const { projection, warnings } = projectEventsTolerant(events);

    expect(projection.nodes).toHaveLength(1);
    expect(projection.nodes[0]?.title).toBe("one");
    expect(warnings[0]?.code).toBe("duplicate_node");
  });

  it("skips updates to unknown nodes", () => {
    const { projection, warnings } = projectEventsTolerant([
      n1(),
      event(2, "node.update", { id: "N9", status: "fail" }),
    ]);

    expect(projection.nodes).toHaveLength(1);
    expect(warnings[0]?.code).toBe("unknown_node");
  });

  it("skips foreign-chain events with a warning", () => {
    const other = new EventLog({ chain: "other", agent: "claude", now: () => TS });
    other.append([
      { op: "node.add", data: { type: "observation", status: "success", title: "x" } },
    ]);

    const { projection, warnings } = projectEventsTolerant([...nodes(), ...other.getEvents()], {
      chain: "task",
    });

    expect(projection.nodes).toHaveLength(2);
    expect(warnings[0]?.code).toBe("chain_mismatch");
  });

  it("returns no warnings for a clean log", () => {
    const { projection, warnings } = projectEventsTolerant(nodes());
    expect(warnings).toEqual([]);
    expect(projection).toEqual(projectEvents(nodes()));
  });

  it("keeps strict replay strict", () => {
    expect(() =>
      projectEvents([n1(), event(2, "edge.add", { from: "N1", to: "N9", kind: "success" })]),
    ).toThrowError(/unknown to node/);
  });
});
