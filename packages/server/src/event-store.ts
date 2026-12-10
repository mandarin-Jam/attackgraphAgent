import { mkdir, open, readFile, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import {
  type AppendResult,
  EventLog,
  type EventLogWarning,
  type NewEventInput,
  type ProjectionWarning,
  parseEventLog,
  projectEventsTolerant,
  serializeEvent,
} from "@attackgraph/core";
import { AttackgraphError, ChainNameSchema, type GraphProjection } from "@attackgraph/shared";
import { RUN_FILES } from "./run-dir.js";
export interface TaskEventStoreOptions {
  /** Task-level `events.jsonl` shared by every chain. */
  filePath: string;
  /** Default agent attribution for new events. */
  agent: string;
  now?: () => string;
  /** Called after a batch is durable, with the chain's new revision. */
  onRevision?: (chain: string, revision: number) => void;
  /** Called after a batch is durable, with the revision and the batch events. */
  onAppend?: (chain: string, revision: number, events: readonly AppendedEvent[]) => void;
}

/** Minimal event shape the progress publisher needs (no core type import). */
export interface AppendedEvent {
  op: string;
  id?: string;
  status?: string;
}

interface ParsedTaskLog {
  linesByChain: Map<string, string[]>;
  warnings: EventLogWarning[];
}

function parseTaskLog(text: string): ParsedTaskLog {
  const linesByChain = new Map<string, string[]>();
  const orphanLines: string[] = [];

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;

    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      orphanLines.push(line);
      continue;
    }

    const chain =
      typeof value === "object" && value !== null && "chain" in value
        ? (value as { chain?: unknown }).chain
        : undefined;

    if (typeof chain !== "string") {
      orphanLines.push(line);
      continue;
    }

    const group = linesByChain.get(chain) ?? [];
    group.push(line);
    linesByChain.set(chain, group);
  }

  const warnings: EventLogWarning[] = [];
  if (orphanLines.length > 0) {
    warnings.push(...parseEventLog(orphanLines.join("\n")).warnings);
  }

  return { linesByChain, warnings };
}

interface ChainState {
  log: EventLog;
  projection: GraphProjection;
}

function parseChain(
  group: string,
  chain: string,
): {
  events: ReturnType<typeof parseEventLog>["events"];
  warnings: EventLogWarning[];
} {
  const parsed = parseEventLog(group, { chain });
  return { events: parsed.events, warnings: parsed.warnings };
}

/**
 * Single-writer event store for one Task (`runs/<task>/events.jsonl`). All
 * chains share one append-only file but each chain keeps an independent `seq`
 * (SVC-2, DESIGN §7.3). Appends are serialized, projected, flushed, and only
 * then published to SSE observers.
 */
export class TaskEventStore {
  private readonly filePath: string;
  private readonly agent: string;
  private readonly now: () => string;
  private readonly onRevision: ((chain: string, revision: number) => void) | undefined;
  private readonly onAppend:
    | ((chain: string, revision: number, events: readonly AppendedEvent[]) => void)
    | undefined;
  private readonly chains = new Map<string, ChainState>();
  private readonly startWarnings: EventLogWarning[];
  private byteLength: number;
  private tail: Promise<void> = Promise.resolve();

  private constructor(options: TaskEventStoreOptions, text: string) {
    this.filePath = options.filePath;
    this.agent = options.agent;
    this.now = options.now ?? (() => new Date().toISOString());
    this.onRevision = options.onRevision;
    this.onAppend = options.onAppend;
    this.byteLength = Buffer.byteLength(text, "utf8");

    const { linesByChain, warnings } = parseTaskLog(text);
    this.startWarnings = warnings;

    for (const [chain, lines] of linesByChain) {
      const parsed = parseChain(lines.join("\n"), chain);
      this.startWarnings.push(...parsed.warnings);

      const log = new EventLog({
        chain,
        agent: this.agent,
        events: parsed.events,
        now: this.now,
      });
      const { projection } = projectEventsTolerant(log.getEvents(), {
        chain,
        agent: this.agent,
      });
      this.chains.set(chain, { log, projection });
    }
  }

