import { z } from "zod";
import { MAX_MESSAGE_BODY } from "./mailbox.js";
import { RefSchema } from "./refs.js";

/**
 * 会话记录：一个任务里发生的每一件可展示的事。
 *
 * 所有记录共享一个日志文件 `conversation.jsonl`：
 *
 * - `message` — 参与者之间的一句话（操作者指令、agent 之间的交流）。
 *   是否投递、是否要回复，由消息内容语义决定，不再由 `kind` 枚举预先规定；
 *   读侧按游标增量消费 `to` 指向自己的记录。
 * - `thought` / `tool` / `output` — 模型的推理、工具调用与文本，**仅展示**：
 *   给操作者看的，不会投递给任何 agent。
 *
 * 用 `kind` 区分这两种展示形态，从而让展示逻辑不依赖投递语义，
 * 投递逻辑也不必猜测哪些记录该跳过。
 */

export const CONVERSATION_KINDS = ["message", "thought", "tool", "output"] as const;

export const ConversationKindSchema = z.enum(CONVERSATION_KINDS);

export type ConversationKind = z.infer<typeof ConversationKindSchema>;

/** 唯一可投递的类别：参与者之间的一句话。 */
export const DELIVERABLE_KINDS = ["message"] as const;

export function isDeliverableKind(kind: ConversationKind): boolean {
  return kind === "message";
}

/** Kinds the runtime writes on the model's behalf. */
export function isDisplayOnlyKind(kind: ConversationKind): boolean {
  return !isDeliverableKind(kind);
}

export const CONVERSATION_ROLES = ["composer", "task"] as const;

export const ConversationRoleSchema = z.enum(CONVERSATION_ROLES);

export type ConversationRole = z.infer<typeof ConversationRoleSchema>;

/** The operator: reads everything, writes requests. Never an agent id. */
export const OPERATOR_ID = "user";

/**
 * Room address of a task's group chat. An operator message without a mention is
 * addressed here; every active agent is delivered it.
 */
export const ROOM_ID = "group";

export const ConversationEntrySchema = z.strictObject({
  id: z.string().min(1).max(128),
  /** Monotonic position in `conversation.jsonl`. */
  seq: z.number().int().min(1),
  kind: ConversationKindSchema,
  /** Sender participant: an agent id, or `user`. */
  from: z.string().min(1).max(128),
  /**
   * Recipient: an agent id, `group` for a room-wide message, or `user` for an
   * answer. Display-only records are addressed to `user` — the operator is
   * their only reader.
   */
  to: z.string().min(1).max(128),
  body: z.string().min(1).max(MAX_MESSAGE_BODY),
  refs: z.array(RefSchema).max(16).default([]),
  /** Display metadata: sender's chain and role, used for avatars and filters. */
  fromName: z.string().min(1).max(128).optional(),
  fromChain: z.string().max(256).optional(),
  fromRole: ConversationRoleSchema.optional(),
  toName: z.string().min(1).max(128).optional(),
  toChain: z.string().max(256).optional(),
  /**
   * One agent turn: its reasoning/tool records and the text that closes it
   * share this id, so the panel nests process records under the answer.
   */
  turnId: z.string().min(1).max(128).optional(),
  /** Operator announcement (no mention): delivered to every active agent. */
  broadcast: z.boolean().optional(),
  createdAt: z.iso.datetime(),
});

export type ConversationEntry = z.infer<typeof ConversationEntrySchema>;

/**
 * Read-side schema for legacy logs: accepts the old `proxy` role, `user-proxy`
 * address, and the retired `request` / `reply` / `inform` kinds, then
 * normalizes them to the current shape. New writes never produce these.
 */
export const StoredConversationEntrySchema = ConversationEntrySchema.extend({
  fromRole: z.union([ConversationRoleSchema, z.literal("proxy")]).optional(),
})
  .extend({ kind: z.string().min(1) })
  .transform((entry): ConversationEntry => {
    const fromOperator = entry.from === "user-proxy" || entry.fromRole === "proxy";
    const toOperator = entry.to === "user-proxy";
    const legacyKind =
      entry.kind !== "message" &&
      entry.kind !== "thought" &&
      entry.kind !== "tool" &&
      entry.kind !== "output";
    if (!fromOperator && !toOperator && !legacyKind) return entry as ConversationEntry;
    const { fromRole: _legacy, ...rest } = entry;
    return ConversationEntrySchema.parse({
      ...rest,
      ...(legacyKind ? { kind: "message" } : {}),
      ...(fromOperator ? { from: OPERATOR_ID, fromName: entry.fromName ?? "操作者" } : {}),
      ...(toOperator ? { to: OPERATOR_ID, toName: entry.toName ?? "操作者" } : {}),
    });
  });

export const ConversationAppendSchema = ConversationEntrySchema.omit({
  seq: true,
  createdAt: true,
}).extend({
  /** Optional so callers can keep a deterministic id for graph event ids. */
  id: z.string().min(1).max(128).optional(),
  refs: z.array(RefSchema).max(16).optional(),
});

export type ConversationAppend = z.input<typeof ConversationAppendSchema>;

export const ConversationCursorSchema = z.record(z.string(), z.number().int().min(0));

export type ConversationCursor = z.infer<typeof ConversationCursorSchema>;
