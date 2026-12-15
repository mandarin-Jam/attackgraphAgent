import { randomUUID } from "node:crypto";
import {
  type ConversationAppend,
  type ConversationRole,
  extractNodeRefs,
  MAX_MESSAGE_BODY,
  USER_PARTICIPANT_ID,
} from "@attackgraph/shared";
import type { TaskTurn } from "./task-executor.js";

/**
 * Map one structured agent turn onto conversation records.
 *
 * The turn is the runtime's own account of what the model did — reasoning, the
 * tools it ran with their inputs/outputs, and the text it produced. All three
 * are display-only kinds: the operator sees them, no agent is delivered them.
 *
 * Ordering is intentional: reasoning first, then tools in call order, then the
 * text that closes the turn, so the timeline reads like the run did.
 */

export const THOUGHT_MAX_CHARS = MAX_MESSAGE_BODY;
export const TOOL_MAX_CHARS = MAX_MESSAGE_BODY;

export interface TurnRecordOptions {
  /** Identity of the agent that produced the turn. */
  agentId: string;
  /** Display name (chain/agent label) shown in the panel. */
  agentName: string;
  /** Home chain of the agent, surfaced as `fromChain` on the conversation records. */
  chain?: string;
  role?: ConversationRole;
  /**
   * Groups this turn's process records with the text that closes it. Generated
   * when omitted, so callers that do not care still get grouping in the UI.
   */
  turnId?: string;
  /**
   * Resolves a cited `chain/node` to its full ref. Return `undefined` to drop a
   * citation (for example a chain this task cannot address).
   */
  resolveRef?: (nodeRef: string, chain: string) => string | undefined;
}

/**
 * The node refs a reply cites, in order of first mention. These become the
 * answer's `refs`, which the chat renders as chips that jump to the node.
 */
export function citedNodeRefs(
  text: string,
  resolveRef: (nodeRef: string, chain: string) => string | undefined = (ref) => ref,
): string[] {
  const refs: string[] = [];
  for (const nodeRef of extractNodeRefs(text)) {
    const ref = resolveRef(nodeRef, nodeRef.slice(0, nodeRef.indexOf("/")));
    if (ref !== undefined && !refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

function clip(value: string, max: number): string {
  const text = value.trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Split one thought into log-sized chunks instead of truncating it.
 *
 * The body cap is a storage limit, not a display decision: silently dropping
 * the tail of a long reasoning trace is exactly the "推理过程不全" the operator
 * reports. Chunks prefer a paragraph (or line) boundary so the panel still
 * reads naturally across records.
 */
export function chunkThought(text: string, max = THOUGHT_MAX_CHARS): string[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  if (trimmed.length <= max) return [trimmed];

  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const cut =
      Math.max(
        window.lastIndexOf("\n\n"),
        window.lastIndexOf("\n"),
        window.lastIndexOf("。"),
        window.lastIndexOf(". "),
      ) + 1;
    const at = cut > max / 2 ? cut : max;
    chunks.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest !== "") chunks.push(rest);
  return chunks.filter((chunk) => chunk !== "");
}

/** A tool record body: the tool name on its own line, then input and output. */
export function formatToolBody(call: TaskTurn["toolCalls"][number]): string {
  const lines = [`\`${call.name}\``];
  if (call.inputSummary !== "") lines.push(`输入：${call.inputSummary}`);
  if (call.outputSummary !== "") lines.push(`输出：${call.outputSummary}`);
  return clip(lines.join("\n"), TOOL_MAX_CHARS);
}

/**
 * True when a reply is just an echo of the tool calls it accompanies, e.g.
 * "`exec_command`\n输入：{...}" — process narration, not an answer. Only applied
 * on tool-bearing turns, so a genuine answer that mentions a tool still counts.
 */
export function isToolEcho(reply: string, hasTools: boolean): boolean {
  if (!hasTools) return false;
  const text = reply.trim();
  if (text === "") return false;
  // Leading backticked tool name, or a bare `输入：`/`输出：` transcript.
  return /^`[^`\n]+`/.test(text) || /^(输入|输出)：/.test(text);
}

/**
 * Build the conversation records for one turn. Empty slices produce no record,
 * so a call that only ran tools never leaves a hollow `thought` behind.
 */
export function turnToConversationRecords(
  turn: TaskTurn,
  options: TurnRecordOptions,
): ConversationAppend[] {
  const fromChain = options.chain === undefined ? {} : { fromChain: options.chain };
  const role = options.role === undefined ? {} : { fromRole: options.role };
  const records: ConversationAppend[] = [];
  // Display-only records are addressed to the operator: they are the only reader.
  const to = USER_PARTICIPANT_ID;
  const toName = "操作者";
  const turnId = options.turnId ?? randomUUID();

  for (const thought of turn.thoughts) {
    // Long reasoning is chunked, never truncated.
    for (const body of chunkThought(thought)) {
      records.push({
        from: options.agentId,
        fromName: options.agentName,
        to,
        kind: "thought",
        body,
        turnId,
        ...fromChain,
        ...role,
      });
    }
  }

  for (const call of turn.toolCalls) {
    // Tool records power the "工具调用 N" counter only; they never render as a
    // conversation bubble.
    records.push({
      from: options.agentId,
      fromName: options.agentName,
      to,
      toName,
      kind: "tool",
      body: formatToolBody(call),
      turnId,
      ...fromChain,
      ...role,
    });
  }

  // Every answer the model produces is recorded; nothing suppresses output —
  // except a "reply" that is only a tool-call echo (the model restating what it
  // just ran). That is process, not an answer: the tool record already covers
  // it, and rendering it as the reply shows raw commands in the chat.
  const output = turn.reply.trim();
  if (output !== "" && !isToolEcho(output, turn.toolCalls.length > 0)) {
    const refs = citedNodeRefs(output, options.resolveRef);
    records.push({
      from: options.agentId,
      fromName: options.agentName,
      to,
      toName,
      kind: "output",
      body: clip(output, MAX_MESSAGE_BODY),
      turnId,
      ...(refs.length === 0 ? {} : { refs }),
      ...fromChain,
      ...role,
    });
  }

  return records;
}
