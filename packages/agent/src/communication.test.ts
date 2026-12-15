import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type NewEventInput, projectEvents } from "@attackgraph/core";
import type { GraphProjection } from "@attackgraph/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentPresence,
  COMMUNICATE_TOOL,
  createCommunicationTool,
  createMessageDeliveryFilter,
} from "./communication.js";
import { Conversation } from "./conversation.js";
import { type GraphAppendOutcome, GraphToolService, type GraphToolStore } from "./graph-tools.js";

class MemoryStore implements GraphToolStore {
  readonly chain: string;
  readonly agent: string;
  private readonly log: EventLog;

  constructor(chain = "composer", agent = "composer") {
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

  /** Raw events, so tests can assert payloads the projection does not expose. */
  events(): ReturnType<EventLog["getEvents"]> {
    return this.log.getEvents();
  }
}

type InvokableTool = {
  invoke: (context: unknown, input: string) => Promise<unknown>;
};

const composer = {
  id: "composer",
  name: "composer",
  chain: "composer",
  role: "composer" as const,
};
const sub = {
  id: "sub-1",
  name: "recon",
  chain: "composer.recon",
  role: "task" as const,
};

let dir: string | undefined;

async function conversation(): Promise<Conversation> {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-comm-"));
  return new Conversation({ dir });
}

afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("communicate", () => {
  it("creates one recipient node per message", async () => {
    const box = await conversation();
    const presence = new AgentPresence();
    const composerStore = new MemoryStore("composer");
    const subStore = new MemoryStore("composer.recon", "recon");
    presence.register(composer);
    presence.register(sub);

    const tool = createCommunicationTool({
      conversation: box,
      sender: sub,
      presence,
      idFactory: () => "m1",
    }) as unknown as InvokableTool;
    const result = JSON.parse(
      (await tool.invoke(
        {},
        JSON.stringify({ target: "composer", message: "需要 SQLi 复核" }),
      )) as string,
    ) as { message_id: string };
    expect(result).toMatchObject({ message_id: "m1" });
    expect(subStore.projection().nodes).toHaveLength(0);

    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store: composerStore,
    });
    const output = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    expect(output.instructions).toContain("待处理通信（1）");
    expect(output.instructions).toContain("需要 SQLi 复核");
    expect(composerStore.projection().nodes).toHaveLength(1);
    expect(composerStore.projection().nodes[0]).toMatchObject({
      type: "communication",
      title: "通信：recon",
      refs: ["composer.recon"],
    });
    expect(await box.pendingFor({ id: "composer", chain: "composer" })).toMatchObject({
      entries: [],
    });
  });

