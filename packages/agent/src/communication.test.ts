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
  createOperatorReplyGuard,
  createOperatorTurnFilter,
  OPERATOR_REPLY_NUDGE,
  SYNTHETIC_REPLY_INSTRUCTION,
} from "./communication.js";
import { type GraphAppendOutcome, GraphToolService, type GraphToolStore } from "./graph-tools.js";
import { Mailbox } from "./mailbox.js";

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

async function mailbox(): Promise<Mailbox> {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-comm-"));
  return new Mailbox({ dir });
}

afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("communicate", () => {
  it("creates one recipient node per message", async () => {
    const box = await mailbox();
    const presence = new AgentPresence();
    const composerStore = new MemoryStore("composer");
    const subStore = new MemoryStore("composer.recon", "recon");
    presence.register(composer);
    presence.register(sub);

    const tool = createCommunicationTool({
      mailbox: box,
      sender: sub,
      presence,
      idFactory: () => "m1",
    }) as unknown as InvokableTool;
    const result = JSON.parse(
      (await tool.invoke(
        {},
        JSON.stringify({ target: "composer", kind: "request", message: "需要 SQLi 复核" }),
      )) as string,
    ) as { message_id: string };
    expect(result).toMatchObject({ message_id: "m1" });
    expect(subStore.projection().nodes).toHaveLength(0);

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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
      title: "通信请求：recon",
      refs: ["composer.recon"],
    });
    expect(await box.pendingFor({ id: "composer", chain: "composer" })).toMatchObject({
      messages: [],
    });
  });

  it("produces exactly two nodes for one request-reply pair", async () => {
    const box = await mailbox();
    const presence = new AgentPresence();
    const composerStore = new MemoryStore("composer");
    const taskStore = new MemoryStore("composer.recon", "recon");
    presence.register(composer);
    presence.register(sub);

    const requestTool = createCommunicationTool({
      mailbox: box,
      sender: sub,
      presence,
    }) as unknown as InvokableTool;
    await requestTool.invoke(
      {},
      JSON.stringify({ target: "composer", kind: "request", message: "需要复核" }),
    );
    const replyTool = createCommunicationTool({
      mailbox: box,
      sender: composer,
      presence,
    }) as unknown as InvokableTool;
    await replyTool.invoke(
      {},
      JSON.stringify({ target: "recon", kind: "reply", message: "已复核" }),
    );

    // Sending draws nothing; each recipient creates exactly one node.
    expect(taskStore.projection().nodes).toHaveLength(0);

    await createMessageDeliveryFilter({
      mailbox: box,
      agentId: "composer",
      chain: "composer",
      store: composerStore,
    })({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    await createMessageDeliveryFilter({
      mailbox: box,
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
    // Composer handled a request → its node is a request (stays in the chain).
    expect(composerStore.projection().nodes[0]?.communicationKind).toBe("request");
    // The task agent received a reply → its node is a receipt (anchored).
    expect(taskStore.projection().nodes[0]?.communicationKind).toBe("reply");
  });

  it("clips long message lines to the graph line limit", async () => {
    const box = await mailbox();
    const presence = new AgentPresence();
    const subStore = new MemoryStore("composer.recon", "recon");
    presence.register(composer);
    presence.register(sub);

    const tool = createCommunicationTool({
      mailbox: box,
      sender: composer,
      presence,
      idFactory: () => "m-long",
    }) as unknown as InvokableTool;
    await tool.invoke(
      {},
      JSON.stringify({ target: "recon", kind: "inform", message: "x".repeat(8000) }),
    );

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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
    const box = await mailbox();
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "sub-1",
      toName: "操作者",
      toChain: "composer.recon",
      kind: "inform",
      body: "给子 agent",
    });

    expect((await box.pendingFor({ id: "composer", chain: "composer" })).messages).toEqual([]);
    expect((await box.pendingFor({ id: "sub-1", chain: "composer.recon" })).messages).toHaveLength(
      1,
    );
  });

  it("delivers user messages without graph refs and skips the communication node", async () => {
    const box = await mailbox();
    const store = new MemoryStore("composer");
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "composer",
      toName: "操作者",
      toChain: "composer",
      kind: "request",
      body: "先看登录接口",
      refs: [],
    });

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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
    expect(output.instructions).toContain("无图引用");
    expect(store.projection().nodes).toHaveLength(0);
    expect((await box.pendingFor("composer")).messages).toEqual([]);
  });

  it("suspends the current focus while handling communication and resumes it", async () => {
    const box = await mailbox();
    const store = new MemoryStore("composer");
    await new GraphToolService(store).add({
      nodes: [{ type: "action", status: "running", title: "执行中" }],
    });
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "composer",
      toName: "操作者",
      toChain: "composer",
      kind: "request",
      body: "先检查 JWT",
      refs: ["composer/U1"],
    });

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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
    const box = await mailbox();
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
      kind: "request",
      body: "确认一下版本",
      refs: ["composer.recon/F1"],
    });

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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
    const box = await mailbox();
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
      kind: "request",
      body: "确认版本",
      refs: ["composer.recon/F1"],
    });

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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

  it("treats inform as context only: no suspension and no graph node", async () => {
    const box = await mailbox();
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
      kind: "inform",
      body: "目标网段是 10.0.0.0/24",
    });

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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
    expect(output.instructions).toContain("不影响当前推理");
    expect(store.projection().nodes.map((node) => node.status)).toEqual(["running"]);
    expect(store.projection().nodes.filter((node) => node.type === "communication")).toHaveLength(
      0,
    );
  });

  it("lets an agent reply to the operator without a live target", async () => {
    const box = await mailbox();
    const tool = createCommunicationTool({
      mailbox: box,
      sender: composer,
      idFactory: () => "r1",
    }) as unknown as InvokableTool;

    const result = JSON.parse(
      (await tool.invoke(
        {},
        JSON.stringify({
          target: "user",
          kind: "reply",
          message: "已按注释调整，JWT 检查完成。",
          refs: ["composer/U1"],
        }),
      )) as string,
    ) as { message_id: string };

    expect(result).toMatchObject({ message_id: "r1" });
    const pending = await box.pendingFor({ id: "user", chain: "" });
    expect(pending.messages).toHaveLength(1);
    expect(pending.messages[0]).toMatchObject({
      body: "已按注释调整，JWT 检查完成。",
      to: "user",
      toName: "操作者",
    });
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
      mailbox: await mailbox(),
      sender: composer,
    });
    expect(tool.name).toBe(COMMUNICATE_TOOL);
  });
});

