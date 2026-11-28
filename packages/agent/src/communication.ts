import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AttackgraphError, RefsSchema } from "@attackgraph/shared";
import {
  type CallModelInputFilter,
  type FunctionTool,
  type ModelInputData,
  type ToolInputParameters,
  tool,
} from "@openai/agents";
import { z } from "zod";
import { GraphToolService, type GraphToolStore } from "./graph-tools.js";

/**
 * Agent-to-agent communication. Messages are queued durably in the task run
 * directory; graph effects stay separate: normal messages create a sender node
 * plus a recipient receipt, user-proxy messages create a single source-only
 * node and never a receipt.
 */

export const COMMUNICATE_TOOL = "communicate";
export const AGENT_MESSAGE_LOG = "agent-messages.jsonl";
/** Offline reply target for the operator's user proxy. */
export const USER_PROXY_TARGET = "user-proxy";

export type CommunicationRole = "root" | "subagent" | "user-proxy";
export type CommunicationIntent = "inform" | "delegate";

export interface CommunicationParticipant {
  id: string;
  name: string;
  chain: string;
  role: CommunicationRole;
}

export interface CommunicationPeer {
  id: string;
  name: string;
  chain: string;
}

export interface AgentMessage {
  id: string;
  from: CommunicationParticipant;
  to: CommunicationPeer;
  intent: CommunicationIntent;
  content: string;
  refs: string[];
  createdAt: string;
}

type MessageLogRecord =
  | { type: "send"; message: AgentMessage }
  | { type: "consume"; ids: string[]; at: string };

export interface AgentMessageBusOptions {
  /** Durable JSONL path; omit for an in-memory bus in focused tests. */
  path?: string;
  now?: () => Date;
}

export interface EnqueueMessageInput {
  id?: string;
  from: CommunicationParticipant;
  to: CommunicationPeer;
  intent: CommunicationIntent;
  content: string;
  refs?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseRecords(text: string, path: string): MessageLogRecord[] {
  const records: MessageLogRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new AttackgraphError("INTERNAL_ERROR", "通信日志包含无效 JSON", { path });
    }
    if (!isRecord(parsed) || (parsed.type !== "send" && parsed.type !== "consume")) {
      throw new AttackgraphError("INTERNAL_ERROR", "通信日志包含未知记录", { path });
    }
    records.push(parsed as MessageLogRecord);
  }
  return records;
}

/**
 * Append-only mailbox shared by the runtime and the user-proxy service. It is
 * deliberately file-backed so a proxy session can enqueue messages while a
 * paused task has no executor object alive.
 */
export class AgentMessageBus {
  private readonly path: string | undefined;
  private readonly now: () => Date;
  private memory: MessageLogRecord[] = [];

  constructor(options: AgentMessageBusOptions = {}) {
    this.path = options.path;
    this.now = options.now ?? (() => new Date());
  }

