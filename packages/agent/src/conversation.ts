import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type ConversationAppend,
  ConversationAppendSchema,
  type ConversationCursor,
  type ConversationEntry,
  ConversationEntrySchema,
  isDeliverableKind,
  ROOM_ID,
  StoredConversationEntrySchema,
} from "@attackgraph/shared";

/**
 * One task's conversation: everything worth showing, plus the delivery cursors
 * that let agents consume the subset addressed to them.
 *
 * A single append-only log (`conversation.jsonl`) holds every record. Delivery
 * is a *view* over it, not a separate store: `pendingFor` filters by recipient
 * and kind, `stream` returns the whole timeline. This is what keeps display and
 * transport from drifting apart — there is exactly one ordering, one place to
 * write, and one schema.
 *
 * Writes are serialized through `tail`, so `seq` assignment needs no file lock.
 */

export interface ConversationOptions {
  /** Directory holding `conversation.jsonl` and `cursors.json`. */
  dir: string;
  now?: () => Date;
  /** Called after every append so the UI can stream the record. */
  onAppend?: (entry: ConversationEntry) => void;
}

export interface ConversationParticipant {
  id: string;
  /** Optional chain match, used for chain-addressed messages. */
  chain?: string;
}
export interface ConversationRead {
  entries: ConversationEntry[];
  cursor: number;
  /** Lines that failed to parse, reported for logging rather than thrown. */
  corrupted: number;
}

/** What the log knows so far, without reading it: id of the newest record. */
export interface ConversationHead {
  messageId: string;
  seq: number;
}

interface CursorFile {
  [agent: string]: number;
}

export class Conversation {
  readonly dir: string;
  readonly logPath: string;
  readonly cursorsPath: string;
  private readonly now: () => Date;
  private readonly onAppend: ((entry: ConversationEntry) => void) | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  /** Cached high-water mark so `append` does not re-read the whole log. */
  private lastSeq = 0;
  /** Set by `readAll`; kept so `head()` can answer without a second read. */
  private headEntry: ConversationHead | undefined;
  private loaded = false;
  /** The legacy import runs at most once per process. */
  private importChecked = false;

  constructor(options: ConversationOptions) {
    this.dir = options.dir;
    this.logPath = join(options.dir, "conversation.jsonl");
    this.cursorsPath = join(options.dir, "cursors.json");
    this.now = options.now ?? (() => new Date());
    this.onAppend = options.onAppend;
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** Append one record and return it with its assigned seq. */
  append(input: ConversationAppend): Promise<ConversationEntry> {
    return this.run(async () => {
      const parsed = ConversationAppendSchema.parse(input);
      if (!this.loaded) {
        this.lastSeq = (await this.readAll()).lastSeq;
        this.loaded = true;
      }
      const seq = this.lastSeq + 1;
      const entry: ConversationEntry = ConversationEntrySchema.parse({
        ...parsed,
        id: parsed.id ?? randomUUID(),
        seq,
        createdAt: this.now().toISOString(),
      });
      await mkdir(dirname(this.logPath), { recursive: true });
      await appendFile(this.logPath, `${JSON.stringify(entry)}\n`, "utf8");
      this.lastSeq = seq;
      this.headEntry = { messageId: entry.id, seq };
      this.onAppend?.(entry);
      return entry;
    });
  }

  /**
   * One-time import of the pre-`Conversation` log.
   *
   * Runs created before the mailbox removal wrote `mailbox.jsonl` with kinds
   * that no longer exist here (`thought`, `tool`) and used `reply` for the
   * model's text. Rewriting them keeps those tasks' history readable instead of
   * showing an empty panel.
   *
   * The import is guarded by a marker file, not just an in-memory flag: a
   * process restart must not append the same records a second time.
   */
  private async importLegacyLog(): Promise<void> {
    if (this.importChecked) return;
    this.importChecked = true;
    const markerPath = join(this.dir, "legacy-imported");
    if (await exists(markerPath)) return;
    const legacyPath = join(this.dir, "mailbox.jsonl");
    let text: string;
    try {
      text = await readFile(legacyPath, "utf8");
    } catch {
      return;
    }
    // Keep the legacy file: a failed import must not destroy the only copy.
    const converted: string[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      const migrated = migrateLegacyLine(trimmed);
      if (migrated !== undefined) converted.push(JSON.stringify(migrated));
    }
    await mkdir(this.dir, { recursive: true });
    if (converted.length > 0) {
      await appendFile(this.logPath, `${converted.join("\n")}\n`, "utf8");
    }
    await writeFile(markerPath, new Date().toISOString(), "utf8");
  }

  /** Every record in the log, oldest first. Corrupted lines are skipped. */
  async readAll(): Promise<{ entries: ConversationEntry[]; lastSeq: number; corrupted: number }> {
    await this.importLegacyLog();
    let text: string;
    try {
      text = await readFile(this.logPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { entries: [], lastSeq: 0, corrupted: 0 };
      }
      throw error;
    }

    const entries: ConversationEntry[] = [];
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
      const parsed = StoredConversationEntrySchema.safeParse(value);
      if (!parsed.success) {
        corrupted += 1;
        continue;
      }
      entries.push(parsed.data);
      if (parsed.data.seq > lastSeq) {
        lastSeq = parsed.data.seq;
        this.headEntry = { messageId: parsed.data.id, seq: parsed.data.seq };
      }
    }
    entries.sort((left, right) => left.seq - right.seq);
    this.lastSeq = Math.max(this.lastSeq, lastSeq);
    this.loaded = true;
    return { entries, lastSeq, corrupted };
  }