  it("produces exactly two nodes for one request-reply pair", async () => {
    const box = await conversation();
    const presence = new AgentPresence();
    const composerStore = new MemoryStore("composer");
    const taskStore = new MemoryStore("composer.recon", "recon");
    presence.register(composer);
    presence.register(sub);

    const requestTool = createCommunicationTool({
      conversation: box,
      sender: sub,
      presence,
    }) as unknown as InvokableTool;
    await requestTool.invoke({}, JSON.stringify({ target: "composer", message: "需要复核" }));
    const replyTool = createCommunicationTool({
      conversation: box,
      sender: composer,
      presence,
    }) as unknown as InvokableTool;
    await replyTool.invoke({}, JSON.stringify({ target: "recon", message: "已复核" }));

    // Sending draws nothing; each recipient creates exactly one node.
    expect(taskStore.projection().nodes).toHaveLength(0);

    await createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store: composerStore,
    })({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    await createMessageDeliveryFilter({
      conversation: box,
      agentId: "sub-1",
      chain: "composer.recon",
      store: taskStore,
    })({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    expect(composerStore.projection().nodes).toHaveLength(1);
    expect(taskStore.projection().nodes).toHaveLength(1);
    // 消息不再有 request/reply 之分，接收方一律记一个普通通信节点。
    expect(composerStore.projection().nodes[0]?.communicationKind).toBe("message");
    expect(taskStore.projection().nodes[0]?.communicationKind).toBe("message");
  });

  it("clips long message lines to the graph line limit", async () => {
    const box = await conversation();
    const presence = new AgentPresence();
    const subStore = new MemoryStore("composer.recon", "recon");
    presence.register(composer);
    presence.register(sub);

    const tool = createCommunicationTool({
      conversation: box,
      sender: composer,
      presence,
      idFactory: () => "m-long",
    }) as unknown as InvokableTool;
    await tool.invoke({}, JSON.stringify({ target: "recon", message: "x".repeat(8000) }));

    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "recon",
      chain: "composer.recon",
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

  it("does not echo a sender's own message back", async () => {
    const box = await conversation();
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "sub-1",
      toName: "操作者",
      toChain: "composer.recon",
      kind: "message",
      body: "给子 agent",
    });

    expect((await box.pendingFor({ id: "composer", chain: "composer" })).entries).toEqual([]);
    expect((await box.pendingFor({ id: "sub-1", chain: "composer.recon" })).entries).toHaveLength(
      1,
    );
  });

  it("records an operator message without a ref instead of failing", async () => {
    const box = await conversation();
    const store = new MemoryStore("composer");
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "composer",
      toName: "composer",
      toChain: "composer",
      kind: "message",
      body: "继续推进",
    });

    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store,
    });
    const output = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    expect(output.instructions).toContain("继续推进");
    // 操作者没有来源 chain：无法构成合法 ref，应跳过通信节点而不是让整轮失败。
    expect(store.projection().nodes.filter((node) => node.type === "communication")).toHaveLength(
      0,
    );
  });

  it("delivers peer messages with the peer chain as the graph ref", async () => {
    const box = await conversation();
    const store = new MemoryStore("composer");
    await box.append({
      from: "agent-2",
      fromName: "recon",
      fromChain: "recon-1",
      to: "composer",
      toChain: "composer",
      kind: "message",
      body: "先看登录接口",
      refs: [],
    });

    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store,
    });
    const output = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    expect(output.instructions).toContain("先看登录接口");
    expect(output.instructions).toContain("来自 recon（节点");
    // 没有显式 refs 时用来源 chain 记录通信节点，节点留在链上。
    expect(store.projection().nodes.filter((node) => node.type === "communication")).toHaveLength(
      1,
    );
    expect((await box.pendingFor("composer")).entries).toEqual([]);
  });

  it("suspends the current focus while handling communication and resumes it", async () => {
    const box = await conversation();
    const store = new MemoryStore("composer");
    await new GraphToolService(store).add({
      nodes: [{ type: "action", status: "running", title: "执行中" }],
    });
    await box.append({
      from: "agent-2",
      fromName: "recon",
      fromChain: "recon-1",
      to: "composer",
      toChain: "composer",
      kind: "message",
      body: "先检查 JWT",
      refs: ["composer/U1"],
    });

    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store,
    });
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    let nodes = store.projection().nodes;
    expect(nodes.find((node) => node.id === "A1")?.status).toBe("suspended");
    expect(nodes.find((node) => node.type === "communication")?.status).toBe("running");

    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    nodes = store.projection().nodes;
    expect(nodes.find((node) => node.id === "A1")?.status).toBe("running");
    expect(nodes.find((node) => node.type === "communication")?.status).toBe("success");
  });

  it("mounts the communication node beside the latest reasoning node", async () => {
    const box = await conversation();
    const store = new MemoryStore("composer");
    await new GraphToolService(store).add({
      nodes: [
        { type: "action", status: "success", title: "侦察" },
        { type: "fact", status: "running", title: "发现入口" },
      ],
    });
    await box.append({
      from: "composer.recon",
      fromName: "recon",
      fromChain: "composer.recon",
      to: "composer",
      toChain: "composer",
      kind: "message",
      body: "确认一下版本",
      refs: ["composer.recon/F1"],
    });

    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store,
    });
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    // 通信节点带 after 锚点挂在最新推理节点（F1）之后，并且有一条记录边把它连回链上。
    const added = store
      .events()
      .filter((event) => event.op === "node.add")
      .map((event) => event.data as { id: string; after?: string; type: string });
    const communication = added.find((node) => node.type === "communication");
    expect(communication).toMatchObject({ id: "C1", after: "F1" });
    expect(added.at(-1)?.id).toBe("C1");
    expect(store.projection().edges).toContainEqual(
      expect.objectContaining({ from: "F1", to: "C1" }),
    );
  });

  it("anchors on the latest reasoning node even when communication nodes come later", async () => {
    const box = await conversation();
    const store = new MemoryStore("composer");
    const links = new GraphToolService(store);
    await links.add({ nodes: [{ type: "action", status: "success", title: "侦察" }] });
    await links.add({ nodes: [{ type: "fact", status: "success", title: "发现入口" }] });
    // 早先的通信节点排在 F1 之后：锚点不应取它。
    await links.link({ title: "旧通信", refs: ["composer/A1"], status: "success" });

    await box.append({
      from: "composer.recon",
      fromName: "recon",
      fromChain: "composer.recon",
      to: "composer",
      toChain: "composer",
      kind: "message",
      body: "确认版本",
      refs: ["composer.recon/F1"],
    });

    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store,
    });
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    const communication = store
      .events()
      .filter((event) => event.op === "node.add")
      .map((event) => event.data as { id: string; after?: string; type: string })
      .filter((node) => node.type === "communication")
      .at(-1);
    expect(communication).toMatchObject({ id: "C2", after: "F1" });
  });

  it("suspends the current focus while a message is handled", async () => {
    const box = await conversation();
    const store = new MemoryStore("composer");
    await new GraphToolService(store).add({
      nodes: [{ type: "action", status: "running", title: "执行中" }],
    });
    await box.append({
      from: "composer",
      fromName: "composer",
      fromChain: "composer",
      to: "composer.recon",
      toChain: "composer.recon",
      kind: "message",
      body: "目标网段是 10.0.0.0/24",
    });

    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "recon",
      chain: "composer.recon",
      store,
    });
    const output = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    expect(output.instructions).toContain("10.0.0.0/24");
    expect(output.instructions).toContain("按内容判断");
    // 所有消息都可能需要处理：当前推理挂起，并留下一个通信节点。
    const nodes = store.projection().nodes;
    expect(nodes.find((node) => node.type === "action")?.status).toBe("suspended");
    expect(nodes.filter((node) => node.type === "communication")).toHaveLength(1);
  });

  it("leaves operator targeting to the tool boundary, not the communication layer", async () => {
    // 通信工具不再内建"用户"语义：target 只是普通 agent 标识；向 user 发送不会
    // 被当作特殊回执，也不会产生用户侧可见的语义分支。
    const box = await conversation();
    const tool = createCommunicationTool({
      conversation: box,
      sender: composer,
      idFactory: () => "r1",
    }) as unknown as InvokableTool;

    const result = String(
      await tool.invoke({}, JSON.stringify({ target: "user", message: "已按注释调整" })),
    );

    // 工具不再因 target 是 user 而拒绝；消息按普通通信记录写入。
    expect(result).toContain('"message_id":"r1"');
    const entries = await box.stream();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.to).toBe("user");
  });

  it("resolves only registered agent targets", () => {
    const presence = new AgentPresence();
    const unregister = presence.register(sub);
    expect(presence.resolve("composer.recon")).toEqual(sub);
    expect(presence.resolve("recon")).toEqual(sub);
    expect(presence.resolve("ghost")).toBeUndefined();
    unregister();
    expect(presence.resolve("recon")).toBeUndefined();
  });

  it("exposes a single communicate tool name", async () => {
    const tool = createCommunicationTool({
      conversation: await conversation(),
      sender: composer,
    });
    expect(tool.name).toBe(COMMUNICATE_TOOL);
  });
}); // 通信工具仅用于 agent 之间；与操作者有关的回执/打断语义已移除。
/** Deliver pending agent-to-agent traffic at the next model call. */
describe("message delivery", () => {
  it("injects pending peer traffic once and acknowledges it", async () => {
    const box = await conversation();
    const store = new MemoryStore("composer");
    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store,
    });
    await box.append({
      from: "agent-2",
      fromName: "recon",
      fromChain: "recon-1",
      to: "composer",
      toChain: "composer",
      kind: "message",
      body: "需要补充网关权限",
    });

    const first = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    expect(first.instructions).toContain("需要补充网关权限");
    expect(first.instructions).toContain("来自 recon（节点");

    // Already consumed: the next call does not deliver it again.
    const second = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    expect(second.instructions).toBe("BASE");
  });

  it("delivers a peer message as pending traffic", async () => {
    const box = await conversation();
    const store = new MemoryStore("composer");
    const filter = createMessageDeliveryFilter({
      conversation: box,
      agentId: "composer",
      chain: "composer",
      store,
    });
    await box.append({
      from: "agent-2",
      fromName: "recon",
      fromChain: "recon-1",
      to: "composer",
      toChain: "composer",
      kind: "message",
      body: "目录扫描完成",
    });

    const turn = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    expect(turn.instructions).toContain("目录扫描完成");
    expect(turn.instructions).toContain("待处理通信");
    // A notice never suspends the running node.
    expect(store.projection().nodes.every((node) => node.status !== "suspended")).toBe(true);
  });
});
