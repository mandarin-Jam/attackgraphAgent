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

/** `inform` 只注入上下文：不打断推理、不建节点、不产生回执。 */
function isNotice(kind: MailboxMessage["kind"]): boolean {
  return kind === "inform";
}

/**
 * Consume pending messages at the next model call. The recipient agent (or the
 * filter running on its behalf) writes the graph record before the model sees
 * the message, so pause/restart cannot silently drop the communication.
 */
export type FilterWithFinalize = CallModelInputFilter & {
  finalize?: () => Promise<void>;
};

export interface OperatorPending {
  /** The latest model turn was delivered an operator request. */
  pending: boolean;
  /** Any turn of this run was delivered an operator request (latched). */
  waiting?: boolean;
  /** The operator asked mid-turn; this turn must be a tool-free acknowledgement. */
  syntheticReply?: boolean;
}

/**
 * Wrap message delivery so the runtime learns, per model turn, whether the
 * operator was waiting on this turn. The final turn is the only one that
 * decides a run's answer: earlier turns are superseded by whatever the last
 * turn did.
 */
export function createOperatorTurnFilter(
  options: MessageDeliveryFilterOptions & { onTurn?: (pending: OperatorPending) => void },
): DeliveryFilter {
  const delivery = createMessageDeliveryFilter(options);
  // Latched for the run: once the operator was delivered, later turns still
  // count as "the operator is waiting" until a reply is written.
  let waiting = false;
  /** A turn was admitted that had seen no operator message; the next is a reply turn. */
  let syntheticArmed = false;
  const wrapper = (async (args) => {
    const before = delivery.operatorDelivered();
    // Was the operator already waiting when this turn was admitted? A turn that
    // delivers the operator's message for the first time will actually see it,
    // so it is never "synthetic" — otherwise the next turn would ask the agent
    // to acknowledge a message it already answered.
    const alreadyWaiting = syntheticArmed;
    const modelData = await delivery(args);
    // The record comes from the delivery pass itself, not from the rendered
    // instructions: rewriting the prompt must never disable the reply guard.
    const pending = delivery.operatorDelivered() > before;
    if (pending) waiting = true;
    const syntheticReply = pending && alreadyWaiting;
    syntheticArmed = !pending;
    options.onTurn?.({ pending, waiting, syntheticReply });
    if (!syntheticReply) return modelData;
    // The operator asked while the agent was mid-tool-chain. This turn was
    // admitted without the question, so it cannot answer it: hold tool calls
    // for one turn so the next model call answers first.
    return {
      ...modelData,
      instructions: `${modelData.instructions ?? ""}\n\n${SYNTHETIC_REPLY_INSTRUCTION}`.trimStart(),
    };
  }) as DeliveryFilter;
  wrapper.finalize = delivery.finalize;
  wrapper.operatorDelivered = delivery.operatorDelivered;
  return wrapper;
}

/**
 * Appended to a turn that was already admitted before the operator asked.
 * Tool calls are suppressed for exactly this turn; the next turn carries the
 * delivered message and answers it.
 */
export const SYNTHETIC_REPLY_INSTRUCTION = `## 操作者刚打断（必须处理）
操作者在你说完这句话的同时发来了消息，但本回合还没看到它。本回合：
1. 不要调用任何工具（包括图工具）；
2. 用 1–2 句说明你已收到，下一步会先回答操作者；
3. 结束本回合。下一回合你会收到操作者的原话，先完整答复，再继续任务。`;

/**
 * Final-run oracle: detect that the operator was waiting during this run, no
 * chat reply was written, and the final turn produced no text.
 *
 * `waiting` is latched by `createOperatorTurnFilter`, not the last-turn flag:
 * a retry consumes the operator message, yet the run still owes an answer.
 * Answering means either an explicit `communicate(target: user)` or any text
 * in the final turn — graph evidence alone does not count.
 */
export function createOperatorReplyGuard(options: {
  mailbox: Mailbox;
  agentId: string;
  /** Operator messages at or below this seq predate the run. */
  baselineSeq: () => number;
  waiting: () => boolean;
  finalTurn: () => Promise<string | undefined>;
}): () => Promise<string | undefined> {
  return async () => {
    if (!options.waiting()) return undefined;
    const { messages } = await options.mailbox.readAll();
    const baseline = options.baselineSeq();
    const replied = messages.some(
      (message) =>
        message.from === options.agentId &&
        message.to === USER_PARTICIPANT_ID &&
        message.seq > baseline,
    );
    if (replied) return undefined;
    const text = await finalTurnText(options.finalTurn);
    return text === undefined ? OPERATOR_REPLY_NUDGE : undefined;
  };
}

