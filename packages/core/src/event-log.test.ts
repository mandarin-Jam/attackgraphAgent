import { AttackgraphError } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { EventLog, parseEventLog, serializeEvent } from "./event-log.js";

const NOW = "2026-11-13T02:00:00.000Z";

function makeLog(): EventLog {
  return new EventLog({ chain: "levitation", agent: "claude-code", now: () => NOW });
}

function observe(summary = "GET / -> 200") {
  return { op: "observe" as const, data: { kind: "tool.bash", summary } };
}

describe("EventLog append", () => {
  it("assigns monotonic seq and returns the revision", () => {
    const log = makeLog();
    const first = log.append([observe("one")]);
    const second = log.append([observe("two"), observe("three")]);

    expect(first.revision).toBe(1);
    expect(first.applied[0]?.seq).toBe(1);
    expect(second.revision).toBe(3);
    expect(second.applied.map((event) => event.seq)).toEqual([2, 3]);
    expect(log.revision).toBe(3);
  });

  it("uses the default agent and the injected clock", () => {
    const log = makeLog();
    const { applied } = log.append([observe()]);

    expect(applied[0]?.agent).toBe("claude-code");
    expect(applied[0]?.ts).toBe(NOW);
    expect(applied[0]?.client_event_id).toBeNull();
  });

  it("allows per-event agent attribution", () => {
    const log = makeLog();
    const { applied } = log.append([{ ...observe(), agent: "worker-1" }]);
    expect(applied[0]?.agent).toBe("worker-1");
  });

  it("skips duplicate client_event_id values across and within batches", () => {
    const log = makeLog();
    log.append([{ ...observe("one"), client_event_id: "e1" }]);

    const withinBatch = log.append([
      { ...observe("two"), client_event_id: "e2" },
      { ...observe("three"), client_event_id: "e2" },
    ]);
    expect(withinBatch.duplicates).toBe(1);
    expect(withinBatch.revision).toBe(2);

    const repeated = log.append([{ ...observe("again"), client_event_id: "e1" }]);
    expect(repeated.duplicates).toBe(1);
    expect(repeated.revision).toBe(2);
  });

  it("rejects a batch atomically when any event is invalid", () => {
    const log = makeLog();
    log.append([observe("baseline")]);

    expect(() =>
      log.append([observe("valid"), { op: "observe", data: { kind: "tool.bash" } }]),
    ).toThrow(AttackgraphError);

    expect(log.revision).toBe(1);
    expect(log.getEvents()).toHaveLength(1);
  });

  it("wraps validation failures with the offending op", () => {
    const log = makeLog();

    try {
      log.append([{ op: "node.add", data: { type: "observation" } }]);
      throw new Error("expected append to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(AttackgraphError);
      expect((error as AttackgraphError).code).toBe("VALIDATION_ERROR");
      expect((error as AttackgraphError).details).toMatchObject({ op: "node.add" });
    }
  });

  it("returns an empty result for an empty batch", () => {
    const log = makeLog();
    const result = log.append([]);
    expect(result).toEqual({ revision: 0, applied: [], duplicates: 0 });
  });
});

describe("JSONL serialization", () => {
  it("serializes envelope keys in a fixed order", () => {
    const log = makeLog();
    log.append([observe()]);
    const event = log.getEvents()[0];

    if (event === undefined) throw new Error("expected an event");
    const line = serializeEvent(event);

    expect(line).toBe(
      `{"v":1,"seq":1,"ts":"${NOW}","chain":"levitation","agent":"claude-code","op":"observe","client_event_id":null,"data":{"kind":"tool.bash","summary":"GET / -> 200"}}`,
    );
  });

  it("writes one line per event with a trailing newline", () => {
    const log = makeLog();
    log.append([observe("one"), observe("two")]);

    const jsonl = log.toJSONL();
    expect(jsonl.endsWith("\n")).toBe(true);
    expect(jsonl.trimEnd().split("\n")).toHaveLength(2);
  });

  it("round-trips through parseEventLog", () => {
    const log = makeLog();
    log.append([observe("one"), observe("two")]);
    const parsed = parseEventLog(log.toJSONL(), { chain: "levitation" });

    expect(parsed.warnings).toEqual([]);
    expect(parsed.revision).toBe(2);
    expect(parsed.events.map((event) => event.seq)).toEqual([1, 2]);
  });
});

describe("event log replay tolerance", () => {
  it("skips blank lines without warnings", () => {
    const parsed = parseEventLog("\n\n");
    expect(parsed).toEqual({ events: [], warnings: [], revision: 0 });
  });

  it("reports corrupt lines and keeps parsing", () => {
    const log = makeLog();
    log.append([observe()]);
    const text = `{not json}\n${log.toJSONL()}`;
    const parsed = parseEventLog(text);

    expect(parsed.events).toHaveLength(1);
    expect(parsed.warnings.map((warning) => warning.code)).toEqual(["corrupt_line"]);
    expect(parsed.warnings[0]?.line).toBe(1);
  });

  it("skips unknown ops with a warning", () => {
    const parsed = parseEventLog(
      '{"v":1,"seq":1,"ts":"2026-11-13T02:00:00Z","chain":"a","agent":"x","op":"node.remove","client_event_id":null,"data":{}}',
    );

    expect(parsed.events).toEqual([]);
    expect(parsed.warnings[0]?.code).toBe("unknown_op");
  });

  it("skips invalid events with a field-level message", () => {
    const parsed = parseEventLog(
      '{"v":1,"seq":1,"ts":"2026-11-13T02:00:00Z","chain":"a","agent":"x","op":"observe","client_event_id":null,"data":{}}',
    );

    expect(parsed.events).toEqual([]);
    expect(parsed.warnings[0]?.code).toBe("invalid_event");
    expect(parsed.warnings[0]?.message ?? "").toContain("data");
  });

  it("skips events from another chain", () => {
    const log = makeLog();
    log.append([observe()]);
    const parsed = parseEventLog(log.toJSONL(), { chain: "other" });

    expect(parsed.events).toEqual([]);
    expect(parsed.warnings[0]?.code).toBe("chain_mismatch");
  });

  it("sorts out-of-order events and reports it", () => {
    const log = makeLog();
    log.append([observe("one"), observe("two")]);
    const lines = log.toJSONL().trimEnd().split("\n");
    const parsed = parseEventLog([lines[1], lines[0]].join("\n"));

    expect(parsed.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(parsed.warnings.some((warning) => warning.code === "out_of_order")).toBe(true);
  });

  it("drops duplicate seq values", () => {
    const log = makeLog();
    log.append([observe("one")]);
    const line = log.toJSONL().trimEnd();
    const parsed = parseEventLog(`${line}\n${line}`);

    expect(parsed.events).toHaveLength(1);
    expect(parsed.warnings.some((warning) => warning.code === "duplicate_seq")).toBe(true);
  });
});

describe("EventLog.fromJSONL", () => {
  it("rehydrates the log and preserves the revision", () => {
    const original = makeLog();
    original.append([observe("one"), observe("two")]);

    const { log, warnings } = EventLog.fromJSONL({
      chain: "levitation",
      agent: "claude-code",
      text: original.toJSONL(),
      now: () => NOW,
    });

    expect(warnings).toEqual([]);
    expect(log.revision).toBe(2);
    expect(log.getEvents()).toEqual([...original.getEvents()]);

    const appended = log.append([observe("three")]);
    expect(appended.applied[0]?.seq).toBe(3);
  });

  it("rejects pre-existing events from another chain", () => {
    const log = makeLog();
    log.append([observe()]);

    expect(
      () =>
        new EventLog({
          chain: "other",
          agent: "claude-code",
          events: log.getEvents(),
        }),
    ).toThrow(AttackgraphError);
  });
});
