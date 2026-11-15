import { z } from "zod";
import { NodeIdSchema } from "./refs.js";

/**
 * Read-only, ephemeral Q&A about one operator annotation. The conversation
 * never touches the event log or the graph projection.
 */

export const NOTE_DISCUSSION_MAX_MESSAGE_CHARS = 4000;
export const NOTE_DISCUSSION_MAX_MESSAGES = 40;

export const NoteDiscussionMessageSchema = z.strictObject({
  role: z.enum(["user", "assistant"]),
  content: z.string().min(1).max(NOTE_DISCUSSION_MAX_MESSAGE_CHARS),
});

export type NoteDiscussionMessage = z.infer<typeof NoteDiscussionMessageSchema>;

/** First turn: the client names the note, the server builds frozen context. */
export const NoteDiscussionStartInputSchema = z.strictObject({
  noteId: NodeIdSchema,
});

export type NoteDiscussionStartInput = z.infer<typeof NoteDiscussionStartInputSchema>;

/** Follow-up turn inside an existing discussion session. */
export const NoteDiscussionMessageInputSchema = z.strictObject({
  content: z.string().trim().min(1).max(NOTE_DISCUSSION_MAX_MESSAGE_CHARS),
});

export type NoteDiscussionMessageInput = z.infer<typeof NoteDiscussionMessageInputSchema>;

export interface NoteDiscussionStartResult {
  sessionId: string;
  message: string;
  /** True when the user proxy forwarded this turn to the task agent. */
  forwarded?: boolean;
}

export interface NoteDiscussionReplyResult {
  message: string;
  /** True when the user proxy forwarded this turn to the task agent. */
  forwarded?: boolean;
}
