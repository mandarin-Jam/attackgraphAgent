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
    .describe("目标 agent 的 id、名称或 chain；用户代理会忽略此字段"),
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
      "向另一个 agent 传递信息或委托任务。普通 agent 的通信会在发送方 chain 记录 communication 节点，接收方会创建回执；用户代理的转交只有接收方一条来源节点，没有回执。目标必须处于活跃状态（root 始终活跃）。",
    parameters: CommunicationInputSchema,
    execute: async (input) => {
      const targetName = options.fixedTarget?.chain ?? input.target;
      if (targetName === undefined) {
        throw new AttackgraphError("VALIDATION_ERROR", "communicate 必须指定 target");
      }
      const resolved =
        options.fixedTarget ??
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
      let senderNode: string | undefined;
      if (options.store !== undefined) {
        const linked = await new GraphToolService(options.store).link({
          title: `通信：${resolved.name}`,
          lines: [
            `意图：${input.intent}`,
            `消息：${input.message}`,
            `目标 chain：${resolved.chain}`,
          ],
          status: "success",
          refs: [...new Set([resolved.chain, ...refs])].slice(0, 8),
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
export function createMessageDeliveryFilter(
  options: MessageDeliveryFilterOptions,
): CallModelInputFilter {
  return (async ({ modelData }: { modelData: ModelInputData }): Promise<ModelInputData> => {
    const messages = await options.bus.pendingFor(
      { id: options.agentId, chain: options.chain },
      {
        ...(options.includeOrphans === undefined ? {} : { includeOrphans: options.includeOrphans }),
        ...(options.activeChain === undefined ? {} : { activeChain: options.activeChain }),
      },
    );
    if (messages.length === 0) return modelData;

    const links = new GraphToolService(options.store);
    const blocks: string[] = [];
    for (const message of messages) {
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
          `消息：${clip(message.content, 2000)}`,
          ...(userProxy
            ? ["来源：用户注释（单向引用，无回执）"]
            : [`来源 chain：${message.from.chain}`]),
        ],
        status: "success",
        refs,
        client_event_id: userProxy ? `msg:${message.id}:in` : `msg:${message.id}:receipt`,
      });
      blocks.push(
        [
          `- 来自 ${userProxy ? "用户代理" : message.from.name}（${message.intent}，节点 ${node.id}）`,
          `  ${clip(message.content, 2000)}`,
          userProxy
            ? "  处理：这是用户代理转交，已在当前 chain 创建单向来源节点，不要创建回执。"
            : "  处理：已创建回执；delegate 视为任务要求继续执行，inform 作为上下文。",
        ].join("\n"),
      );
    }
    await options.bus.consume(messages.map((message) => message.id));

    const block = `## 待处理通信（${messages.length}）\n${blocks.join("\n")}`;
    return {
      ...modelData,
      instructions: `${modelData.instructions ?? ""}\n\n${block}`.trimStart(),
    };
  }) as CallModelInputFilter;
}
