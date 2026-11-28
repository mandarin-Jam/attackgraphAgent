import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type NewEventInput, projectEvents } from "@attackgraph/core";
import type { GraphProjection } from "@attackgraph/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentMessageBus,
  AgentPresence,
  COMMUNICATE_TOOL,
  createCommunicationTool,
  createMessageDeliveryFilter,
} from "./communication.js";
import { type GraphAppendOutcome, type GraphToolStore, GraphToolService } from "./graph-tools.js";

class MemoryStore implements GraphToolStore {
  readonly chain: string;
  readonly agent: string;
  private readonly log: EventLog;

  constructor(chain = "root", agent = "root") {
    this.chain = chain;
    this.agent = agent;
    this.log = new EventLog({ chain, agent });
  }

  projection(): GraphProjection {
    return projectEvents(this.log.getEvents(), { chain: this.chain, agent: this.agent });
  }

  async append(inputs: readonly NewEventInput[]): Promise<GraphAppendOutcome> {
    const result = this.log.append(inputs);
    return { revision: result.revision, duplicates: result.duplicates };
  }
}

type InvokableTool = {
  invoke: (context: unknown, input: string) => Promise<unknown>;
};

const root = {
  id: "root",
  name: "root",
  chain: "root",
  role: "root" as const,
};
const sub = {
  id: "sub-1",
  name: "recon",
  chain: "root.recon",
  role: "subagent" as const,
};

let dir: string | undefined;

afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("AgentMessageBus", () => {
  it("persists send/consume records and delivers only pending messages", async () => {
    dir = await mkdtemp(join(tmpdir(), "attackgraph-messages-"));
    const path = join(dir, "agent-messages.jsonl");
    const bus = new AgentMessageBus({ path });

    const first = await bus.send({
      from: root,
      to: { id: "sub-1", name: "recon", chain: "root.recon" },
      intent: "delegate",
      content: "检查登录",
      refs: ["root"],
    });
    const second = await bus.send({
      from: root,
      to: { id: "sub-1", name: "recon", chain: "root.recon" },
      intent: "inform",
      content: "补充 Cookie 信息",
    });

    const fresh = new AgentMessageBus({ path });
    expect((await fresh.pendingFor({ id: "sub-1", chain: "root.recon" })).map((m) => m.id)).toEqual(
      [first.id, second.id],
    );
    await fresh.consume([first.id]);
    expect((await fresh.pendingFor({ id: "sub-1", chain: "root.recon" })).map((m) => m.id)).toEqual(
      [second.id],
    );
    expect(await readFile(path, "utf8")).toContain("consume");
  });

  it("does not echo a sender's own message back and supports root orphan fallback", async () => {
    const bus = new AgentMessageBus();
    await bus.send({
      from: { id: "user-proxy", name: "用户通信代理", chain: "", role: "user-proxy" },
      to: { id: "sub-1", name: "recon", chain: "root.recon" },
      intent: "inform",
      content: "给子 agent",
    });

    expect(await bus.pendingFor({ id: "root", chain: "root" })).toEqual([]);
    expect(
      await bus.pendingFor(
        { id: "root", chain: "root" },
        { includeOrphans: true, activeChain: () => true },
      ),
    ).toEqual([]);
    expect(
      await bus.pendingFor(
        { id: "root", chain: "root" },
        { includeOrphans: true, activeChain: () => false },
      ),
    ).toHaveLength(1);
  });
});

