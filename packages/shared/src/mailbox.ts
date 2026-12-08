import { z } from "zod";
import { RefSchema } from "./refs.js";

/**
 * Inter-agent messages. `request` and `reply` form a pair; `inform` is a
 * standalone notice. Any role may send any kind to any role.
 */
export const MESSAGE_KINDS = ["request", "reply", "inform"] as const;

export const MessageKindSchema = z.enum(MESSAGE_KINDS);

export type MessageKind = z.infer<typeof MessageKindSchema>;

/** Reserved mailbox id for the operator; only the server writes it. */
export const USER_PARTICIPANT_ID = "user";

/**
 * Live agent roles. `proxy` was removed: operator messages are written by the
 * server as `user` and routed from their node references, not relayed by an
 * agent. Legacy mailbox lines may still contain `proxy`; readers normalize it.
 */
export const COMMUNICATION_ROLES = ["composer", "task"] as const;

export const CommunicationRoleSchema = z.enum(COMMUNICATION_ROLES);

export type CommunicationRole = z.infer<typeof CommunicationRoleSchema>;

export const MAX_MESSAGE_BODY = 8000;

export const MailboxMessageSchema = z.strictObject({
  id: z.string().min(1).max(128),
  /** Monotonic position in `mailbox.jsonl`; readers resume from their cursor. */
  seq: z.number().int().min(1),
  from: z.string().min(1).max(128),
  to: z.string().min(1).max(128),
  kind: MessageKindSchema,
  body: z.string().min(1).max(MAX_MESSAGE_BODY),
  /** Graph nodes backing this message, so composer can cite them in the feedback canvas. */
  refs: z.array(RefSchema).max(16).default([]),
  /** Set on `reply` to point at the `request` it answers. */
  replyTo: z.string().min(1).max(128).optional(),
  /** Fan-out group: one operator message delivered to several chains. */
  groupId: z.string().min(1).max(128).optional(),
  /** Operator announcement (no `@agent`): delivered to every active agent. */
  broadcast: z.boolean().optional(),
  /** Display/routing metadata for participants that are not live agents. */
  fromName: z.string().min(1).max(128).optional(),
  fromChain: z.string().max(256).optional(),
  fromRole: CommunicationRoleSchema.optional(),
  toName: z.string().min(1).max(128).optional(),
  toChain: z.string().max(256).optional(),
  createdAt: z.iso.datetime(),
});

export type MailboxMessage = z.infer<typeof MailboxMessageSchema>;

/**
 * Read-side schema: accepts the legacy `proxy` role and `user-proxy` address,
 * then normalizes them to the operator participant. New writes never produce
 * these values.
 */
export const StoredMailboxMessageSchema = MailboxMessageSchema.extend({
  fromRole: z.union([CommunicationRoleSchema, z.literal("proxy")]).optional(),
}).transform((message): MailboxMessage => {
  const fromOperator = message.from === "user-proxy" || message.fromRole === "proxy";
  const toOperator = message.to === "user-proxy";
  if (!fromOperator && !toOperator) return message as MailboxMessage;
  const { fromRole: _legacyRole, ...rest } = message;
  return MailboxMessageSchema.parse({
    ...rest,
    ...(fromOperator ? { from: USER_PARTICIPANT_ID, fromName: message.fromName ?? "操作者" } : {}),
    ...(toOperator ? { to: USER_PARTICIPANT_ID, toName: message.toName ?? "操作者" } : {}),
  });
});

export const MailboxCursorSchema = z.record(z.string(), z.number().int().min(0));

export type MailboxCursor = z.infer<typeof MailboxCursorSchema>;

export const MailboxAppendSchema = MailboxMessageSchema.omit({
  seq: true,
  createdAt: true,
}).extend({
  /** Optional so callers can keep a deterministic id for graph event ids. */
  id: z.string().min(1).max(128).optional(),
  // Optional on input so callers can omit an empty ref list; the stored
  // message always carries an array.
  refs: z.array(RefSchema).max(16).optional(),
});

export type MailboxAppend = z.input<typeof MailboxAppendSchema>;
