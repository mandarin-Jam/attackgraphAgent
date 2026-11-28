import { EventLog, type NewEventInput, projectEvents } from "@attackgraph/core";
import type { GraphProjection } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import {
  createGraphTools,
  deriveClientEventIds,
  type GraphAppendOutcome,
  GraphToolService,
  type GraphToolStore,
  graphStatus,
} from "./graph-tools.js";

class MemoryStore implements GraphToolStore {
  readonly chain = "root";
  readonly agent = "tester";
  private readonly log = new EventLog({ chain: this.chain, agent: this.agent });

  projection(): GraphProjection {
    return projectEvents(this.log.getEvents(), { chain: this.chain, agent: this.agent });
  }

  async append(inputs: readonly NewEventInput[]): Promise<GraphAppendOutcome> {
    const result = this.log.append(inputs);
    return { revision: result.revision, duplicates: result.duplicates };
  }
}

function setup() {
  const store = new MemoryStore();
  return { store, service: new GraphToolService(store) };
}

describe("graph_add", () => {
  it("assigns ids and applies nodes plus edges in one revision", async () => {
    const { store, service } = setup();
    const result = await service.add({
      nodes: [
        { type: "action", status: "success", title: "扫描端口" },
        { type: "fact", status: "success", title: "发现 443" },
      ],
      edges: [{ from: "N1", to: "N2", }],
    });

    expect(result.ids).toEqual(["N1", "N2"]);
    expect(result.revision).toBe(3);
    const projection = store.projection();
    expect(projection.nodes.map((node) => node.title)).toEqual(["扫描端口", "发现 443"]);
    expect(projection.edges[0]).toMatchObject({ from: "N1", to: "N2", });
  });

  it("honors explicit ids and skips ids already in use", async () => {
    const { service } = setup();
    const first = await service.add({
      nodes: [{ id: "scan", type: "action", status: "success", title: "扫描" }],
    });
    const second = await service.add({
      nodes: [{ type: "action", status: "running", title: "利用" }],
    });

    expect(first.ids).toEqual(["scan"]);
    expect(second.ids).toEqual(["N1"]);
  });

  it("suspends an older running node when a new running node starts", async () => {
    const { store, service } = setup();
    await service.add({ nodes: [{ type: "intent", status: "running", title: "先看登录" }] });
    await service.add({ nodes: [{ type: "action", status: "running", title: "执行 curl" }] });

    const nodes = store.projection().nodes;
    expect(nodes.find((node) => node.id === "N1")?.status).toBe("suspended");
    expect(nodes.find((node) => node.id === "N2")?.status).toBe("running");
  });

  it("suspends the current focus when another node is resumed", async () => {
    const { store, service } = setup();
    await service.add({
      nodes: [
        { type: "intent", status: "success", title: "意图" },
        { type: "action", status: "running", title: "当前动作" },
      ],
    });
    await service.update({ id: "N1", status: "running" });

    const nodes = store.projection().nodes;
    expect(nodes.find((node) => node.id === "N1")?.status).toBe("running");
    expect(nodes.find((node) => node.id === "N2")?.status).toBe("suspended");
  });

  it("rejects multiple running nodes in one batch", async () => {
    const { service } = setup();
    await expect(
      service.add({
        nodes: [
          { type: "intent", status: "running", title: "A" },
          { type: "action", status: "running", title: "B" },
        ],
      }),
    ).rejects.toThrow(/只能创建一个 running/);
  });

  it("rejects a mismatched chain", async () => {
    const { service } = setup();
    await expect(
      service.add({ chain: "other", nodes: [{ type: "action", status: "success", title: "x" }] }),
    ).rejects.toThrow(/chain does not match/);
  });

  it("rejects refs on non-communication nodes", async () => {
    const { service } = setup();
    await expect(
      service.add({
        nodes: [{ type: "action", status: "success", title: "x", refs: ["other/N1"] }],
      }),
    ).rejects.toThrow(/refs are only allowed/);
  });

  it("is idempotent for a retried batch with the same client_event_id", async () => {
    const { store, service } = setup();
    const input: Parameters<GraphToolService["add"]>[0] = {
      nodes: [{ type: "action", status: "success", title: "扫描" }],
      edges: [],
      client_event_id: "evt-1",
    };
    const first = await service.add(input);
    const second = await service.add(input);

    expect(first.ids).toEqual(["N1"]);
    expect(first.revision).toBe(1);
    expect(second.duplicates).toBe(1);
    expect(second.revision).toBe(1);
    expect(store.projection().nodes).toHaveLength(1);
  });
});

