import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  AGENT_MESSAGE_LOG,
  buildNoteDiscussionContext,
  buildUserProxyInstructions,
  createUserProxyDiscussant,
  NOTE_DISCUSSION_OPENING_PROMPT,
  type NoteDiscussant,
  type NoteDiscussantResult,
  type UserProxyWiring,
} from "@attackgraph/agent";
import {
  AttackgraphError,
  type GraphProjection,
  type ModelProviderSettings,
  NOTE_DISCUSSION_MAX_MESSAGES,
  type NoteDiscussionMessage,
  type NoteDiscussionMessageInput,
  type NoteDiscussionReplyResult,
  type NoteDiscussionStartInput,
  type NoteDiscussionStartResult,
  type TaskRecord,
} from "@attackgraph/shared";

/** Sessions are ephemeral: memory only, never written to the event log. */

/** Factory receives the wiring needed to forward to the corresponding agent. */
export type NoteDiscussantFactory = (task: TaskRecord, wiring: UserProxyWiring) => NoteDiscussant;

/** Default runtime wiring: one user-proxy discussant bound to the task model. */
export function createModelNoteDiscussantFactory(
  config?: ModelProviderSettings,
): NoteDiscussantFactory {
  return (task, wiring) =>
    createUserProxyDiscussant(task.model, wiring, config === undefined ? {} : { config });
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_SESSIONS_PER_TASK = 8;
const SWEEP_INTERVAL_MS = 60 * 1000;

interface DiscussionSession {
  id: string;
  taskId: string;
  chain: string;
  noteId: string;
  instructions: string;
  discussant: NoteDiscussant;
  history: NoteDiscussionMessage[];
  busy: boolean;
  controller: AbortController | undefined;
  updatedAt: number;
}

export interface NoteDiscussionServiceOptions {
  /** Built per session so each proxy keeps its identity across turns. */
  discussantFactory: NoteDiscussantFactory;
  taskFor: (taskId: string) => TaskRecord;
  projectionFor: (taskId: string, chain: string) => Promise<GraphProjection>;
  now?: () => number;
  ttlMs?: number;
  maxSessionsPerTask?: number;
  maxMessages?: number;
  idFactory?: () => string;
}

function abortError(): Error {
  const error = new Error("讨论请求已取消");
  error.name = "AbortError";
  return error;
}

/**
 * Read-only multi-turn discussion for operator annotations. The frozen graph
 * context is captured once when the note is created; follow-ups reuse it so
 * the conversation cannot drift with later canvas progress.
 */
export class NoteDiscussionService {
  private readonly options: NoteDiscussionServiceOptions;
  private readonly sessions = new Map<string, DiscussionSession>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(options: NoteDiscussionServiceOptions) {
    this.options = options;
    this.sweepTimer = setInterval(() => this.sweepExpired(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private ttlMs(): number {
    return this.options.ttlMs ?? DEFAULT_TTL_MS;
  }

  /** Drop sessions idle beyond the TTL; aborts any in-flight generation. */
  sweepExpired(now = this.now()): void {
    const cutoff = now - this.ttlMs();
    for (const session of [...this.sessions.values()]) {
      if (session.updatedAt > cutoff) continue;
      session.controller?.abort("session-expired");
      this.sessions.delete(session.id);
    }
  }

  /**
   * Create a session and answer the opening turn. The project is read once:
   * the returned context is frozen for the rest of this conversation.
   */
  async start(
    taskId: string,
    chain: string,
    input: NoteDiscussionStartInput,
    signal: AbortSignal,
  ): Promise<NoteDiscussionStartResult> {
    const task = this.options.taskFor(taskId);
    const projection = await this.options.projectionFor(taskId, chain);
    const context = buildNoteDiscussionContext(projection, input.noteId);
    const rootChain = task.chains[0] ?? chain;
    const target =
      chain === rootChain
        ? { id: "root", name: "root", chain: rootChain }
        : { id: chain, name: chain, chain };
    const wiring: UserProxyWiring = {
      target,
      messageBusPath: join(task.runDir, AGENT_MESSAGE_LOG),
      noteRef: `${chain}/${context.noteId}`,
    };

    this.sweepExpired();
    this.evictForTask(taskId);

    const session: DiscussionSession = {
      id: this.options.idFactory?.() ?? randomUUID(),
      taskId,
      chain,
      noteId: input.noteId,
      instructions: buildUserProxyInstructions(context, target),
      discussant: this.options.discussantFactory(task, wiring),
      history: [{ role: "user", content: NOTE_DISCUSSION_OPENING_PROMPT }],
      busy: false,
      controller: undefined,
      updatedAt: this.now(),
    };
    this.sessions.set(session.id, session);

    try {
      const result = await this.generate(session, signal);
      return {
        sessionId: session.id,
        message: result.message,
        ...(result.forwarded ? { forwarded: true } : {}),
      };
    } catch (error) {
      this.sessions.delete(session.id);
      throw error;
    }
  }

  /** Continue the conversation with a new user message. */
  async reply(
    taskId: string,
    chain: string,
    sessionId: string,
    input: NoteDiscussionMessageInput,
    signal: AbortSignal,
  ): Promise<NoteDiscussionReplyResult> {
    const session = this.requireSession(taskId, chain, sessionId);
    if (session.busy) {
      throw new AttackgraphError("CONFLICT", "该讨论正在生成回答，请稍候", {
        session: sessionId,
      });
    }
    const maxMessages = this.options.maxMessages ?? NOTE_DISCUSSION_MAX_MESSAGES;
    if (session.history.length + 2 > maxMessages) {
      throw new AttackgraphError("CONFLICT", "讨论轮次已达上限，请关闭后重新发起", {
        session: sessionId,
      });
    }

    session.history.push({ role: "user", content: input.content });
    try {
      const result = await this.generate(session, signal);
      return {
        message: result.message,
        ...(result.forwarded ? { forwarded: true } : {}),
      };
    } catch (error) {
      // Keep the transcript retryable: drop the failed user turn.
      const index = session.history.findLastIndex(
        (message) => message.role === "user" && message.content === input.content,
      );
      if (index !== -1) session.history.splice(index, 1);
      throw error;
    }
  }

  /** Idempotent close; aborts an in-flight generation for this session. */
  delete(taskId: string, chain: string, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    this.assertOwnership(session, taskId, chain);
    session.controller?.abort("session-closed");
    this.sessions.delete(sessionId);
  }

  /** Drop every session for one task (task deletion, cancellation, shutdown). */
  clearTask(taskId: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.taskId !== taskId) continue;
      session.controller?.abort("task-closed");
      this.sessions.delete(session.id);
    }
  }

  close(): void {
    clearInterval(this.sweepTimer);
    for (const session of this.sessions.values()) session.controller?.abort("shutdown");
    this.sessions.clear();
  }

  /** Exposed for tests to assert cleanup without waiting for the TTL timer. */
  get size(): number {
    return this.sessions.size;
  }

  countForTask(taskId: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.taskId === taskId) count += 1;
    }
    return count;
  }

  private evictForTask(taskId: string): void {
    const max = this.options.maxSessionsPerTask ?? DEFAULT_MAX_SESSIONS_PER_TASK;
    const owned = [...this.sessions.values()]
      .filter((session) => session.taskId === taskId)
      .sort((left, right) => left.updatedAt - right.updatedAt);
    while (owned.length >= max) {
      const oldest = owned.shift();
      if (oldest === undefined) break;
      oldest.controller?.abort("session-evicted");
      this.sessions.delete(oldest.id);
    }
  }

  private requireSession(taskId: string, chain: string, sessionId: string): DiscussionSession {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      throw new AttackgraphError("NOT_FOUND", "讨论会话不存在或已关闭", { session: sessionId });
    }
    this.assertOwnership(session, taskId, chain);
    return session;
  }

  private assertOwnership(session: DiscussionSession, taskId: string, chain: string): void {
    if (session.taskId !== taskId || session.chain !== chain) {
      throw new AttackgraphError("NOT_FOUND", "讨论会话不属于该画布", {
        session: session.id,
      });
    }
  }

  private async generate(
    session: DiscussionSession,
    externalSignal: AbortSignal,
  ): Promise<NoteDiscussantResult> {
    session.busy = true;
    session.controller = new AbortController();
    const signal = AbortSignal.any([externalSignal, session.controller.signal]);
    try {
      if (signal.aborted) throw abortError();
      const raw = await session.discussant.discuss({
        instructions: session.instructions,
        messages: [...session.history],
        signal,
      });
      const result: NoteDiscussantResult =
        typeof raw === "string" ? { message: raw, forwarded: false, targets: [] } : raw;
      const message = result.message.trim();
      if (message.length === 0) {
        throw new AttackgraphError("AGENT_ERROR", "模型未返回讨论内容", {
          session: session.id,
        });
      }
      session.history.push({ role: "assistant", content: message });
      session.updatedAt = this.now();
      return { ...result, message };
    } finally {
      session.busy = false;
      session.controller = undefined;
    }
  }
}