  static async open(options: TaskEventStoreOptions): Promise<TaskEventStore> {
    await mkdir(dirname(options.filePath), { recursive: true });
    let text = "";
    try {
      text = await readFile(options.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return new TaskEventStore(options, text);
  }

  get warnings(): readonly EventLogWarning[] {
    return [...this.startWarnings];
  }

  chainNames(): string[] {
    return [...this.chains.keys()].sort();
  }

  revisionOf(chain: string): number {
    return this.chains.get(chain)?.log.revision ?? 0;
  }

  /** Current projection; an unknown chain is an empty canvas. */
  projectionOf(chain: string): GraphProjection {
    return (
      this.chains.get(chain)?.projection ?? {
        chain,
        title: chain,
        agent: this.agent,
        nodes: [],
        edges: [],
        revision: 0,
      }
    );
  }

  /**
   * Validate, append, fsync, and publish one batch. Any validation or IO
   * failure leaves both the log and the file unchanged.
   */
  async append(chain: string, inputs: readonly NewEventInput[]): Promise<AppendResult> {
    this.assertChain(chain);

    const run = () => this.appendNow(chain, inputs);
    const operation = this.tail.then(run, run);
    this.tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /**
   * Build and append a batch under the same serialized turn as the append, so
   * id allocation can safely depend on the latest projection (operator nodes).
   */
  async appendWithProjection<T>(
    chain: string,
    build: (projection: GraphProjection) => { inputs: readonly NewEventInput[]; value: T },
  ): Promise<{ result: AppendResult; value: T }> {
    this.assertChain(chain);
    const run = async (): Promise<{ result: AppendResult; value: T }> => {
      const state = this.stateFor(chain);
      const { inputs, value } = build(state.projection);
      const result = await this.appendNow(chain, inputs);
      return { result, value };
    };
    const operation = this.tail.then(run, run);
    this.tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private assertChain(chain: string): void {
    const parsed = ChainNameSchema.safeParse(chain);
    if (!parsed.success) {
      throw new AttackgraphError("VALIDATION_ERROR", "invalid chain name", { chain });
    }
  }

  private stateFor(chain: string): ChainState {
    const existing = this.chains.get(chain);
    if (existing !== undefined) return existing;

    const state: ChainState = {
      log: new EventLog({ chain, agent: this.agent, now: this.now }),
      projection: {
        chain,
        title: chain,
        agent: this.agent,
        nodes: [],
        edges: [],
        revision: 0,
      },
    };
    this.chains.set(chain, state);
    return state;
  }

  private async appendNow(chain: string, inputs: readonly NewEventInput[]): Promise<AppendResult> {
    const state = this.stateFor(chain);
    const previousEvents = state.log.getEvents();
    const result = state.log.append(inputs);

    if (result.applied.length === 0) {
      return result;
    }

    const firstSeq = result.applied[0]?.seq ?? 0;
    const lastSeq = result.applied.at(-1)?.seq ?? 0;
    const replay = projectEventsTolerant(state.log.getEvents(), { chain, agent: this.agent });
    const newWarning = replay.warnings.find(
      (warning: ProjectionWarning) => warning.seq >= firstSeq && warning.seq <= lastSeq,
    );

    if (newWarning !== undefined) {
      state.log = new EventLog({
        chain,
        agent: this.agent,
        events: previousEvents,
        now: this.now,
      });
      throw new AttackgraphError("VALIDATION_ERROR", `invalid event batch: ${newWarning.message}`, {
        chain,
        seq: newWarning.seq,
        op: newWarning.op,
      });
    }

    const text = `${result.applied.map(serializeEvent).join("\n")}\n`;
    try {
      await this.appendDurable(text);
    } catch (error) {
      state.log = new EventLog({
        chain,
        agent: this.agent,
        events: previousEvents,
        now: this.now,
      });
      throw error;
    }

    state.projection = replay.projection;
    this.onRevision?.(chain, result.revision);
    this.onAppend?.(
      chain,
      result.revision,
      result.applied.map((event): AppendedEvent => {
        const data = event.data as { id?: string; status?: string };
        return {
          op: event.op,
          ...(data.id === undefined ? {} : { id: data.id }),
          ...(data.status === undefined ? {} : { status: data.status }),
        };
      }),
    );
    return result;
  }

  private async appendDurable(text: string): Promise<void> {
    const previousLength = this.byteLength;

    try {
      const handle = await open(this.filePath, "a");
      try {
        await handle.write(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      await truncate(this.filePath, previousLength).catch(() => undefined);
      throw new AttackgraphError("INTERNAL_ERROR", `failed to persist ${RUN_FILES.events}`, {
        path: this.filePath,
        reason: error instanceof Error ? error.message : String(error),
      });
    }

    this.byteLength = previousLength + Buffer.byteLength(text);
  }
}