describe("communicate", () => {
  it("records a sender node and a recipient receipt for agent messages", async () => {
    const bus = new AgentMessageBus();
    const presence = new AgentPresence();
    const rootStore = new MemoryStore("root");
    const subStore = new MemoryStore("root.recon", "recon");
    presence.register(root);
    presence.register(sub);

    const tool = createCommunicationTool({
      bus,
      sender: sub,
      store: subStore,
      presence,
      idFactory: () => "m1",
    }) as unknown as InvokableTool;
    const result = JSON.parse(
      (await tool.invoke(
        {},
        JSON.stringify({ target: "root", intent: "delegate", message: "需要 SQLi 复核" }),
      )) as string,
    ) as { message_id: string; sender_node: string };
    expect(result).toMatchObject({ message_id: "m1", sender_node: "N1" });
    expect(subStore.projection().nodes[0]).toMatchObject({
      type: "communication",
      refs: ["root"],
    });

    const filter = createMessageDeliveryFilter({
      bus,
      agentId: "root",
      chain: "root",
      store: rootStore,
    });
    const output = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    expect(output.instructions).toContain("待处理通信（1）");
    expect(output.instructions).toContain("需要 SQLi 复核");
    expect(rootStore.projection().nodes[0]).toMatchObject({
      type: "communication",
      title: "通信回执：recon",
      refs: ["root.recon"],
    });
    expect(await bus.pendingFor({ id: "root", chain: "root" })).toEqual([]);
  });

  it("clips long message lines to the graph line limit", async () => {
    const bus = new AgentMessageBus();
    const presence = new AgentPresence();
    const rootStore = new MemoryStore("root");
    const subStore = new MemoryStore("root.recon", "recon");
    presence.register(root);
    presence.register(sub);

    const tool = createCommunicationTool({
      bus,
      sender: root,
      store: rootStore,
      presence,
      idFactory: () => "m-long",
    }) as unknown as InvokableTool;
    await tool.invoke(
      {},
      JSON.stringify({ target: "recon", intent: "inform", message: "x".repeat(8000) }),
    );

    for (const line of rootStore.projection().nodes[0]?.lines ?? []) {
      expect(line.length).toBeLessThanOrEqual(2000);
    }

    const filter = createMessageDeliveryFilter({
      bus,
      agentId: "recon",
      chain: "root.recon",
      store: subStore,
    });
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    for (const line of subStore.projection().nodes[0]?.lines ?? []) {
      expect(line.length).toBeLessThanOrEqual(2000);
    }
  });

  it("lets the user proxy send without drawing and creates one receipt-free node", async () => {
    const bus = new AgentMessageBus();
    const rootStore = new MemoryStore("root");
    const sent: string[] = [];
    const tool = createCommunicationTool({
      bus,
      sender: { id: "user-proxy", name: "用户通信代理", chain: "", role: "user-proxy" },
      fixedTarget: { id: "root", name: "root", chain: "root" },
      defaultRefs: ["root/U1"],
      onSent: (message) => sent.push(message.id),
      idFactory: () => "p1",
    }) as unknown as InvokableTool;

    const result = JSON.parse(
      (await tool.invoke(
        {},
        JSON.stringify({ intent: "delegate", message: "优先检查 JWT" }),
      )) as string,
    ) as Record<string, unknown>;
    expect(result).toEqual({
      message_id: "p1",
      target: { id: "root", name: "root", chain: "root" },
    });
    expect(sent).toEqual(["p1"]);

    const filter = createMessageDeliveryFilter({
      bus,
      agentId: "root",
      chain: "root",
      store: rootStore,
    });
    const output = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    const nodes = rootStore.projection().nodes;
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      type: "communication",
      title: "来自用户代理",
      refs: ["root/U1"],
    });
    expect(nodes[0]?.lines).toContain("来源：用户注释（单向引用，无回执）");
    expect(nodes[0]?.status).toBe("running");
    expect(output.instructions).toContain("不要创建回执");
    expect(output.instructions).toContain("最高优先级");
    expect(output.instructions).toContain("target: user-proxy");
    expect(output.instructions).toContain("来源引用：root/U1");
  });

  it("suspends the current focus while handling communication and resumes it", async () => {
    const bus = new AgentMessageBus();
    const store = new MemoryStore("root");
    await new GraphToolService(store).add({
      nodes: [{ type: "action", status: "running", title: "执行中" }],
    });
    await bus.send({
      from: { id: "user-proxy", name: "用户通信代理", chain: "", role: "user-proxy" },
      to: { id: "root", name: "root", chain: "root" },
      intent: "delegate",
      content: "先检查 JWT",
      refs: ["root/U1"],
    });

    const filter = createMessageDeliveryFilter({
      bus,
      agentId: "root",
      chain: "root",
      store,
    });
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    let nodes = store.projection().nodes;
    expect(nodes.find((node) => node.id === "N1")?.status).toBe("suspended");
    expect(nodes.find((node) => node.type === "communication")?.status).toBe("running");

    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    nodes = store.projection().nodes;
    expect(nodes.find((node) => node.id === "N1")?.status).toBe("running");
    expect(nodes.find((node) => node.type === "communication")?.status).toBe("success");
  });

  it("lets an agent reply to the user proxy without a live target", async () => {
    const bus = new AgentMessageBus();
    const store = new MemoryStore("root");
    const tool = createCommunicationTool({
      bus,
      sender: root,
      store,
      idFactory: () => "r1",
    }) as unknown as InvokableTool;

    const result = JSON.parse(
      (await tool.invoke(
        {},
        JSON.stringify({
          target: "user-proxy",
          intent: "inform",
          message: "已按注释调整，JWT 检查完成。",
          refs: ["root/U1"],
        }),
      )) as string,
    ) as { message_id: string; sender_node: string };

    expect(result).toMatchObject({ message_id: "r1", sender_node: "N1" });
    expect(store.projection().nodes[0]).toMatchObject({
      type: "communication",
      refs: ["root/U1"],
    });
    const pending = await bus.pendingFor({ id: "user-proxy", chain: "" });
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      content: "已按注释调整，JWT 检查完成。",
      to: { id: "user-proxy", name: "用户通信代理" },
    });
    expect(
      await bus.pendingFor(
        { id: "root", chain: "root" },
        { includeOrphans: true, activeChain: () => false },
      ),
    ).toEqual([]);
  });

  it("resolves only registered agent targets", () => {
    const presence = new AgentPresence();
    const unregister = presence.register(sub);
    expect(presence.resolve("root.recon")).toEqual(sub);
    expect(presence.resolve("recon")).toEqual(sub);
    expect(presence.resolve("ghost")).toBeUndefined();
    unregister();
    expect(presence.resolve("recon")).toBeUndefined();
  });

  it("exposes a single communicate tool name", () => {
    const tool = createCommunicationTool({
      bus: new AgentMessageBus(),
      sender: root,
      store: new MemoryStore("root"),
    });
    expect(tool.name).toBe(COMMUNICATE_TOOL);
  });
});