/** A `RunItem` wraps the raw model item in `rawItem`; plain items pass through. */
function unwrapItems(item: unknown): unknown {
  if (typeof item !== "object" || item === null) return item;
  const typed = item as { rawItem?: { type?: unknown } };
  // Only message items are wrapped in practice; function calls/outputs keep
  // their own shape so the "no text" verdict still holds for graph-only turns.
  return typed.rawItem?.type === "message" ? typed.rawItem : item;
}

/** Final assistant text if the turn produced any; `undefined` otherwise. */
async function finalTurnText(
  finalTurn: () => Promise<string | undefined>,
): Promise<string | undefined> {
  const body = await finalTurn();
  if (body === undefined) return undefined;
  let items: unknown;
  try {
    items = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!Array.isArray(items)) return undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    // The runner serializes `RunItem`s (`message_output_item` wrapping `rawItem`),
    // not raw Responses messages; unwrap so a real reply is not mistaken for one.
    const item = unwrapItems(items[index]) as {
      type?: unknown;
      role?: unknown;
      content?: unknown;
    } | null;
    if (item === null || typeof item !== "object") continue;
    if (item.type !== "message" || item.role !== "assistant") continue;
    const content = Array.isArray(item.content) ? item.content : [];
    const text = content
      .map((part) =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "output_text"
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .join("")
      .trim();
    if (text.length > 0) return text;
  }
  return undefined;
}

/**
 * Append the missing chat reply for the latest operator request. Called
 * deterministically at run end (never by the model), so a graph-only turn still
 * leaves a visible answer in the chat panel.
 */
export async function appendOperatorFallbackReply(options: {
  mailbox: Mailbox;
  agentId: string;
  agentName: string;
  chain: string;
  refs?: readonly string[];
}): Promise<MailboxMessage> {
  return options.mailbox.append({
    id: randomUUID(),
    from: options.agentId,
    fromName: options.agentName,
    fromChain: options.chain,
    fromRole: "composer",
    to: USER_PARTICIPANT_ID,
    toName: "操作者",
    kind: "reply",
    body: FALLBACK_REPLY_BODY,
    refs: [...new Set(options.refs ?? [])].slice(0, 8),
  });
}

export const FALLBACK_REPLY_BODY =
  "我已完成本轮的图维护，但还没有在对话里给出结论。请在右侧画布查看本轮记录，或补充问题，我会据此继续。";

/**
 * First action for any operator message. Pure questions must be answered in
 * the chat; only state changes may touch the graph. Graph maintenance is never
 * a reason to delay the answer.
 */
export const OPERATOR_ANSWER_FIRST = [
  "  提问（进展、结果、原因、是否可行）：只回答，不改图；除非答案本身就是新的已验证结论，才另起节点记录。",
  "  指令（继续、改方向、补做）：先用 1–2 句确认理解与下一步，再执行；执行中仍按判定树维护图。",
  "  两种情况下都要在对话区留下可见文字（communicate，target: user，kind: reply），不要等任务结束，也不要只用图更新代替答复。",
];

/**
 * Injected before a run retries because the operator was answered only on the
 * graph. This is a reminder appended to the existing turn, not a new task.
 */
export const OPERATOR_REPLY_NUDGE =
  "操作者在对话区提出了问题，但本轮只更新了攻击图，没有给出可见的文字答复。请先用 2–5 句话直接回答操作者（结论、依据、下一步），再继续其它动作；如果确实需要回执，调用 communicate（target: user，kind: reply）。";

export type DeliveryFilter = FilterWithFinalize & {
  /** How many operator messages this filter has handed to the model. */
  operatorDelivered: () => number;
};