describe("operator reply guard", () => {
  const textTurn = JSON.stringify([
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "已检查" }] },
  ]);
  const graphOnlyTurn = JSON.stringify([
    { type: "function_call", name: "graph_add", callId: "c1" },
    { type: "function_call_output", callId: "c1", output: "{}" },
  ]);

  it("tracks operator delivery as state, not by parsing injected text", async () => {
    const box = await mailbox();
    const store = new MemoryStore("composer");
    const turns: boolean[] = [];
    const filter = createOperatorTurnFilter({
      mailbox: box,
      agentId: "composer",
      chain: "composer",
      store,
      onTurn: (pending) => turns.push(pending.pending),
    });
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "composer",
      toChain: "composer",
      kind: "request",
      body: "进展如何？",
    });
    // Even when the caller discards the rendered instructions, the operator is
    // still recorded as delivered: the reply guard cannot silently switch off.
    await filter({
      modelData: { input: [], instructions: "" },
      agent: {} as never,
      context: undefined,
    });
    expect(turns).toEqual([true]);
  });

  it("never marks the first delivering turn as synthetic", async () => {
    const box = await mailbox();
    const store = new MemoryStore("composer");
    const turns: Array<{ pending: boolean; syntheticReply?: boolean }> = [];
    const filter = createOperatorTurnFilter({
      mailbox: box,
      agentId: "composer",
      chain: "composer",
      store,
      onTurn: (pending) => turns.push(pending),
    });
    // A resumed run starts with the operator message already in the mailbox.
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "composer",
      toChain: "composer",
      kind: "request",
      body: "继续吗？",
    });

    const first = await filter({
      modelData: { input: [], instructions: "RESUME" },
      agent: {} as never,
      context: undefined,
    });
    const second = await filter({
      modelData: { input: [], instructions: "RESUME" },
      agent: {} as never,
      context: undefined,
    });

    // The turn that actually carries the message must see and answer it; only a
    // later turn admitted without the message needs the synthetic hold.
    expect(turns).toEqual([
      { pending: true, waiting: true, syntheticReply: false },
      { pending: false, waiting: true, syntheticReply: false },
    ]);
    expect(first.instructions).toContain("继续吗？");
    expect(second.instructions).not.toContain(SYNTHETIC_REPLY_INSTRUCTION);
  });

  it("reports who the turn was delivered for, resetting each model call", async () => {
    const box = await mailbox();
    const store = new MemoryStore("composer");
    const turns: boolean[] = [];
    const filter = createOperatorTurnFilter({
      mailbox: box,
      agentId: "composer",
      chain: "composer",
      store,
      onTurn: (pending) => turns.push(pending.pending),
    });

    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "composer",
      toChain: "composer",
      kind: "request",
      body: "进展如何？",
    });
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    expect(turns).toEqual([false, true, false]);
  });

  it("nudges a graph-only turn and stays quiet once the operator is answered", async () => {
    const box = await mailbox();
    const guard = createOperatorReplyGuard({
      mailbox: box,
      agentId: "composer",
      baselineSeq: () => 0,
      waiting: () => true,
      finalTurn: async () => graphOnlyTurn,
    });

    // Graph work without a visible answer must be nudged.
    expect(await guard()).toBe(OPERATOR_REPLY_NUDGE);

    // A textual answer (no communicate needed) satisfies the guard.
    const answered = createOperatorReplyGuard({
      mailbox: box,
      agentId: "composer",
      baselineSeq: () => 0,
      waiting: () => true,
      finalTurn: async () => textTurn,
    });
    expect(await answered()).toBeUndefined();

    // A normal run that never faced the operator is never nudged.
    const idle = createOperatorReplyGuard({
      mailbox: box,
      agentId: "composer",
      baselineSeq: () => 0,
      waiting: () => false,
      finalTurn: async () => graphOnlyTurn,
    });
    expect(await idle()).toBeUndefined();
  });

  it("suppresses tools for a turn the operator arrived too late for", async () => {
    const box = await mailbox();
    const store = new MemoryStore("composer");
    const turns: Array<{ pending: boolean; syntheticReply?: boolean }> = [];
    const filter = createOperatorTurnFilter({
      mailbox: box,
      agentId: "composer",
      chain: "composer",
      store,
      onTurn: (pending) => turns.push(pending),
    });

    // First turn: no message yet, so the next one is "synthetic".
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "composer",
      toChain: "composer",
      kind: "request",
      body: "进展如何？",
    });
    const turn = await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    // The turn was admitted without the question: it must hold tools, and the
    // next turn must finally answer.
    expect(turns).toEqual([
      { pending: false, waiting: false, syntheticReply: false },
      { pending: true, waiting: true, syntheticReply: true },
    ]);
    expect(turn.instructions).toContain(SYNTHETIC_REPLY_INSTRUCTION);
    expect(turn.instructions).toContain("进展如何？");
  });

  it("latches the operator wait across a retry that consumes the message", async () => {
    const box = await mailbox();
    const store = new MemoryStore("composer");
    const states: { pending: boolean; waiting?: boolean }[] = [];
    const filter = createOperatorTurnFilter({
      mailbox: box,
      agentId: "composer",
      chain: "composer",
      store,
      onTurn: (pending) => states.push(pending),
    });
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "composer",
      toChain: "composer",
      kind: "request",
      body: "进展如何？",
    });

    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    // A retry turn with no new message: pending is false but waiting stays set.
    await filter({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    expect(states[0]).toMatchObject({ pending: true, waiting: true });
    expect(states[1]).toMatchObject({ pending: false, waiting: true });
  });

  it("treats a wrapped run-item message as a visible answer", async () => {
    const box = await mailbox();
    // The runner serializes `message_output_item`s, not raw Responses messages.
    const wrappedTurn = JSON.stringify([
      {
        type: "tool_call_item",
        rawItem: { type: "function_call", callId: "c1", name: "graph_update", arguments: "{}" },
      },
      {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "当前进展：已拿到 6 个 flag。" }],
        },
      },
    ]);
    const guard = createOperatorReplyGuard({
      mailbox: box,
      agentId: "composer",
      baselineSeq: () => 0,
      waiting: () => true,
      finalTurn: async () => wrappedTurn,
    });

    // Answering in chat counts; the guard must not fall through to the
    // fallback bubble because the message was wrapped.
    expect(await guard()).toBeUndefined();
  });

  it("accepts an explicit communicate reply as the answer", async () => {
    const box = await mailbox();
    await box.append({ from: "composer", to: "user", kind: "reply", body: "已完成复查" });
    const guard = createOperatorReplyGuard({
      mailbox: box,
      agentId: "composer",
      baselineSeq: () => 0,
      waiting: () => true,
      finalTurn: async () => graphOnlyTurn,
    });

    expect(await guard()).toBeUndefined();
  });
});
