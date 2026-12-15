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
  currentMessage?: () => Promise<{ messageId: string } | undefined>;
  readonly chain = "composer";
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
  it("binds created nodes to the producing chat message", async () => {
    const store = new MemoryStore();
    store.currentMessage = async () => ({ messageId: "msg-1" });
    const service = new GraphToolService(store);
    await service.add({ nodes: [{ type: "action", status: "running", title: "探测" }] });
    expect(store.projection().nodes[0]?.context).toEqual({ messageId: "msg-1" });
  });

  it("assigns ids and applies nodes plus edges in one revision", async () => {
    const { store, service } = setup();
    const result = await service.add({
      nodes: [
        { type: "action", status: "success", title: "扫描端口" },
        { type: "fact", status: "success", title: "发现 443" },
      ],
      edges: [{ from: "A1", to: "F1" }],
    });

    expect(result.ids).toEqual(["A1", "F1"]);
    expect(result.revision).toBe(3);
    const projection = store.projection();
    expect(projection.nodes.map((node) => node.title)).toEqual(["扫描端口", "发现 443"]);
    expect(projection.edges[0]).toMatchObject({ from: "A1", to: "F1" });
  });

  it("assigns ids per type and continues the per-type counter", async () => {
    const { service } = setup();
    const first = await service.add({
      nodes: [{ type: "action", status: "success", title: "扫描" }],
    });
    const second = await service.add({
      nodes: [{ type: "action", status: "running", title: "利用" }],
    });

    expect(first.ids).toEqual(["A1"]);
    expect(second.ids).toEqual(["A2"]);
  });

  it("ignores a model-supplied id and always assigns its own", async () => {
    const { service } = setup();
    const result = await service
      .add({
        // 旧提示词可能仍让模型带 id；服务端必须以 400 拒绝而不是悄悄接受。
        nodes: [{ id: "scan", type: "action", status: "success", title: "扫描" } as never],
      })
      .catch((error: unknown) => error);

    expect(result).toBeInstanceOf(Error);
  });

  it("suspends an older running node when a new running node starts", async () => {
    const { store, service } = setup();
    await service.add({
      nodes: [{ type: "intent", status: "running", title: "先看登录" }],
    });
    await service.add({
      nodes: [{ type: "action", status: "running", title: "执行 curl" }],
    });

    const nodes = store.projection().nodes;
    expect(nodes.find((node) => node.id === "I1")?.status).toBe("suspended");
    expect(nodes.find((node) => node.id === "A1")?.status).toBe("running");
  });

  it("suspends the current focus when another node is resumed", async () => {
    const { store, service } = setup();
    await service.add({
      nodes: [
        { type: "intent", status: "success", title: "意图" },
        { type: "action", status: "running", title: "当前动作" },
      ],
    });
    await service.update({ id: "I1", status: "running" });

    const nodes = store.projection().nodes;
    expect(nodes.find((node) => node.id === "I1")?.status).toBe("running");
    expect(nodes.find((node) => node.id === "A1")?.status).toBe("suspended");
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
      service.add({
        chain: "other",
        nodes: [{ type: "action", status: "success", title: "x" }],
      }),
    ).rejects.toThrow(/chain does not match/);
  });

  it("rejects refs on types that do not allow them (e.g. action)", async () => {
    const { service } = setup();
    await expect(
      service.add({
        nodes: [{ type: "action", status: "success", title: "x", refs: ["other/N1"] }],
      }),
    ).rejects.toThrow(/refs are only allowed/);
  });

  it("rejects refs on non-communication nodes", async () => {
    const { service } = setup();
    await expect(
      service.add({ nodes: [{ type: "intent", status: "success", title: "探测 TLS", refs: ["other/N1"] }] }),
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

    expect(first.ids).toEqual(["A1"]);
    expect(first.revision).toBe(1);
    expect(second.duplicates).toBe(1);
    expect(second.revision).toBe(1);
    expect(store.projection().nodes).toHaveLength(1);
  });
});

