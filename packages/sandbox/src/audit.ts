import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AttackgraphError } from "@attackgraph/shared";

/** SBX-4: append-only JSONL audit record for scope and sandbox decisions. */
export interface AuditEntry {
  ts: string;
  taskId: string;
  agentId?: string;
  action: string;
  target?: string;
  outcome: "allowed" | "denied";
  detail?: Record<string, unknown>;
}

export interface AuditWriter {
  record: (entry: AuditEntry) => Promise<void> | void;
}

export interface AuditLogOptions {
  /** File path; parent directories are created on first write. */
  path: string;
  /** File mode used when the file is created (default 0o600). */
  mode?: number;
}

/**
 * Serialized JSONL writer: concurrent `record` calls preserve call order and
 * never interleave partial lines. A failed write rejects that call but does
 * not poison later writes.
 */
export class AuditLog implements AuditWriter {
  readonly path: string;
  private readonly mode: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: AuditLogOptions) {
    this.path = options.path;
    this.mode = options.mode ?? 0o600;
  }

  record(entry: AuditEntry): Promise<void> {
    const line = `${JSON.stringify(entry)}\n`;
    const write = this.queue.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await appendFile(this.path, line, { encoding: "utf8", mode: this.mode });
    });
    this.queue = write.catch(() => undefined);
    return write;
  }

  /** Wait for all queued writes. */
  async flush(): Promise<void> {
    await this.queue;
  }

  async read(): Promise<AuditEntry[]> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    return text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          return JSON.parse(line) as AuditEntry;
        } catch {
          throw new AttackgraphError("INTERNAL_ERROR", "审计日志包含无效 JSON 行", {
            path: this.path,
          });
        }
      });
  }
}

/** In-memory writer for tests and fake-model runs. */
export class MemoryAuditLog implements AuditWriter {
  readonly entries: AuditEntry[] = [];

  record(entry: AuditEntry): void {
    this.entries.push(entry);
  }
}
