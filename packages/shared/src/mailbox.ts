/**
 * Shared participant constants.
 *
 * The mailbox transport was removed: conversation display and agent delivery
 * are now one log (`./conversation.ts`) that distinguishes the two by kind.
 * This file keeps only the identity primitives, so both sides agree on who the
 * operator and the room are.
 */

/** Reserved id for the operator; only the server writes on its behalf. */
export const USER_PARTICIPANT_ID = "user";

/** Room address of a task's group chat (one task = one room). */
export const GROUP_CHAT_ID = "group";

/** Longest body the conversation log accepts for one record. */
export const MAX_MESSAGE_BODY = 8000;
