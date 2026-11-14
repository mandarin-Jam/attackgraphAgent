import { describe, expect, it } from "vitest";
import { EVENT_OPS, EventSchema, SummaryInputSchema } from "./events.js";

const base = {
  v: 1,
  seq: 1,
  ts: "2026-11-13T02:00:00Z",
  chain: "levitation",
  agent: "claude-code",
};

describe("event envelope", () => {
  it("covers exactly the seven frozen ops", () => {
    expect(EVENT_OPS).toHaveLength(7);
  });

  it("defaults client_event_id to null", () => {
    const event = EventSchema.parse({
      ...base,
      op: "chain.create",
      data: { title: "Levitation" },
    });

    expect(event.client_event_id).toBeNull();
  });

  it("rejects unknown ops", () => {
    expect(EventSchema.safeParse({ ...base, op: "lane.add", data: {} }).success).toBe(false);
  });

  it("rejects unknown envelope fields", () => {
    expect(
      EventSchema.safeParse({
        ...base,
        op: "observe",
        data: { kind: "tool.bash", summary: "ok" },
        extra: true,
      }).success,
    ).toBe(false);
  });
});

describe("event payloads", () => {
  it("parses node.add and applies defaults", () => {
    const event = EventSchema.parse({
      ...base,
      op: "node.add",
      data: { id: "V1", type: "observation", status: "success", title: "GET /" },
    });

    if (event.op !== "node.add") throw new Error("expected node.add");
    expect(event.data.lines).toEqual([]);
    expect(event.data.refs).toEqual([]);
  });

  it("rejects refs on non-communication node.add", () => {
    const result = EventSchema.safeParse({
      ...base,
      op: "node.add",
      data: {
        type: "observation",
        status: "ready",
        title: "线索",
        refs: ["other-chain"],
      },
    });

    expect(result.success).toBe(false);
  });

  it("parses milestone.add with significance", () => {
    const event = EventSchema.parse({
      ...base,
      op: "milestone.add",
      data: {
        title: "FLAG: POCTF{abc}",
        significance: { kind: "flag", value: "POCTF{abc}", rule_id: "flag" },
      },
    });

    if (event.op !== "milestone.add") throw new Error("expected milestone.add");
    expect(event.data.status).toBe("success");
    expect(event.data.significance.rule_id).toBe("flag");
  });

  it("rejects overlong observe summaries", () => {
    const result = EventSchema.safeParse({
      ...base,
      op: "observe",
      data: { kind: "tool.bash", summary: "x".repeat(4097) },
    });

    expect(result.success).toBe(false);
  });

  it("parses edge.add with defaults", () => {
    const event = EventSchema.parse({
      ...base,
      op: "edge.add",
      data: { from: "N1", to: "N2" },
    });

    if (event.op !== "edge.add") throw new Error("expected edge.add");
    expect(event.data.kind).toBe("success");
  });
});

describe("summary input", () => {
  it("defaults status to success", () => {
    const summary = SummaryInputSchema.parse({ title: "完成外部评估" });
    expect(summary.status).toBe("success");
  });
});
