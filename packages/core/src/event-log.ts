import {
  AttackgraphError,
  type AttackgraphEvent,
  EVENT_OPS,
  EVENT_SCHEMA_VERSION,
  type EventOp,
  EventSchema,
  formatZodError,
} from "@attackgraph/shared";
import { isLegacyOp, normalizeLegacyEvent } from "./legacy.js";

export type EventLogWarningCode =
  | "corrupt_line"
  | "invalid_event"
  | "unknown_op"
  | "legacy_op"
  | "chain_mismatch"
  | "out_of_order"
  | "duplicate_seq";

export interface EventLogWarning {
  /** 1-based source line in the JSONL text. */
  line: number;
  code: EventLogWarningCode;
  message: string;
}

export interface ParseEventLogResult {
  events: AttackgraphEvent[];
  warnings: EventLogWarning[];
  revision: number;
}

export interface ParseEventLogOptions {
  /** When set, events belonging to another chain are skipped with a warning. */
  chain?: string;
}

interface ParsedLine {
  event: AttackgraphEvent;
  line: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Serialize one event with a fixed key order so the same event always produces
 * the same JSONL bytes.
 */
export function serializeEvent(event: AttackgraphEvent): string {
  return JSON.stringify({
    v: event.v,
    seq: event.seq,
    ts: event.ts,
    chain: event.chain,
    agent: event.agent,
    op: event.op,
    client_event_id: event.client_event_id,
    data: event.data,
  });
}

/**
 * Parse and validate a JSONL event log. Corrupt, invalid, unknown-op, and
 * foreign-chain lines are skipped and reported as warnings; valid events are
 * returned in ascending `seq` order (DESIGN §7.4).
 */
export function parseEventLog(
  text: string,
  options: ParseEventLogOptions = {},
): ParseEventLogResult {
  const warnings: EventLogWarning[] = [];
  const parsedLines: ParsedLine[] = [];

  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]?.trim() ?? "";
    if (raw.length === 0) continue;

    const line = index + 1;
    let value: unknown;

    try {
      value = JSON.parse(raw);
    } catch {
      warnings.push({ line, code: "corrupt_line", message: "line is not valid JSON" });
      continue;
    }

    if (!isRecord(value)) {
      warnings.push({ line, code: "invalid_event", message: "event must be a JSON object" });
      continue;
    }

    const op = value.op;
    if (typeof op === "string" && isLegacyOp(op)) {
      warnings.push({ line, code: "legacy_op", message: `skipped removed op: ${op}` });
      continue;
    }
    if (typeof op === "string" && !EVENT_OPS.includes(op as EventOp)) {
      warnings.push({ line, code: "unknown_op", message: `unsupported op: ${op}` });
      continue;
    }

    const result = EventSchema.safeParse(normalizeLegacyEvent(value));
    if (!result.success) {
      warnings.push({ line, code: "invalid_event", message: formatZodError(result.error) });
      continue;
    }

    if (options.chain !== undefined && result.data.chain !== options.chain) {
      warnings.push({
        line,
        code: "chain_mismatch",
        message: `expected chain "${options.chain}", got "${result.data.chain}"`,
      });
      continue;
    }

    parsedLines.push({ event: result.data, line });
  }

  const wasOrdered = parsedLines.every(
    (entry, index) => index === 0 || entry.event.seq > (parsedLines[index - 1]?.event.seq ?? 0),
  );

  if (!wasOrdered) {
    warnings.push({
      line: parsedLines[0]?.line ?? 1,
      code: "out_of_order",
      message: "events are not sorted by seq; replaying in seq order",
    });
  }

  const sorted = [...parsedLines].sort((left, right) => left.event.seq - right.event.seq);
  const events: AttackgraphEvent[] = [];
  let previousSeq = 0;

  for (const entry of sorted) {
    if (entry.event.seq === previousSeq) {
      warnings.push({
        line: entry.line,
        code: "duplicate_seq",
        message: `duplicate seq ${entry.event.seq}; dropping later event`,
      });
      continue;
    }

    previousSeq = entry.event.seq;
    events.push(entry.event);
  }

  return {
    events,
    warnings,
    revision: events.at(-1)?.seq ?? 0,
  };
}

/** A validated batch input, before the log assigns `seq` and `ts`. */
export interface NewEventInput {
  op: EventOp;
  data: unknown;
  agent?: string;
  client_event_id?: string | null;
  /** Override the timestamp (tests / deterministic replay). */
  ts?: string;
}

