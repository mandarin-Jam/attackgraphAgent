import type { EventOp, GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { EventLog, parseEventLog } from "./event-log.js";
import { projectEvents, projectEventsTolerant } from "./projection.js";
import { detectionsToEvents, evaluateRules, parseRuleset, ruleScanText } from "./rules.js";
import { planSummary } from "./summary.js";
import { resolveTaskRefs, summarizeChains } from "./task-graph.js";

const TS = "2026-11-13T02:00:00.000Z";

function withClientIds(
  events: readonly { op: EventOp; data: unknown }[],
  prefix: string,
): { op: EventOp; data: unknown; client_event_id: string }[] {
  return events.map((event, index) => ({
    ...event,
    client_event_id: `${prefix}-${index + 1}`,
  }));
}

describe("golden: full task lifecycle", () => {
  function replayLifecycle(): EventLog {
    const log = new EventLog({ chain: "golden-task", agent: "claude-code", now: () => TS });

    log.append([
      { op: "chain.create", data: { title: "Golden task" } },
      {
        op: "node.add",
        data: {
          id: "N1",
          type: "observation",
          status: "success",
          title: "Banner grab",
          lines: ["SSH-2.0-OpenSSH_8.9"],
        },
      },
      {
        op: "node.add",
        data: {
          id: "N2",
          type: "exploit",
          status: "running",
          title: "SSH exploit",
          lines: ["attempting CVE-2024-6387"],
        },
      },
      {
        op: "edge.add",
        data: { from: "N1", to: "N2", kind: "ready", label: "leads to" },
      },
    ]);

    const beforeRules = projectEvents(log.getEvents());
    const ruleset = parseRuleset({
      version: 1,
      rules: [
        {
          id: "cve",
          match: "CVE-\\d{4}-\\d+",
          kind: "vulnerability",
          title: "{match} on {node}",
        },
      ],
    });
    const trigger = beforeRules.nodes.find((node) => node.id === "N2");
    if (trigger === undefined) throw new Error("fixture is missing N2");

    const detections = evaluateRules(ruleset, {
      text: ruleScanText(trigger.title, trigger.lines),
      nodeId: trigger.id,
    });
    log.append(
      withClientIds(
        detectionsToEvents(detections, {
          triggerNodeId: trigger.id,
          existingNodeIds: new Set(beforeRules.nodes.map((node) => node.id)),
        }),
        "rules",
      ),
    );

    log.append([
      { op: "node.update", data: { id: "N2", status: "success" } },
      { op: "observe", data: { kind: "tool.bash", summary: "exploit succeeded" } },
      { op: "node.archive", data: { id: "N1", reason: "documented in summary" } },
    ]);

    const beforeSummary = projectEvents(log.getEvents());
    const plan = planSummary({
      projection: beforeSummary,
      title: "Task complete",
      lines: ["root obtained"],
    });
    log.append(withClientIds(plan.events, "summary"));

    return log;
  }

  const expectedProjection: GraphProjection = {
    chain: "golden-task",
    title: "Golden task",
    agent: "claude-code",
    nodes: [
      {
        id: "N1",
        type: "observation",
        status: "success",
        title: "Banner grab",
        lines: ["SSH-2.0-OpenSSH_8.9"],
        refs: [],
        significance: null,
        archived: true,
      },
      {
        id: "N2",
        type: "exploit",
        status: "success",
        title: "SSH exploit",
        lines: ["attempting CVE-2024-6387"],
        refs: [],
        significance: null,
        archived: false,
      },
      {
        id: "MS1",
        type: "milestone",
        status: "success",
        title: "CVE-2024-6387 on N2",
        lines: [],
        refs: [],
        significance: {
          kind: "vulnerability",
          value: "CVE-2024-6387",
          rule_id: "cve",
        },
        archived: false,
      },
      {
        id: "N3",
        type: "report",
        status: "success",
        title: "Task complete",
        lines: ["root obtained"],
        refs: [],
        significance: null,
        archived: false,
      },
    ],
    edges: [
      { from: "N1", to: "N2", kind: "ready", label: "leads to", style: "" },
      { from: "N2", to: "MS1", kind: "success", label: "", style: "" },
      { from: "MS1", to: "N3", kind: "success", label: "", style: "" },
    ],
    revision: 11,
  };

  it("projects the expected graph", () => {
    expect(projectEvents(replayLifecycle().getEvents())).toEqual(expectedProjection);
  });

  it("round-trips through JSONL without changes", () => {
    const log = replayLifecycle();
    const jsonl = log.toJSONL();
    const parsed = parseEventLog(jsonl, { chain: "golden-task" });

    expect(parsed.warnings).toEqual([]);
    expect(parsed.events).toEqual(log.getEvents());
    expect(parsed.revision).toBe(11);
    expect(log.toJSONL()).toBe(jsonl);

    const rehydrated = EventLog.fromJSONL({
      chain: "golden-task",
      agent: "claude-code",
      text: jsonl,
      now: () => TS,
    });
    expect(rehydrated.warnings).toEqual([]);
    expect(rehydrated.log.revision).toBe(11);
    expect(projectEventsTolerant(rehydrated.log.getEvents())).toEqual({
      projection: expectedProjection,
      warnings: [],
    });
  });

  it("keeps a summary retry idempotent", () => {
    const log = new EventLog({ chain: "golden-task", agent: "claude-code", now: () => TS });
    log.append([
      {
        op: "node.add",
        data: { id: "N1", type: "observation", status: "success", title: "one" },
      },
    ]);

    const plan = planSummary({
      projection: projectEvents(log.getEvents()),
      title: "Summary",
    });
    const batch = withClientIds(plan.events, "retry");

    const first = log.append(batch);
    const second = log.append(batch);

    expect(first.revision).toBe(3);
    expect(second.revision).toBe(3);
    expect(second.duplicates).toBe(batch.length);
    expect(projectEvents(log.getEvents()).nodes.map((node) => node.id)).toEqual(["N1", "N2"]);
  });
});

describe("golden: cross-canvas refs and chain summaries", () => {
  function buildProjections(): GraphProjection[] {
    const first = new EventLog({ chain: "alpha", agent: "claude", now: () => TS });
    first.append([
      {
        op: "node.add",
        data: { id: "N1", type: "observation", status: "success", title: "host up" },
      },
    ]);

    const second = new EventLog({ chain: "beta", agent: "worker", now: () => TS });
    second.append([
      {
        op: "node.add",
        data: {
          id: "C1",
          type: "communication",
          status: "success",
          title: "handoff",
          refs: ["alpha", "alpha/N1", "missing", "alpha/N9"],
        },
      },
    ]);

    return [projectEvents(first.getEvents()), projectEvents(second.getEvents())];
  }

  it("resolves resolved and dangling refs in order", () => {
    const index = resolveTaskRefs(buildProjections());

    expect(index.chains).toEqual(["alpha", "beta"]);
    expect(index.refs.map((ref) => [ref.ref, ref.status])).toEqual([
      ["alpha", "resolved"],
      ["alpha/N1", "resolved"],
      ["missing", "dangling_chain"],
      ["alpha/N9", "dangling_node"],
    ]);
    expect(index.danglingRefs.map((ref) => ref.ref)).toEqual(["missing", "alpha/N9"]);
    expect(index.referencedBy).toEqual({
      alpha: [
        { chain: "beta", node: "C1", ref: "alpha" },
        { chain: "beta", node: "C1", ref: "alpha/N1" },
        { chain: "beta", node: "C1", ref: "alpha/N9" },
      ],
      missing: [{ chain: "beta", node: "C1", ref: "missing" }],
    });
  });

  it("summarizes each canvas independently", () => {
    expect(summarizeChains(buildProjections())).toEqual([
      {
        chain: "alpha",
        title: "alpha",
        agent: "claude",
        revision: 1,
        nodeCount: 1,
        archivedCount: 0,
        edgeCount: 0,
        summaryCount: 0,
        refCount: 0,
      },
      {
        chain: "beta",
        title: "beta",
        agent: "worker",
        revision: 1,
        nodeCount: 1,
        archivedCount: 0,
        edgeCount: 0,
        summaryCount: 0,
        refCount: 4,
      },
    ]);
  });
});

describe("golden: legacy workspace log", () => {
  it("replays a damaged v0.4 log with warnings", () => {
    const envelope = (seq: number, op: string, data: unknown) =>
      JSON.stringify({
        v: 1,
        seq,
        ts: TS,
        chain: "legacy",
        agent: "claude",
        op,
        client_event_id: null,
        data,
      });

    const text = [
      envelope(1, "chain.create", { title: "Legacy" }),
      envelope(2, "lane.add", { id: "recon" }),
      "{not json",
      envelope(4, "node.add", {
        type: "lead",
        status: "success",
        title: "legacy lead",
        lane: "recon",
      }),
      envelope(5, "node.add", { type: "info", status: "success", title: "new observation" }),
      envelope(6, "edge.add", { from: "N1", to: "N9", kind: "success" }),
    ].join("\n");

    const parsed = parseEventLog(`${text}\n`, { chain: "legacy" });

    expect(parsed.warnings.map((warning) => [warning.line, warning.code])).toEqual([
      [2, "legacy_op"],
      [3, "corrupt_line"],
    ]);
    expect(parsed.events.map((event) => event.seq)).toEqual([1, 4, 5, 6]);

    const { projection, warnings } = projectEventsTolerant(parsed.events, { chain: "legacy" });

    expect(projection.title).toBe("Legacy");
    expect(projection.nodes).toEqual([
      {
        id: "N1",
        type: "indicator",
        status: "success",
        title: "legacy lead",
        lines: [],
        refs: [],
        significance: null,
        archived: false,
      },
      {
        id: "N2",
        type: "observation",
        status: "success",
        title: "new observation",
        lines: [],
        refs: [],
        significance: null,
        archived: false,
      },
    ]);
    expect(projection.edges).toEqual([]);
    expect(projection.revision).toBe(6);
    expect(warnings).toEqual([expect.objectContaining({ seq: 6, code: "unknown_node" })]);
  });
});