describe("graph_update", () => {
  it("finishes a running node without changing its immutable content", async () => {
    const { store, service } = setup();
    await service.add({
      nodes: [{ type: "action", status: "running", title: "利用" }],
    });
    const result = await service.update({ id: "A1", status: "success" });

    expect(result).toMatchObject({ revision: 2, changed: true, duplicates: 0 });
    expect(store.projection().nodes[0]).toMatchObject({
      status: "success",
      title: "利用",
    });
  });

  it("rejects title and content edits; new content must be a new node", async () => {
    const { service } = setup();
    await service.add({
      nodes: [{ type: "action", status: "running", title: "nmap", lines: ["开始扫描"] }],
    });
    await expect(service.update({ id: "A1", status: "success", title: "nmap 完成" } as never)).rejects.toThrow();
    await expect(service.update({ id: "A1", status: "success", append_lines: ["发现 80 端口"] } as never)).rejects.toThrow();

    const added = await service.add({
      nodes: [{ type: "fact", status: "success", title: "发现 80 端口" }],
      edges: [{ from: "A1", to: "F1" }],
    });
    expect(added.ids).toEqual(["F1"]);
  });

  it("warns when a summary closes the task with an open goal", async () => {
    const { service } = setup();
    await service.add({
      nodes: [
        { type: "intent", status: "running", title: "拿到 10 个 flag（当前 6）" },
        { type: "fact", status: "success", title: "已拿 6 个 flag" },
      ],
      edges: [{ from: "I1", to: "F1" }],
    });
    await service.summary({ title: "阶段总结", status: "partial" });

    const hints = service.status().hints.join("\n");
    expect(hints).toContain("仍有未收尾的目标节点");
    expect(hints).toContain("改用 partial 并保留 running");
  });

  it("requires status", async () => {
    const { service } = setup();
    await service.add({
      nodes: [{ type: "action", status: "running", title: "利用" }],
    });
    await expect(service.update({ id: "A1" } as never)).rejects.toThrow();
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
      edges: [{ from: "A1", to: "F1" }],
    });
    const summary = await service.summary({ title: "任务完成", lines: ["已获取 flag"] });

    expect(summary.summary_id).toBe("M1");
    expect(summary.node_ids).toEqual(["F1"]);
    const projection = store.projection();
    expect(projection.nodes.at(-1)).toMatchObject({ id: "M1", type: "milestone" });
    expect(projection.edges).toContainEqual(expect.objectContaining({ from: "F1", to: "M1" }));
  });

  it("supports an explicit node subset", async () => {
    const { service } = setup();
    await service.add({
      nodes: [
        { type: "action", status: "success", title: "A" },
        { type: "action", status: "success", title: "B" },
      ],
    });
    const summary = await service.summary({ title: "总结", node_ids: ["A1"] });
    expect(summary.node_ids).toEqual(["A1"]);
  });
});

describe("graph_link", () => {
  it("creates a communication node carrying refs", async () => {
    const { store, service } = setup();
    const result = await service.link({
      title: "复用了扫描结果",
      refs: ["recon/N2"],
    });

    expect(result.id).toBe("C1");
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
    const result = await service.observe({ kind: "http", summary: "GET / 返回 200" });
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
    expect(status.running.map((node) => node.id)).toEqual(["A1"]);
    expect(status.isolated).toHaveLength(3);
    expect(status.refs).toEqual([{ id: "C1", refs: ["other/N1"] }]);
    expect(status.hints.join("\n")).toContain("running");
    expect(status.hints.join("\n")).toContain("没有连线");
  });

  it("reports suspended nodes separately from running", async () => {
    const { service } = setup();
    const added = await service.add({
      nodes: [{ type: "action", status: "running", title: "执行中" }],
    });
    await service.update({ id: added.ids[0] ?? "A1", status: "suspended" });

    const status = service.status();
    expect(status.counts).toMatchObject({ running: 0, suspended: 1 });
    expect(status.suspended.map((node) => node.id)).toEqual(["A1"]);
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
      chain: "composer",
      title: "composer",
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
