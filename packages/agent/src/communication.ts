import { randomUUID } from "node:crypto";
import type { CommunicationRole, MailboxMessage } from "@attackgraph/shared";
import { AttackgraphError, RefsSchema, USER_PARTICIPANT_ID } from "@attackgraph/shared";
import {
  type CallModelInputFilter,
  type FunctionTool,
  type ModelInputData,
  type ToolInputParameters,
  tool,
} from "@openai/agents";
import { z } from "zod";
import { GraphToolService, type GraphToolStore } from "./graph-tools.js";
import type { Mailbox, MailboxParticipant } from "./mailbox.js";

/**
 * Agent-to-agent communication. Every agent of a task writes to the same
 * `Mailbox` (`messages/mailbox.jsonl`); graph effects stay separate: normal
 * messages create a sender node plus a recipient receipt, operator messages
 * create a single source-only node and never a receipt.
 */

export const COMMUNICATE_TOOL = "communicate";
/** Mailbox id of the operator; replies addressed here stay out of the agent log. */
export const USER_TARGET = USER_PARTICIPANT_ID;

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

function peerFrom(message: MailboxMessage): CommunicationPeer {
  return {
    id: message.to,
    name: message.toName ?? message.to,
    chain: message.toChain ?? "",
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
    if (target === "root") {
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
  mailbox: Mailbox;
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
    .describe("目标 agent 的 id、名称或 chain；回复操作者用 user"),
  kind: z.enum(["request", "reply", "inform"]).default("inform"),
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
      "向任意 agent 发送 request / reply / inform 消息。request 与 reply 成对，接收方会创建回执，inform 只是通知、不产生回执。回复操作者时 target 用 user。目标必须处于活跃状态（composer 始终活跃，user 可离线接收）。",
    parameters: CommunicationInputSchema,
    execute: async (input) => {
      const targetName = input.target;
      if (targetName === undefined) {
        throw new AttackgraphError("VALIDATION_ERROR", "communicate 必须指定 target");
      }
      const operator =
        targetName === USER_TARGET || targetName === "操作者"
          ? { id: USER_TARGET, name: "操作者", chain: "" }
          : undefined;
      const resolved = operator ??
        options.presence?.resolve(targetName) ?? {
          id: targetName,
          name: targetName,
          chain: targetName,
        };

      const refs = [...new Set(input.refs ?? [])].slice(0, 8);
      const id = options.idFactory?.() ?? randomUUID();

      const stored = await options.mailbox.append({
        id,
        from: options.sender.id,
        fromName: options.sender.name,
        fromChain: options.sender.chain,
        fromRole: options.sender.role,
        to: resolved.id,
        toName: resolved.name,
        toChain: resolved.chain,
        kind: input.kind,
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
  mailbox: Mailbox;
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

function maxSeq(messages: readonly MailboxMessage[]): number {
  return messages.reduce((max, message) => Math.max(max, message.seq), 0);
}

function isOperatorMessage(message: MailboxMessage): boolean {
  return message.from === USER_PARTICIPANT_ID;
}

function needsReceipt(kind: MailboxMessage["kind"]): boolean {
  return kind === "request" || kind === "reply";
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

  const participant: MailboxParticipant = { id: options.agentId, chain: options.chain };

  const filter = (async ({ modelData }: { modelData: ModelInputData }): Promise<ModelInputData> => {
    await settle(true);
    const direct = await options.mailbox.pendingFor(participant);
    const orphanRead =
      options.includeOrphans === true
        ? await options.mailbox.pendingOrphans(options.agentId, options.activeChain ?? (() => true))
        : undefined;

    const merged = new Map<string, MailboxMessage>();
    for (const message of direct.messages) merged.set(message.id, message);
    for (const message of orphanRead?.messages ?? []) {
      if (!merged.has(message.id)) merged.set(message.id, message);
    }
    const records = [...merged.values()].sort((left, right) => left.seq - right.seq);
    if (records.length === 0) return modelData;
    const messages = records;

    const links = new GraphToolService(options.store);
    const currentlyRunning = options.store
      .projection()
      .nodes.filter((node) => node.status === "running");
    for (const node of currentlyRunning) {
      await links.update({ id: node.id, status: "suspended" });
    }
    const operatorCount = messages.filter(isOperatorMessage).length;
    const ordered = [
      ...messages.filter(isOperatorMessage),
      ...messages.filter((message) => !isOperatorMessage(message)),
    ];
    const blocks: string[] = [];
    const communicationIds: string[] = [];
    for (const message of ordered) {
      const operator = isOperatorMessage(message);
      const kind = message.kind;
      const receipt = needsReceipt(kind);
      const content = message.body;
      const fromName = message.fromName ?? message.from;
      const fromChain = message.fromChain ?? "";
      const refs = message.refs.length > 0 ? message.refs : operator ? [] : [fromChain];
      if (refs.length === 0 && !operator) {
        throw new AttackgraphError("VALIDATION_ERROR", "通信消息缺少来源引用", {
          message: message.id,
        });
      }
      const node =
        refs.length === 0
          ? undefined
          : await links.link({
              title:
                kind === "request"
                  ? `通信请求：${fromName}`
                  : kind === "reply"
                    ? `通信回执：${fromName}`
                    : `通信通知：${fromName}`,
              lines: [
                `类型：${kind}`,
                `消息：${clip(content, 1900)}`,
                ...(operator ? ["来源：操作者"] : [`来源 chain：${fromChain}`]),
              ],
              status: "running",
              refs,
              // request/inform are the sender's message and belong to the
              // inference chain; reply is the receipt for the message this
              // agent is handling and anchors to the node it interrupted.
              communicationKind: kind,
              client_event_id: receipt ? `msg:${message.id}:receipt` : `msg:${message.id}:in`,
            });
      if (node !== undefined) communicationIds.push(node.id);
      blocks.push(
        operator
          ? [
              `- 来自 操作者（${kind}，${node === undefined ? "无图引用" : `节点 ${node.id}`}）【最高优先级】`,
              `  ${clip(content, 2000)}`,
              ...(refs.length === 0 ? [] : [`  来源引用：${refs.join(", ")}`]),
              "  处理：这是操作者下达的最新指令，优先级高于当前计划和其他通信。",
              "  立即按其中要求调整执行轨迹；与现有计划冲突时以该指令为准。",
              "  若需要回复或确认，先调用 communicate（target: user，kind: reply，refs 使用上面的来源引用），再继续其他动作，不要等任务结束。",
              ...(node === undefined
                ? ["  本消息没有图引用，未创建通信节点。"]
                : [
                    `  处理完后把通信节点 ${node.id} 置为 success；被挂起的节点由运行时恢复，不要立即新建同义节点。`,
                    receipt
                      ? "  request/reply 已按 kind 创建回执节点。"
                      : "  inform 仅为通知，不产生回执。",
                  ]),
            ].join("\n")
          : [
              `- 来自 ${fromName}（${kind}，节点 ${node?.id}）`,
              `  ${clip(content, 2000)}`,
              receipt
                ? `  处理：已创建回执；request 视为需要处理/答复，reply 作为对 request 的答复。处理完后把节点 ${node?.id} 置为 success。`
                : `  处理：inform 仅为通知/上下文，不产生回执。处理完后把节点 ${node?.id} 置为 success。`,
            ].join("\n"),
      );
    }

    if (direct.messages.length > 0) {
      const directMax = maxSeq(direct.messages);
      await options.mailbox.acknowledge(options.agentId, directMax);
      // Also mark the chain so root's orphan scan can tell that a finished
      // agent already handled chain-addressed messages.
      if (options.chain.length > 0) await options.mailbox.acknowledge(options.chain, directMax);
    }
    if (orphanRead !== undefined && orphanRead.messages.length > 0) {
      await options.mailbox.acknowledgeOrphans(options.agentId, maxSeq(orphanRead.messages));
    }
    focus = {
      communicationIds,
      suspendedIds: currentlyRunning.map((node) => node.id),
    };

    const header =
      operatorCount === 0
        ? `## 待处理通信（${messages.length}）`
        : `## 待处理通信（${messages.length}）\n其中 ${operatorCount} 条来自操作者，优先级最高：先按操作者指令调整执行轨迹，再处理其他通信。`;
    const block = `${header}\n${blocks.join("\n")}`;
    return {
      ...modelData,
      instructions: `${modelData.instructions ?? ""}\n\n${block}`.trimStart(),
    };
  }) as FilterWithFinalize;
  filter.finalize = async () => settle(false);
  return filter;
}
