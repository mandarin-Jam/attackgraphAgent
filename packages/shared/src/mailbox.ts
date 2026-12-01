import { z } from "zod";
import { RefSchema } from "./refs.js";

/**
 * Inter-agent messages. Two kinds matter for the delegation model:
 *
 * - `result`  a sub-agent finished its task and reports the outcome.
 * - `request` a sub-agent hit a problem outside its remit; root handles it.
 *
 * `reply` is root's answer to a `request`. Nothing else crosses between root
 * and a sub-agent — root does not supervise in-flight work.
 */
export const MESSAGE_KINDS = ["result", "request", "reply"] as const;

export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const MessageKindSchema = z.enum(MESSAGE_KINDS);

export const MAX_MESSAGE_BODY = 8000;

export const MailboxMessageSchema = z.strictObject({
  id: z.string().min(1).max(128),
  /** Monotonic position in `mailbox.jsonl`; readers resume from their cursor. */
  seq: z.number().int().min(1),
  from: z.string().min(1).max(128),
  to: z.string().min(1).max(128),
  kind: MessageKindSchema,
  body: z.string().min(1).max(MAX_MESSAGE_BODY),
  /** Graph nodes backing this message, so root can cite them in the feedback canvas. */
  refs: z.array(RefSchema).max(16).default([]),
  /** Set on `reply` to point at the `request` it answers. */
  replyTo: z.string().min(1).max(128).optional(),
  createdAt: z.iso.datetime(),
});

export type MailboxMessage = z.infer<typeof MailboxMessageSchema>;

export const MailboxCursorSchema = z.record(z.string(), z.number().int().min(0));

export type MailboxCursor = z.infer<typeof MailboxCursorSchema>;

export const MailboxAppendSchema = MailboxMessageSchema.omit({
  id: true,
  seq: true,
  createdAt: true,
}).extend({
  // Optional on input so callers can omit an empty ref list; the stored
  // message always carries an array.
  refs: z.array(RefSchema).max(16).optional(),
});

export type MailboxAppend = z.input<typeof MailboxAppendSchema>;