describe("graph_update", () => {
  it("finishes a running node", async () => {
    const { store, service } = setup();
    await service.add({ nodes: [{ type: "action", status: "running", title: "利用" }] });
    const result = await service.update({ id: "N1", status: "success", lines: ["拿到 shell"] });

    expect(result).toMatchObject({ revision: 2, changed: true, duplicates: 0 });
    expect(store.projection().nodes[0]).toMatchObject({
      status: "success",
      lines: ["拿到 shell"],
    });
  });

  it("requires at least one changed field", async () => {
    const { service } = setup();
    await service.add({ nodes: [{ type: "action", status: "running", title: "利用" }] });
    await expect(service.update({ id: "N1" })).rejects.toThrow(/at least one field/);
  });

  it("refuses to edit operator-owned nodes", async () => {
    const { store, service } = setup();
    await store.append([
      {
        op: "node.add",
        data: { id: "U1", type: "note", status: "ready", title: "人工备注" },
      },
    ]);
    await expect(service.update({ id: "U1", status: "success" })).rejects.toThrow(/用户注释节点/);
  });
});

describe("operator id space", () => {
  it("rejects agent-chosen U* ids", async () => {
    const { service } = setup();
    await expect(
      service.add({ nodes: [{ id: "U2", type: "action", status: "success", title: "冒充" }] }),
    ).rejects.toThrow(/保留给用户/);
  });

  it("rejects agent-created note nodes", async () => {
    const { service } = setup();
    await expect(
      // Bypass the compile-time type to assert the runtime schema guard.
      service.add({ nodes: [{ type: "note" as never, status: "ready", title: "冒充注释" }] }),
    ).rejects.toThrow();
  });

  it("labels operator notes in graph_status hints", async () => {
    const { store, service } = setup();
    await store.append([
      {
        op: "node.add",
        data: { id: "U1", type: "note", status: "ready", title: "人工备注" },
      },
    ]);
    const status = service.status();
    expect(status.hints.join("\n")).toMatch(/操作者注释/);
    expect(status.recent[0]).toMatchObject({ id: "U1", type: "note" });
  });
});

describe("graph_summary", () => {
  it("creates a milestone summary node and connects the frontier", async () => {
    const { store, service } = setup();
    await service.add({
      nodes: [
        { type: "action", status: "success", title: "侦察" },
        { type: "fact", status: "success", title: "发现入口" },
      ],
      edges: [{ from: "N1", to: "N2" }],
    });
    const summary = await service.summary({ title: "任务完成", lines: ["已获取 flag"] });

    expect(summary.summary_id).toBe("N3");
    expect(summary.node_ids).toEqual(["N2"]);
    const projection = store.projection();
    expect(projection.nodes.at(-1)).toMatchObject({ id: "N3", type: "milestone" });
    expect(projection.edges).toContainEqual(expect.objectContaining({ from: "N2", to: "N3" }));
  });

  it("supports an explicit node subset", async () => {
    const { service } = setup();
    await service.add({
      nodes: [
        { type: "action", status: "success", title: "A" },
        { type: "action", status: "success", title: "B" },
      ],
    });
    const summary = await service.summary({ title: "总结", node_ids: ["N1"] });
    expect(summary.node_ids).toEqual(["N1"]);
  });
});

