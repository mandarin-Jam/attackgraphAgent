import { randomUUID } from "node:crypto";
import type { ConversationEntry, ConversationRole } from "@attackgraph/shared";
import { AttackgraphError, RefsSchema } from "@attackgraph/shared";
import {
  type CallModelInputFilter,
  type FunctionTool,
  type ModelInputData,
  type ToolInputParameters,
  tool,
} from "@openai/agents";
import { z } from "zod";
import type { Conversation, ConversationParticipant } from "./conversation.js";
import { GraphToolService, type GraphToolStore } from "./graph-tools.js";

/**
 * Agent-to-agent communication.
 *
 * Every agent of a task writes into the same `Conversation`. Graph effects stay
 * separate: a delivered message creates a sender node plus a recipient receipt.
 * Delivery reads the same log through `Conversation.pendingFor`, which ignores
 * display-only records (reasoning, tool calls, text). This tool is agent-to-agent
 * only; it carries no operator semantics and no message-kind taxonomy.
 */

export const COMMUNICATE_TOOL = "communicate";

export interface CommunicationParticipant {
  id: string;
  name: string;
  chain: string;
  role: ConversationRole;
}

export interface CommunicationPeer {
  id: string;
  name: string;
  chain: string;
}

function peerFrom(entry: ConversationEntry): CommunicationPeer {
  return {
    id: entry.to,
    name: entry.toName ?? entry.to,
    chain: entry.toChain ?? "",
  };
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
    if (target === "composer") {
      const composer = [...this.agents.values()].find((agent) => agent.role === "composer");
      if (composer !== undefined) return composer;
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
  conversation: Conversation;
  sender: CommunicationParticipant;
  presence?: AgentPresence;
  idFactory?: () => string;
}

const CommunicationInputSchema = z.strictObject({
  target: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe("目标 agent 的 id、名称或 chain（仅 agent 之间）"),
  message: z.string().trim().min(1).max(8000).describe("要传递的信息或委托内容"),
  refs: RefsSchema.max(8).optional().describe("可选：附加来源引用（chain 或 chain/node）"),
});

export interface CommunicationToolResult {
  message_id: string;
  target: CommunicationPeer;
}

/** Build the single communication tool shared by every agent. */
export function createCommunicationTool(
  options: CommunicationToolOptions,
): FunctionTool<unknown, ToolInputParameters, unknown> {
  return tool({
    name: COMMUNICATE_TOOL,
    description:
      "向其他 agent 发送一条消息。目标必须处于活跃状态（composer 始终活跃）。这是仅在 agent 之间使用的通信工具。" +
      "消息没有预设类型：需要对方处理或答复时，在正文里说明期望的响应；只是同步信息时直接写清楚即可。" +
      "接收方会读到你的消息并按内容决定是否回应；消息会留下一个 communication 节点记录这次交流。" +
      "只发送必要的信息，不要发进度、不要发确认请求。",
    parameters: CommunicationInputSchema,
    execute: async (input) => {
      const targetName = input.target;
      if (targetName === undefined) {
        throw new AttackgraphError("VALIDATION_ERROR", "communicate 必须指定 target");
      }
      const resolved = options.presence?.resolve(targetName) ?? {
        id: targetName,
        name: targetName,
        chain: targetName,
      };

      const refs = [...new Set(input.refs ?? [])].slice(0, 8);
      const id = options.idFactory?.() ?? randomUUID();

      const stored = await options.conversation.append({
        id,
        from: options.sender.id,
        fromName: options.sender.name,
        fromChain: options.sender.chain,
        fromRole: options.sender.role,
        to: resolved.id,
        toName: resolved.name,
        toChain: resolved.chain,
        kind: "message",
        body: input.message,
        refs,
      });

      const result: CommunicationToolResult = {
        message_id: stored.id,
        target: peerFrom(stored),
      };
      return JSON.stringify(result);
    },
  });
}

export interface MessageDeliveryFilterOptions {
  conversation: Conversation;
  agentId: string;
  chain: string;
  store: GraphToolStore;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function maxSeq(messages: readonly ConversationEntry[]): number {
  return messages.reduce((max, message) => Math.max(max, message.seq), 0);
}

/**
 * Consume pending messages at the next model call. The recipient agent (or the
 * filter running on its behalf) writes the graph record before the model sees
 * the message, so pause/restart cannot silently drop the communication.
 */
export type DeliveryFilter = CallModelInputFilter & {
  finalize?: () => Promise<void>;
};

export function createMessageDeliveryFilter(options: MessageDeliveryFilterOptions): DeliveryFilter {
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

  const participant: ConversationParticipant = { id: options.agentId, chain: options.chain };

  const filter = (async ({ modelData }: { modelData: ModelInputData }): Promise<ModelInputData> => {
    await settle(true);
    const direct = await options.conversation.pendingFor(participant);
    if (direct.entries.length === 0) return modelData;
    const messages = [...direct.entries].sort((left, right) => left.seq - right.seq);

    const links = new GraphToolService(options.store);
    // 所有可投递消息都是有内容的交流：挂起当前推理，处理完再恢复。
    const currentlyRunning = options.store
      .projection()
      .nodes.filter((node) => node.status === "running");
    for (const node of currentlyRunning) {
      await links.update({ id: node.id, status: "suspended" });
    }
    // 通信节点是旁路：挂到本 agent 在这个 chain 上最新的推理节点之后。
    // `nodes` 已按创建顺序排列，因此从后往前找最近的、非通信、未归档节点。
    const nodes = options.store.projection().nodes;
    let anchor: string | undefined;
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index];
      if (node === undefined) continue;
      if (node.archived === true || node.type === "communication") continue;
      anchor = node.id;
      break;
    }
    const blocks: string[] = [];
    const communicationIds: string[] = [];
    for (const message of messages) {
      const content = message.body;
      const fromName = message.fromName ?? message.from;
      const fromChain = message.fromChain ?? "";
      // 显式 refs 优先；否则用来源 chain。操作者没有来源 chain（空串），无法构成合法引用，
      // 此时跳过通信节点，而不是写入空 ref 让整轮因 `invalid ref` 失败。
      const refs = message.refs.length > 0 ? message.refs : fromChain === "" ? [] : [fromChain];
      const node =
        refs.length === 0
          ? undefined
          : await links.link({
              title: `通信：${fromName}`,
              lines: [`消息：${clip(content, 1900)}`, `来源 chain：${fromChain}`],
              status: "running",
              refs,
              communicationKind: "message",
              // 没有记录的边，画布上就是一个孤岛；从锚点连一条边把它留在链上。
              ...(anchor === undefined ? {} : { after: anchor, connectFrom: anchor }),
              client_event_id: `msg:${message.id}:in`,
            });
      if (node !== undefined) communicationIds.push(node.id);
      blocks.push(
        [
          `- 来自 ${fromName}${node === undefined ? "（无图引用）" : `（节点 ${node.id}）`}`,
          `  ${clip(content, 2000)}`,
          node === undefined
            ? "  处理：按内容判断是否需要回应；无需回应时当作上下文即可。"
            : `  处理：按内容判断是请求还是通知；需要回应时自行调用 communicate。处理完后用 graph_update 把节点 ${node.id} 的 status 更新为 success。`,
        ].join("\n"),
      );
    }

    if (direct.entries.length > 0) {
      const directMax = maxSeq(direct.entries);
      await options.conversation.acknowledge(options.agentId, directMax);
      // Also mark the chain so composer's orphan scan can tell that a finished
      // agent already handled chain-addressed messages.
      if (options.chain.length > 0)
        await options.conversation.acknowledge(options.chain, directMax);
    }
    focus = {
      communicationIds,
      suspendedIds: currentlyRunning.map((node) => node.id),
    };

    const header = `## 待处理通信（${messages.length}）`;
    const block = `${header}\n${blocks.join("\n")}`;
    return {
      ...modelData,
      instructions: `${modelData.instructions ?? ""}\n\n${block}`.trimStart(),
    };
  }) as unknown as DeliveryFilter;
  filter.finalize = async () => settle(false);
  return filter;
}