export interface AppendResult {
  revision: number;
  applied: readonly AttackgraphEvent[];
  /** Events skipped because their `client_event_id` was already applied. */
  duplicates: number;
}

export interface EventLogOptions {
  chain: string;
  agent: string;
  /** Pre-existing, already-validated events (used when rehydrating from disk). */
  events?: readonly AttackgraphEvent[];
  /** Injectable clock for deterministic tests. */
  now?: () => string;
}

export interface EventLogFromJSONLResult {
  log: EventLog;
  warnings: EventLogWarning[];
}

/**
 * In-memory single-writer event log for one chain. Validation and sequence
 * assignment happen in the core; file IO and locking belong to the service.
 * Appends are atomic: either the whole batch is validated and applied, or
 * nothing changes (DESIGN §6.3).
 */
export class EventLog {
  readonly chain: string;

  private readonly defaultAgent: string;
  private readonly now: () => string;
  private events: AttackgraphEvent[];
  private lastSeq: number;
  private readonly clientEventIds = new Set<string>();

  constructor(options: EventLogOptions) {
    this.chain = options.chain;
    this.defaultAgent = options.agent;
    this.now = options.now ?? (() => new Date().toISOString());
    this.events = [];

    let lastSeq = 0;
    for (const event of options.events ?? []) {
      if (event.chain !== options.chain) {
        throw new AttackgraphError("VALIDATION_ERROR", "event chain does not match log chain", {
          expected: options.chain,
          actual: event.chain,
        });
      }
      if (event.seq <= lastSeq) {
        throw new AttackgraphError(
          "VALIDATION_ERROR",
          "event log seq must be strictly increasing",
          {
            seq: event.seq,
          },
        );
      }
      lastSeq = event.seq;
      this.events.push(event);
      if (event.client_event_id !== null) {
        this.clientEventIds.add(event.client_event_id);
      }
    }

    this.lastSeq = lastSeq;
  }

  get revision(): number {
    return this.lastSeq;
  }

  /** Snapshot copy of all applied events in seq order. */
  getEvents(): readonly AttackgraphEvent[] {
    return [...this.events];
  }

  append(inputs: readonly NewEventInput[]): AppendResult {
    if (inputs.length === 0) {
      return { revision: this.lastSeq, applied: [], duplicates: 0 };
    }

    const pending: AttackgraphEvent[] = [];
    const seenInBatch = new Set<string>();
    let duplicates = 0;

    for (const input of inputs) {
      const clientEventId = input.client_event_id ?? null;

      if (clientEventId !== null) {
        if (this.clientEventIds.has(clientEventId) || seenInBatch.has(clientEventId)) {
          duplicates += 1;
          continue;
        }
        seenInBatch.add(clientEventId);
      }

      const candidate = {
        v: EVENT_SCHEMA_VERSION,
        seq: this.lastSeq + pending.length + 1,
        ts: input.ts ?? this.now(),
        chain: this.chain,
        agent: input.agent ?? this.defaultAgent,
        op: input.op,
        client_event_id: clientEventId,
        data: input.data,
      };

      const result = EventSchema.safeParse(candidate);
      if (!result.success) {
        throw new AttackgraphError(
          "VALIDATION_ERROR",
          `invalid ${input.op} event: ${formatZodError(result.error)}`,
          { op: input.op, issues: result.error.issues },
        );
      }

      pending.push(result.data);
    }

    this.events.push(...pending);
    this.lastSeq += pending.length;
    for (const event of pending) {
      if (event.client_event_id !== null) {
        this.clientEventIds.add(event.client_event_id);
      }
    }

    return { revision: this.lastSeq, applied: pending, duplicates };
  }

  /** Serialize the whole log as JSONL with a trailing newline per line. */
  toJSONL(): string {
    if (this.events.length === 0) return "";
    return `${this.events.map(serializeEvent).join("\n")}\n`;
  }

  /** Rehydrate a log from JSONL text; skipped lines are returned as warnings. */
  static fromJSONL(options: {
    chain: string;
    agent: string;
    text: string;
    now?: () => string;
  }): EventLogFromJSONLResult {
    const { events, warnings } = parseEventLog(options.text, { chain: options.chain });
    return {
      log: new EventLog({
        chain: options.chain,
        agent: options.agent,
        events,
        ...(options.now === undefined ? {} : { now: options.now }),
      }),
      warnings,
    };
  }
}