  private async readRecords(): Promise<MessageLogRecord[]> {
    if (this.path === undefined) return this.memory;
    try {
      return parseRecords(await readFile(this.path, "utf8"), this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async appendRecord(record: MessageLogRecord): Promise<void> {
    if (this.path === undefined) {
      this.memory.push(record);
      return;
    }
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(record)}\n`, "utf8");
  }

  async send(input: EnqueueMessageInput): Promise<AgentMessage> {
    const message: AgentMessage = {
      id: input.id ?? randomUUID(),
      from: input.from,
      to: input.to,
      intent: input.intent,
      content: input.content,
      refs: [...(input.refs ?? [])],
      createdAt: this.now().toISOString(),
    };
    await this.appendRecord({ type: "send", message });
    return message;
  }

  /** Pending messages addressed to this agent, in enqueue order. */
  async pendingFor(
    target: { id: string; chain: string },
    options: {
      /** Root fallback: also take messages for chains with no active agent. */
      includeOrphans?: boolean;
      activeChain?: (chain: string) => boolean;
    } = {},
  ): Promise<AgentMessage[]> {
    const records = await this.readRecords();
    const consumed = new Set<string>();
    const sent: AgentMessage[] = [];
    for (const record of records) {
      if (record.type === "consume") {
        for (const id of record.ids) consumed.add(id);
      } else {
        sent.push(record.message);
      }
    }
    return sent.filter((message) => {
      if (consumed.has(message.id)) return false;
      if (message.from.id === target.id) return false;
      if (message.to.id === target.id || message.to.chain === target.chain) return true;
      // Replies to the user proxy are addressed to an offline participant and
      // must never be adopted by the root orphan fallback.
      if (message.to.id === USER_PROXY_TARGET) return false;
      if (options.includeOrphans !== true) return false;
      // A completed subagent leaves no consumer; root picks its messages up.
      return options.activeChain?.(message.to.chain) !== true;
    });
  }

  async consume(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.appendRecord({ type: "consume", ids: [...ids], at: this.now().toISOString() });
  }
}

/** Active agent identities used to resolve `communicate` targets. */
export class AgentPresence {
  private readonly agents = new Map<string, CommunicationParticipant>();

  register(agent: CommunicationParticipant): () => void {
    this.agents.set(agent.id, agent);
    return () => {
      if (this.agents.get(agent.id) === agent) this.agents.delete(agent.id);
    };
  }

  resolve(target: string): CommunicationParticipant | undefined {
    if (target === "root") {
      const root = [...this.agents.values()].find((agent) => agent.role === "root");
      if (root !== undefined) return root;
    }
    const direct = this.agents.get(target);
    if (direct !== undefined) return direct;
    return [...this.agents.values()].find(
      (agent) => agent.name === target || agent.chain === target,
    );
  }

  activeChains(): Set<string> {
    return new Set([...this.agents.values()].map((agent) => agent.chain));
  }
}

export interface CommunicationToolOptions {
  bus: AgentMessageBus;
  sender: CommunicationParticipant;
  /** Sender graph store; omitted for the user proxy, which must not draw. */
  store?: GraphToolStore;
  presence?: AgentPresence;
  /** User-proxy target is fixed and may be offline (root will consume later). */
  fixedTarget?: CommunicationPeer;
  /** Sources appended to every message, e.g. the originating note ref. */
  defaultRefs?: readonly string[];
  onSent?: (message: AgentMessage) => void;
  now?: () => Date;
  idFactory?: () => string;
}

const CommunicationInputSchema = z.strictObject({
  target: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("目标 agent 的 id、名称或 chain；回复用户代理用 user-proxy；用户代理自身会忽略此字段"),
  intent: z.enum(["inform", "delegate"]).default("inform"),
  message: z.string().trim().min(1).max(8000).describe("要传递的信息或委托内容"),
  refs: RefsSchema.max(8).optional().describe("可选：附加来源引用（chain 或 chain/node）"),
});

export interface CommunicationToolResult {
  message_id: string;
  target: CommunicationPeer;
  sender_node?: string;
}

/** Build the single communication tool shared by agents and the user proxy. */
export function createCommunicationTool(
  options: CommunicationToolOptions,
): FunctionTool<unknown, ToolInputParameters, unknown> {
  return tool({
    name: COMMUNICATE_TOOL,
    description:
      "向另一个 agent 传递信息或委托任务。普通 agent 的通信会在发送方 chain 记录 communication 节点，接收方会创建回执；用户代理的转交只有接收方一条来源节点，没有回执。回复用户代理时 target 用 user-proxy。目标必须处于活跃状态（root 始终活跃，user-proxy 可离线接收）。",
    parameters: CommunicationInputSchema,
    execute: async (input) => {
      const targetName = options.fixedTarget?.chain ?? input.target;
      if (targetName === undefined) {
        throw new AttackgraphError("VALIDATION_ERROR", "communicate 必须指定 target");
      }
      const userProxy =
        targetName === USER_PROXY_TARGET || targetName === "用户通信代理"
          ? { id: USER_PROXY_TARGET, name: "用户通信代理", chain: "" }
          : undefined;
      const resolved =
        options.fixedTarget ??
        userProxy ??
        options.presence?.resolve(targetName) ??
        (options.store === undefined
          ? { id: targetName, name: targetName, chain: targetName }
          : undefined);
      if (resolved === undefined) {
        throw new AttackgraphError("AGENT_ERROR", `目标 agent 不在运行: ${targetName}`, {
          target: targetName,
        });
      }

      const refs = [...new Set([...(options.defaultRefs ?? []), ...(input.refs ?? [])])].slice(
        0,
        8,
      );
      const id = options.idFactory?.() ?? randomUUID();
      const targetRefs = [...new Set(resolved.chain.length === 0 ? refs : [resolved.chain, ...refs])];
      let senderNode: string | undefined;
      if (options.store !== undefined && targetRefs.length > 0) {
        const linked = await new GraphToolService(options.store).link({
          title: `通信：${resolved.name}`,
          lines: [
            `意图：${input.intent}`,
            `消息：${clip(input.message, 1900)}`,
            resolved.chain.length === 0 ? "目标：用户代理" : `目标 chain：${resolved.chain}`,
          ],
          status: "success",
          refs: targetRefs.slice(0, 8),
          client_event_id: `msg:${id}:send`,
        });
        senderNode = linked.id;
      }

      const message = await options.bus.send({
        id,
        from: options.sender,
        to: { id: resolved.id, name: resolved.name, chain: resolved.chain },
        intent: input.intent,
        content: input.message,
        refs,
      });
      options.onSent?.(message);

      const result: CommunicationToolResult = {
        message_id: message.id,
        target: message.to,
        ...(senderNode === undefined ? {} : { sender_node: senderNode }),
      };
      return JSON.stringify(result);
    },
  });
}

export interface MessageDeliveryFilterOptions {
  bus: AgentMessageBus;
  agentId: string;
  chain: string;
  store: GraphToolStore;
  /** Root fallback for messages addressed to finished subagents. */
  includeOrphans?: boolean;
  activeChain?: (chain: string) => boolean;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * Consume pending messages at the next model call. The recipient agent (or the
 * filter running on its behalf) writes the graph record before the model sees
 * the message, so pause/restart cannot silently drop the communication.
 */
export type FilterWithFinalize = CallModelInputFilter & {
  finalize?: () => Promise<void>;
};

export function createMessageDeliveryFilter(
  options: MessageDeliveryFilterOptions,
): FilterWithFinalize {
  let focus: { communicationIds: string[]; suspendedIds: string[] } | undefined;

  const settle = async (resume: boolean): Promise<void> => {
    const current = focus;
    if (current === undefined) return;
    focus = undefined;
    const links = new GraphToolService(options.store);
    const byId = new Map(options.store.projection().nodes.map((node) => [node.id, node]));
    for (const id of current.communicationIds) {
      if (byId.get(id)?.status === "running") {
        await links.update({ id, status: "success" });
      }
    }
    if (!resume) return;
    // Only one semantic focus per chain: resume the most recent suspended node.
    for (const id of [...current.suspendedIds].reverse()) {
      if (byId.get(id)?.status === "suspended") {
        await links.update({ id, status: "running" });
        break;
      }
    }
  };

  const filter = (async ({
    modelData,
  }: {
    modelData: ModelInputData;
  }): Promise<ModelInputData> => {
    await settle(true);
    const messages = await options.bus.pendingFor(
      { id: options.agentId, chain: options.chain },
      {
        ...(options.includeOrphans === undefined ? {} : { includeOrphans: options.includeOrphans }),
        ...(options.activeChain === undefined ? {} : { activeChain: options.activeChain }),
      },
    );
    if (messages.length === 0) return modelData;

    const links = new GraphToolService(options.store);
    const currentlyRunning = options.store
      .projection()
      .nodes.filter((node) => node.status === "running" && node.type !== "note");
    for (const node of currentlyRunning) {
      await links.update({ id: node.id, status: "suspended" });
    }
    const proxyCount = messages.filter((message) => message.from.role === "user-proxy").length;
    const ordered = [
      ...messages.filter((message) => message.from.role === "user-proxy"),
      ...messages.filter((message) => message.from.role !== "user-proxy"),
    ];
    const blocks: string[] = [];
    const communicationIds: string[] = [];
    for (const message of ordered) {
      const userProxy = message.from.role === "user-proxy";
      const refs = message.refs.length > 0 ? message.refs : userProxy ? [] : [message.from.chain];
      if (refs.length === 0) {
        throw new AttackgraphError("VALIDATION_ERROR", "用户代理消息缺少来源引用", {
          message: message.id,
        });
      }
      const node = await links.link({
        title: userProxy ? "来自用户代理" : `通信回执：${message.from.name}`,
        lines: [
          `意图：${message.intent}`,
          `消息：${clip(message.content, 1900)}`,
          ...(userProxy
            ? ["来源：用户注释（单向引用，无回执）"]
            : [`来源 chain：${message.from.chain}`]),
        ],
        status: "running",
        refs,
        client_event_id: userProxy ? `msg:${message.id}:in` : `msg:${message.id}:receipt`,
      });
      communicationIds.push(node.id);
      blocks.push(
        userProxy
          ? [
              `- 来自 用户代理（${message.intent}，节点 ${node.id}）【最高优先级】`,
              `  ${clip(message.content, 2000)}`,
              `  来源引用：${refs.join(", ")}`,
              "  处理：这是操作者通过用户代理下达的最新指令，优先级高于当前计划和其他通信。",
              "  立即按其中要求调整执行轨迹；与现有计划冲突时以该指令为准。",
              "  若需要回复或确认，先调用 communicate（target: user-proxy，refs 使用上面的来源引用）回复，再继续其他动作，不要等任务结束。",
              `  处理完后把通信节点 ${node.id} 置为 success；被挂起的节点由运行时恢复，不要立即新建同义节点。`,
              "  已在当前 chain 创建单向来源节点，不要创建回执。",
            ].join("\n")
          : [
              `- 来自 ${message.from.name}（${message.intent}，节点 ${node.id}）`,
              `  ${clip(message.content, 2000)}`,
              `  处理：已创建回执；delegate 视为任务要求继续执行，inform 作为上下文。处理完后把节点 ${node.id} 置为 success。`,
            ].join("\n"),
      );
    }
    await options.bus.consume(messages.map((message) => message.id));
    focus = {
      communicationIds,
      suspendedIds: currentlyRunning.map((node) => node.id),
    };

    const header =
      proxyCount === 0
        ? `## 待处理通信（${messages.length}）`
        : `## 待处理通信（${messages.length}）\n其中 ${proxyCount} 条来自用户代理，优先级最高：先按用户代理指令调整执行轨迹，再处理其他通信。`;
    const block = `${header}\n${blocks.join("\n")}`;
    return {
      ...modelData,
      instructions: `${modelData.instructions ?? ""}\n\n${block}`.trimStart(),
    };
  }) as FilterWithFinalize;
  filter.finalize = async () => settle(false);
  return filter;
}
