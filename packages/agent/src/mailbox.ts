import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type MailboxAppend,
  MailboxAppendSchema,
  type MailboxCursor,
  type MailboxMessage,
  MailboxMessageSchema,
  StoredMailboxMessageSchema,
  USER_PARTICIPANT_ID,
} from "@attackgraph/shared";

/**
 * Append-only message log shared by every agent of one task.
 *
 * Reads resume from a per-agent cursor instead of re-parsing the whole file,
 * and a corrupted line is skipped rather than thrown: one bad write must not
 * take down inter-agent communication for the rest of the task.
 */

export interface MailboxOptions {
  /** Directory that holds `mailbox.jsonl` and `cursors.json`. */
  dir: string;
  now?: () => Date;
}

export interface MailboxParticipant {
  id: string;
  /** Optional chain match, used for chain-addressed messages. */
  chain?: string;
}

export interface MailboxRead {
  messages: MailboxMessage[];
  cursor: number;
  /** Lines that failed to parse, reported for logging rather than thrown. */
  corrupted: number;
}

interface CursorFile {
  [agent: string]: number;
}

function orphanCursorKey(agent: string): string {
  return `${agent}:orphans`;
}

export class Mailbox {
  readonly dir: string;
  readonly logPath: string;
  readonly cursorsPath: string;
  private readonly now: () => Date;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: MailboxOptions) {
    this.dir = options.dir;
    this.logPath = join(options.dir, "mailbox.jsonl");
    this.cursorsPath = join(options.dir, "cursors.json");
    this.now = options.now ?? (() => new Date());
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** Append one message and return it with its assigned seq. */
  append(input: MailboxAppend): Promise<MailboxMessage> {
    return this.run(async () => {
      const parsed = MailboxAppendSchema.parse(input);
      const existing = await this.readAll();
      const seq = (existing.lastSeq ?? 0) + 1;
      const message: MailboxMessage = MailboxMessageSchema.parse({
        ...parsed,
        id: parsed.id ?? randomUUID(),
        seq,
        createdAt: this.now().toISOString(),
      });
      await mkdir(dirname(this.logPath), { recursive: true });
      await appendFile(this.logPath, `${JSON.stringify(message)}\n`, "utf8");
      return message;
    });
  }

  /** Every message in the log plus the highest seq seen. */
  async readAll(): Promise<{ messages: MailboxMessage[]; lastSeq: number; corrupted: number }> {
    let text: string;
    try {
      text = await readFile(this.logPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { messages: [], lastSeq: 0, corrupted: 0 };
      }
      throw error;
    }

    const messages: MailboxMessage[] = [];
    let lastSeq = 0;
    let corrupted = 0;

    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      let value: unknown;
      try {
        value = JSON.parse(trimmed);
      } catch {
        corrupted += 1;
        continue;
      }
      const result = StoredMailboxMessageSchema.safeParse(value);
      if (!result.success) {
        corrupted += 1;
        continue;
      }
      messages.push(result.data);
      if (result.data.seq > lastSeq) lastSeq = result.data.seq;
    }

    messages.sort((left, right) => left.seq - right.seq);
    return { messages, lastSeq, corrupted };
  }

  async readCursors(): Promise<MailboxCursor> {
    try {
      const text = await readFile(this.cursorsPath, "utf8");
      const value = JSON.parse(text) as unknown;
      if (value === null || typeof value !== "object") return {};
      const cursors: CursorFile = {};
      for (const [agent, seq] of Object.entries(value as Record<string, unknown>)) {
        if (typeof seq === "number" && Number.isInteger(seq) && seq >= 0) cursors[agent] = seq;
      }
      return cursors;
    } catch {
      return {};
    }
  }

  async writeCursors(cursors: MailboxCursor): Promise<void> {
    await mkdir(dirname(this.cursorsPath), { recursive: true });
    await writeFile(this.cursorsPath, `${JSON.stringify(cursors, null, 2)}\n`, "utf8");
  }

  /** Messages addressed to `agent` (by id or chain) that it has not consumed yet. */
  async pendingFor(target: string | MailboxParticipant): Promise<MailboxRead> {
    const participant: MailboxParticipant = typeof target === "string" ? { id: target } : target;
    const cursors = await this.readCursors();
    const cursor = cursors[participant.id] ?? 0;
    const { messages, corrupted } = await this.readAll();
    const pending = messages.filter((message) => {
      if (message.seq <= cursor) return false;
      if (message.from === participant.id) return false;
      if (message.to === participant.id) return true;
      if (participant.chain === undefined || participant.chain.length === 0) return false;
      return message.to === participant.chain || message.toChain === participant.chain;
    });
    return { messages: pending, cursor, corrupted };
  }

  /**
   * Messages addressed to chains that no longer have an active agent. Root
   * consumes these with an independent cursor so its main cursor cannot skip
   * them. Operator replies are never adopted.
   */
  async pendingOrphans(
    agent: string,
    activeChain: (chain: string) => boolean,
  ): Promise<MailboxRead> {
    const cursors = await this.readCursors();
    const cursor = cursors[orphanCursorKey(agent)] ?? 0;
    const { messages, corrupted } = await this.readAll();
    const pending = messages.filter((message) => {
      if (message.seq <= cursor) return false;
      if (message.from === agent) return false;
      if (message.to === agent) return false;
      if (message.to === USER_PARTICIPANT_ID) return false;
      if (message.toChain === undefined || message.toChain.length === 0) return false;
      // A target that acknowledged the message already handled it; do not
      // hand it to root afterwards just because the target has finished.
      if ((cursors[message.to] ?? 0) >= message.seq) return false;
      if ((cursors[message.toChain] ?? 0) >= message.seq) return false;
      return activeChain(message.toChain) !== true;
    });
    return { messages: pending, cursor, corrupted };
  }

  /** Advance one agent's cursor to `seq`, never backwards. */
  async acknowledge(agent: string, seq: number): Promise<void> {
    await this.run(async () => {
      const cursors = await this.readCursors();
      if ((cursors[agent] ?? 0) >= seq) return;
      cursors[agent] = seq;
      await this.writeCursors(cursors);
    });
  }

  /** Advance the orphan cursor for `agent`; separate from its main cursor. */
  async acknowledgeOrphans(agent: string, seq: number): Promise<void> {
    await this.acknowledge(orphanCursorKey(agent), seq);
  }

  /** Mark every message currently in the log as read for `agent`. */
  async acknowledgeAll(agent: string): Promise<number> {
    const { lastSeq } = await this.readAll();
    if (lastSeq === 0) return 0;
    await this.acknowledge(agent, lastSeq);
    return lastSeq;
  }

  /** Full conversation for the user-facing chat panel, oldest first. */
  async history(agent?: string): Promise<MailboxMessage[]> {
    const { messages } = await this.readAll();
    if (agent === undefined) return messages;
    return messages.filter((message) => message.from === agent || message.to === agent);
  }
}