describe("graph_link", () => {
  it("creates a communication node carrying refs", async () => {
    const { store, service } = setup();
    const result = await service.link({
      title: "复用了扫描结果",
      refs: ["recon/N2"],
    });

    expect(result.id).toBe("N1");
    expect(store.projection().nodes[0]).toMatchObject({
      type: "communication",
      refs: ["recon/N2"],
    });
  });

  it("requires at least one reference", async () => {
    const { service } = setup();
    await expect(service.link({ title: "x", refs: [] })).rejects.toThrow();
  });
});

describe("graph_observe", () => {
  it("records a low-level observation without creating a node", async () => {
    const { store, service } = setup();
    const result = await service.observe({ kind: "http", summary: "200 OK on /admin" });
    expect(result.revision).toBe(1);
    expect(result.detections).toEqual([]);
    expect(store.projection().nodes).toHaveLength(0);
  });
});

describe("graph_status", () => {
  it("reports running, isolated nodes, summaries, refs, and hints", async () => {
    const { service } = setup();
    await service.add({
      nodes: [
        { type: "action", status: "running", title: "利用中" },
        { type: "fact", status: "success", title: "孤立证据" },
      ],
    });
    await service.link({ title: "引用", refs: ["other/N1"] });

    const status = service.status();
    expect(status.counts).toMatchObject({
      nodes: 3,
      edges: 0,
      running: 1,
      suspended: 0,
      milestones: 0,
    });
    expect(status.running.map((node) => node.id)).toEqual(["N1"]);
    expect(status.isolated).toHaveLength(3);
    expect(status.refs).toEqual([{ id: "N3", refs: ["other/N1"] }]);
    expect(status.hints.join("\n")).toContain("running");
    expect(status.hints.join("\n")).toContain("没有连线");
  });

  it("reports suspended nodes separately from running", async () => {
    const { service } = setup();
    const added = await service.add({
      nodes: [{ type: "action", status: "running", title: "执行中" }],
    });
    await service.update({ id: added.ids[0] ?? "N1", status: "suspended" });

    const status = service.status();
    expect(status.counts).toMatchObject({ running: 0, suspended: 1 });
    expect(status.suspended.map((node) => node.id)).toEqual(["N1"]);
    expect(status.hints.join("\n")).toContain("suspended");
  });

  it("stops hinting about summaries once a milestone exists", async () => {
    const { service } = setup();
    await service.add({
      nodes: [
        { type: "action", status: "success", title: "A" },
        { type: "action", status: "success", title: "B" },
        { type: "action", status: "success", title: "C" },
        { type: "action", status: "success", title: "D" },
      ],
    });
    await service.summary({ title: "完成" });
    expect(service.status().hints.some((hint) => hint.includes("里程碑"))).toBe(false);
  });

  it("computes status from a projection independently", () => {
    const projection: GraphProjection = {
      chain: "root",
      title: "root",
      agent: "a",
      revision: 2,
      nodes: [
        {
          id: "N1",
          type: "action",
          status: "success",
          title: "A",
          lines: [],
          refs: [],
          significance: null,
          archived: false,
        },
        {
          id: "N2",
          type: "action",
          status: "success",
          title: "B",
          lines: [],
          refs: [],
          significance: null,
          archived: false,
        },
      ],
      edges: [],
    };
    expect(graphStatus(projection).hints.join("\n")).toContain("没有连线");
  });
});

describe("tool registration", () => {
  it("exposes the six graph tools with unique names", () => {
    const tools = createGraphTools(new MemoryStore());
    expect(tools.map((entry) => entry.name).sort()).toEqual([
      "graph_add",
      "graph_link",
      "graph_observe",
      "graph_status",
      "graph_summary",
      "graph_update",
    ]);
  });

  it("derives unique per-event client ids", () => {
    expect(deriveClientEventIds("evt", 3)).toEqual(["evt", "evt#2", "evt#3"]);
    expect(deriveClientEventIds("evt", 0)).toEqual([]);
  });
});