export function createMessageDeliveryFilter(options: MessageDeliveryFilterOptions): DeliveryFilter {
  let focus: { communicationIds: string[]; suspendedIds: string[] } | undefined;
  /** Operator message ids handed to the model; separate from the rendered text. */
  const delivered = new Set<string>();
  let operatorDelivered = 0;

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
    if (direct.messages.length === 0) return modelData;
    const messages = [...direct.messages].sort((left, right) => left.seq - right.seq);

    const links = new GraphToolService(options.store);
    const operatorCount = messages.filter(isOperatorMessage).length;
    const noticeCount = messages.filter((message) => isNotice(message.kind)).length;
    const interruptions = messages.filter((message) => !isNotice(message.kind));
    // inform 只是上下文：只有真正需要处理的 request/reply 才挂起当前推理。
    const currentlyRunning =
      interruptions.length === 0
        ? []
        : options.store.projection().nodes.filter((node) => node.status === "running");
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
    const ordered = [
      ...messages.filter(isOperatorMessage),
      ...messages.filter((message) => !isOperatorMessage(message)),
    ];
    const blocks: string[] = [];
    const communicationIds: string[] = [];
    for (const message of ordered) {
      const operator = isOperatorMessage(message);
      const kind = message.kind;
      const content = message.body;
      const fromName = message.fromName ?? message.from;
      const fromChain = message.fromChain ?? "";
      const refs = message.refs.length > 0 ? message.refs : operator ? [] : [fromChain];
      // inform 是纯上下文：不建节点，也不占用 suspendedIds 的恢复名额。
      const notice = isNotice(kind);
      const node =
        notice || refs.length === 0
          ? undefined
          : await links.link({
              title: kind === "request" ? `通信请求：${fromName}` : `通信回复：${fromName}`,
              lines: [
                `类型：${kind}`,
                `消息：${clip(content, 1900)}`,
                ...(operator ? ["来源：操作者"] : [`来源 chain：${fromChain}`]),
              ],
              status: "running",
              refs,
              communicationKind: kind,
              // 没有记录的边，画布上就是一个孤岛；从锚点连一条边把它留在链上。
              ...(anchor === undefined ? {} : { after: anchor, connectFrom: anchor }),
              client_event_id: `msg:${message.id}:in`,
            });
      if (node !== undefined) communicationIds.push(node.id);
      blocks.push(
        operator
          ? [
              `- 来自 操作者（${kind}，${node === undefined ? "无图引用" : `节点 ${node.id}`}）【必须先答复】`,
              `  ${clip(content, 2000)}`,
              ...(refs.length === 0 ? [] : [`  来源引用：${refs.join(", ")}`]),
              "  第一件事：回答操作者。先判断这是提问还是指令。",
              ...OPERATOR_ANSWER_FIRST,
              ...(node === undefined
                ? ["  本条为通知/无图引用：未创建通信节点，也不会打断正在进行的推理。"]
                : [
                    `  处理完后把通信节点 ${node.id} 置为 success；被挂起的节点由运行时恢复，不要立即新建同义节点。`,
                  ]),
            ].join("\n")
          : [
              `- 来自 ${fromName}（${kind}${node === undefined ? "，通知" : `，节点 ${node.id}`}）`,
              `  ${clip(content, 2000)}`,
              node === undefined
                ? "  处理：inform 仅为上下文，不打断当前推理，无需回执；如确实需要答复再自行调用 communicate。"
                : `  处理：request 需要处理/答复；reply 是对你先前请求的答复。处理完后把节点 ${node?.id} 置为 success。是否回复由你决定（communicate，kind: reply）。`,
            ].join("\n"),
      );
    }

    for (const message of messages) {
      if (!isOperatorMessage(message) || delivered.has(message.id)) continue;
      delivered.add(message.id);
      operatorDelivered += 1;
    }

    if (direct.messages.length > 0) {
      const directMax = maxSeq(direct.messages);
      await options.mailbox.acknowledge(options.agentId, directMax);
      // Also mark the chain so composer's orphan scan can tell that a finished
      // agent already handled chain-addressed messages.
      if (options.chain.length > 0) await options.mailbox.acknowledge(options.chain, directMax);
    }
    focus = {
      communicationIds,
      suspendedIds: currentlyRunning.map((node) => node.id),
    };

    const header = [
      `## 待处理通信（${messages.length}）`,
      ...(operatorCount === 0
        ? []
        : [
            `其中 ${operatorCount} 条来自操作者，优先级最高：先按操作者指令调整执行轨迹，再处理其他通信。`,
          ]),
      ...(noticeCount === 0
        ? []
        : [`其中 ${noticeCount} 条是 inform 通知，仅作上下文参考，不影响当前推理。`]),
    ].join("\n");
    const block = `${header}\n${blocks.join("\n")}`;
    return {
      ...modelData,
      instructions: `${modelData.instructions ?? ""}\n\n${block}`.trimStart(),
    };
  }) as unknown as DeliveryFilter;
  filter.finalize = async () => settle(false);
  filter.operatorDelivered = () => operatorDelivered;
  return filter;
}
