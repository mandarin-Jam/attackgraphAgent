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
import { type GraphAppendOutcome, GraphToolService, type GraphToolStore } from "./graph-tools.js";
import { Mailbox } from "./mailbox.js";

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
  role: "composer" as const,
};
const sub = {
  id: "sub-1",
  name: "recon",
  chain: "root.recon",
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
    const rootStore = new MemoryStore("root");
    const subStore = new MemoryStore("root.recon", "recon");
    presence.register(root);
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
        JSON.stringify({ target: "root", kind: "request", message: "需要 SQLi 复核" }),
      )) as string,
    ) as { message_id: string };
    expect(result).toMatchObject({ message_id: "m1" });
    expect(subStore.projection().nodes).toHaveLength(0);

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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
    expect(rootStore.projection().nodes).toHaveLength(1);
    expect(rootStore.projection().nodes[0]).toMatchObject({
      type: "communication",
      title: "通信请求：recon",
      refs: ["root.recon"],
    });
    expect(await box.pendingFor({ id: "root", chain: "root" })).toMatchObject({ messages: [] });
  });

  it("produces exactly two nodes for one request-reply pair", async () => {
    const box = await mailbox();
    const presence = new AgentPresence();
    const composerStore = new MemoryStore("root");
    const taskStore = new MemoryStore("root.recon", "recon");
    presence.register(root);
    presence.register(sub);

    const requestTool = createCommunicationTool({
      mailbox: box,
      sender: sub,
      presence,
    }) as unknown as InvokableTool;
    await requestTool.invoke(
      {},
      JSON.stringify({ target: "root", kind: "request", message: "需要复核" }),
    );
    const replyTool = createCommunicationTool({
      mailbox: box,
      sender: root,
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
      agentId: "root",
      chain: "root",
      store: composerStore,
    })({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });
    await createMessageDeliveryFilter({
      mailbox: box,
      agentId: "sub-1",
      chain: "root.recon",
      store: taskStore,
    })({
      modelData: { input: [], instructions: "BASE" },
      agent: {} as never,
      context: undefined,
    });

    expect(composerStore.projection().nodes).toHaveLength(1);
    expect(taskStore.projection().nodes).toHaveLength(1);
    // Root handled a request → its node is a request (stays in the chain).
    expect(composerStore.projection().nodes[0]?.communicationKind).toBe("request");
    // The subagent received a reply → its node is a receipt (anchored).
    expect(taskStore.projection().nodes[0]?.communicationKind).toBe("reply");
  });

  it("clips long message lines to the graph line limit", async () => {
    const box = await mailbox();
    const presence = new AgentPresence();
    const subStore = new MemoryStore("root.recon", "recon");
    presence.register(root);
    presence.register(sub);

    const tool = createCommunicationTool({
      mailbox: box,
      sender: root,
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

  it("does not echo a sender's own message back and supports root orphan fallback", async () => {
    const box = await mailbox();
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "sub-1",
      toName: "操作者",
      toChain: "root.recon",
      kind: "inform",
      body: "给子 agent",
    });

    expect((await box.pendingFor({ id: "root", chain: "root" })).messages).toEqual([]);
    expect((await box.pendingOrphans("root", () => true)).messages).toEqual([]);
    expect((await box.pendingOrphans("root", () => false)).messages).toHaveLength(1);
  });

  it("delivers user messages without graph refs and skips the communication node", async () => {
    const box = await mailbox();
    const store = new MemoryStore("root");
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "root",
      toName: "操作者",
      toChain: "root",
      kind: "request",
      body: "先看登录接口",
      refs: [],
    });

    const filter = createMessageDeliveryFilter({
      mailbox: box,
      agentId: "root",
      chain: "root",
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
    expect((await box.pendingFor("root")).messages).toEqual([]);
  });

  it("suspends the current focus while handling communication and resumes it", async () => {
    const box = await mailbox();
    const store = new MemoryStore("root");
    await new GraphToolService(store).add({
      nodes: [{ type: "action", status: "running", title: "执行中" }],
    });
    await box.append({
      from: "user",
      fromName: "操作者",
      fromChain: "",
      to: "root",
      toName: "操作者",
      toChain: "root",
      kind: "request",
      body: "先检查 JWT",
      refs: ["root/U1"],
    });

    const filter = createMessageDeliveryFilter({
      mailbox: box,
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

  it("lets an agent reply to the operator without a live target", async () => {
    const box = await mailbox();
    const tool = createCommunicationTool({
      mailbox: box,
      sender: root,
      idFactory: () => "r1",
    }) as unknown as InvokableTool;

    const result = JSON.parse(
      (await tool.invoke(
        {},
        JSON.stringify({
          target: "user",
          kind: "reply",
          message: "已按注释调整，JWT 检查完成。",
          refs: ["root/U1"],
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
    expect((await box.pendingOrphans("root", () => false)).messages).toEqual([]);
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

  it("exposes a single communicate tool name", async () => {
    const tool = createCommunicationTool({
      mailbox: await mailbox(),
      sender: root,
    });
    expect(tool.name).toBe(COMMUNICATE_TOOL);
  });
});