  /**
   * The newest record, or `undefined` when nothing has been written yet.
   *
   * Graph tools stamp this onto nodes they create, so a node points back at the
   * live message the model is working in without the model having to name it.
   */
  async head(): Promise<ConversationHead | undefined> {
    if (!this.loaded) await this.readAll();
    return this.headEntry;
  }

  /**
   * The operator-facing timeline: every record, in order.
   *
   * This is what the chat panel renders. It deliberately does not take an agent
   * filter — the panel filters by speaker in the UI, and filtering here would
   * hide the process records a reply is folded with.
   */
  async stream(): Promise<ConversationEntry[]> {
    return (await this.readAll()).entries;
  }

  async readCursors(): Promise<ConversationCursor> {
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

  async writeCursors(cursors: ConversationCursor): Promise<void> {
    await mkdir(dirname(this.cursorsPath), { recursive: true });
    await writeFile(this.cursorsPath, `${JSON.stringify(cursors, null, 2)}\n`, "utf8");
  }

  /**
   * Records addressed to a participant that it has not consumed yet.
   *
   * Only deliverable kinds participate: display-only records (reasoning, tool
   * calls, text) are for the operator, and delivering them back into a prompt
   * would make an agent re-read its own reasoning as if a peer had sent it.
   */
  async pendingFor(target: string | ConversationParticipant): Promise<ConversationRead> {
    const participant: ConversationParticipant =
      typeof target === "string" ? { id: target } : target;
    const cursors = await this.readCursors();
    const cursor = cursors[participant.id] ?? 0;
    const { entries, corrupted } = await this.readAll();
    const pending = entries.filter((entry) => {
      if (entry.seq <= cursor) return false;
      if (!isDeliverableKind(entry.kind)) return false;
      if (entry.from === participant.id) return false;
      if (entry.to === participant.id) return true;
      // Room-wide: every active agent reads it.
      if (entry.to === ROOM_ID) return true;
      if (participant.chain === undefined || participant.chain.length === 0) return false;
      return entry.to === participant.chain || entry.toChain === participant.chain;
    });
    return { entries: pending, cursor, corrupted };
  }

  /** Advance one participant's cursor to `seq`, never backwards. */
  async acknowledge(agent: string, seq: number): Promise<void> {
    await this.run(async () => {
      const cursors = await this.readCursors();
      if ((cursors[agent] ?? 0) >= seq) return;
      cursors[agent] = seq;
      await this.writeCursors(cursors);
    });
  }

  /** Mark every record currently in the log as read for `agent`. */
  async acknowledgeAll(agent: string): Promise<number> {
    const { lastSeq } = await this.readAll();
    if (lastSeq === 0) return 0;
    await this.acknowledge(agent, lastSeq);
    return lastSeq;
  }
}

/**
 * Rewrite one legacy `mailbox.jsonl` line into a conversation record.
 *
 * Legacy kinds: `thought` / `tool` were self-addressed process records,
 * `reply` was the model's text, everything else was already deliverable.
 * Returns `undefined` when the line cannot be understood (skipped, not thrown).
 */
async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path, "utf8");
    return true;
  } catch {
    return false;
  }
}

function migrateLegacyLine(line: string): ConversationEntry | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const legacy = raw as Record<string, unknown>;
  const kind = legacy.kind;
  if (typeof kind !== "string") return undefined;

  // Retired kinds: `request`/`inform` become plain `message`; the old `reply`
  // (agent answering the operator) becomes the model's `output`.
  const mapped =
    kind === "request" || kind === "inform" ? "message" : kind === "reply" ? "output" : kind;
  const selfAddressed = kind === "thought" || kind === "tool";
  const parsed = ConversationEntrySchema.safeParse({
    ...legacy,
    kind: mapped,
    // Process records were addressed to the agent itself; in the new model the
    // operator is their only reader.
    ...(selfAddressed ? { to: "user", toName: "操作者" } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}
