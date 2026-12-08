import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import {
  type LogLevel,
  type LogQuery,
  type LogRecord,
  LogRecordSchema,
  type LogSource,
  MAX_LOG_MESSAGE,
  matchesLevel,
} from "@attackgraph/shared";

/**
 * Application logger shared by the main process and the embedded server.
 *
 * Records go to one append-only JSONL file (`logs/app.log`) and a bounded
 * in-memory ring buffer. Writes are synchronous on purpose: a crash should not
 * lose the records that explain it. The file rotates once it grows past
 * `maxFileBytes`, keeping a single `app.log.1` generation.
 */

export const APP_LOG_DIR = "logs";
export const APP_LOG_FILE = "app.log";

export interface AppLoggerOptions {
  /** Directory that holds `app.log`; omit for an in-memory logger (tests). */
  dir?: string;
  /** Default `source` for records written by this instance. */
  source?: LogSource;
  /** Ring buffer size exposed to the UI. */
  maxEntries?: number;
  /** Rotate when the file exceeds this size; 0 disables rotation. */
  maxFileBytes?: number;
  now?: () => Date;
}

export interface AppLoggerLike {
  log(level: LogLevel, scope: string, message: string, source?: LogSource): void;
  info(scope: string, message: string): void;
  warn(scope: string, message: string): void;
  error(scope: string, message: string): void;
  debug(scope: string, message: string): void;
}

/** Message normalizer: keeps one line, caps the length. */
export function normalizeLogMessage(message: string): string {
  const text = message.replace(/\r?\n/g, " ⏎ ").trim();
  if (text === "") return "(empty)";
  return text.length > MAX_LOG_MESSAGE ? `${text.slice(0, MAX_LOG_MESSAGE - 1)}…` : text;
}

/** Render an unknown thrown value as a short log line. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    const suffix = typeof code === "string" && code !== "" ? ` [${code}]` : "";
    return `${error.message}${suffix}`;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export class AppLogger {
  private readonly dir: string | undefined;
  private readonly maxEntries: number;
  private readonly maxFileBytes: number;
  private readonly now: () => Date;
  private readonly defaultSource: LogSource;
  private buffer: LogRecord[] = [];
  private counter = 0;
  private fileBytes = 0;

  constructor(options: AppLoggerOptions = {}) {
    this.dir = options.dir;
    this.maxEntries = options.maxEntries ?? 2000;
    this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
    this.now = options.now ?? (() => new Date());
    this.defaultSource = options.source ?? "server";
    if (this.dir !== undefined) {
      mkdirSync(this.dir, { recursive: true });
      this.fileBytes = this.sizeOf(this.filePath);
    }
  }

  get filePath(): string {
    return join(this.dir ?? "", APP_LOG_FILE);
  }

  log(
    level: LogLevel,
    scope: string,
    message: string,
    source: LogSource = this.defaultSource,
  ): void {
    this.counter += 1;
    const record: LogRecord = {
      id: `${this.now().getTime().toString(36)}-${this.counter.toString(36)}`,
      at: this.now().toISOString(),
      level,
      scope: scope.slice(0, 64),
      message: normalizeLogMessage(message),
      source,
    };
    this.buffer.push(record);
    if (this.buffer.length > this.maxEntries) this.buffer = this.buffer.slice(-this.maxEntries);
    this.appendToFile(record);
  }

  /** Store a record produced by another layer (the renderer). */
  ingest(value: unknown, source: LogSource = "ui"): LogRecord | undefined {
    const parsed = LogRecordSchema.safeParse({ ...(value as object), source });
    if (!parsed.success) return undefined;
    const record: LogRecord = { ...parsed.data, message: normalizeLogMessage(parsed.data.message) };
    this.buffer.push(record);
    if (this.buffer.length > this.maxEntries) this.buffer = this.buffer.slice(-this.maxEntries);
    this.appendToFile(record);
    return record;
  }

  debug(scope: string, message: string, source: LogSource = this.defaultSource): void {
    this.log("debug", scope, message, source);
  }

  info(scope: string, message: string, source: LogSource = this.defaultSource): void {
    this.log("info", scope, message, source);
  }

  warn(scope: string, message: string, source: LogSource = this.defaultSource): void {
    this.log("warn", scope, message, source);
  }

  error(scope: string, message: string, source: LogSource = this.defaultSource): void {
    this.log("error", scope, message, source);
  }

  /** Scoped helper for call sites that always log under one subsystem. */
  child(scope: string): AppLoggerLike {
    return {
      log: (level, inner, message, source) => this.log(level, `${scope}/${inner}`, message, source),
      debug: (inner, message) => this.debug(`${scope}/${inner}`, message),
      info: (inner, message) => this.info(`${scope}/${inner}`, message),
      warn: (inner, message) => this.warn(`${scope}/${inner}`, message),
      error: (inner, message) => this.error(`${scope}/${inner}`, message),
    };
  }

  list(query: LogQuery = {}): LogRecord[] {
    const limit = query.limit ?? 500;
    let records = this.buffer;
    if (query.level !== undefined) {
      const min = query.level;
      records = records.filter((record) => matchesLevel(record.level, min));
    }
    if (query.scope !== undefined) {
      const scope = query.scope;
      records = records.filter(
        (record) => record.scope === scope || record.scope.startsWith(`${scope}/`),
      );
    }
    if (query.afterId !== undefined) {
      const index = records.findIndex((record) => record.id === query.afterId);
      records = index === -1 ? records : records.slice(index + 1);
    }
    return records.slice(-limit);
  }

  /** Load persisted history on startup so the panel is not empty after a restart. */
  loadFromFile(): number {
    if (this.dir === undefined) return 0;
    if (!existsSync(this.filePath)) return 0;
    let text: string;
    try {
      text = readFileSync(this.filePath, "utf8");
    } catch {
      return 0;
    }
    const records: LogRecord[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      try {
        const parsed = LogRecordSchema.safeParse(JSON.parse(trimmed));
        if (parsed.success) records.push(parsed.data);
      } catch {
        // A torn last line after a crash must not block startup.
      }
    }
    if (records.length === 0) return 0;
    this.buffer = records.slice(-this.maxEntries);
    this.counter = this.buffer.length;
    return this.buffer.length;
  }

  clear(): void {
    this.buffer = [];
    if (this.dir === undefined) return;
    try {
      const stream = createWriteStream(this.filePath, { flags: "w" });
      stream.end();
      this.fileBytes = 0;
    } catch {
      // Clearing is best effort; the ring buffer is already empty.
    }
  }

  private sizeOf(path: string): number {
    try {
      return existsSync(path) ? readFileSync(path).byteLength : 0;
    } catch {
      return 0;
    }
  }

  private appendToFile(record: LogRecord): void {
    if (this.dir === undefined) return;
    const line = `${JSON.stringify(record)}\n`;
    try {
      appendFileSync(this.filePath, line, "utf8");
      this.fileBytes += Buffer.byteLength(line, "utf8");
      if (this.maxFileBytes > 0 && this.fileBytes > this.maxFileBytes) {
        renameSync(this.filePath, `${this.filePath}.1`);
        this.fileBytes = 0;
      }
    } catch {
      // Losing a log line must never take down the caller.
    }
  }
}

/** Logger used when no file-backed logger was configured. */
export const NULL_LOGGER: AppLoggerLike = Object.freeze({
  log: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
});

/**
 * Upstream deprecation notices that say nothing about this application.
 * `fs.Stats` is instantiated inside Electron itself on every boot, so the
 * warning repeats once per launch and cannot be fixed from here.
 */
export const IGNORED_PROCESS_WARNINGS: readonly RegExp[] = Object.freeze([
  /^fs\.Stats constructor is deprecated/,
]);

export function isIgnoredProcessWarning(message: string): boolean {
  return IGNORED_PROCESS_WARNINGS.some((pattern) => pattern.test(message));
}

/**
 * Route process-level failures into the app log. Installed once by the desktop
 * main process; the handler never rethrows, so Electron does not show a modal
 * dialog for a single unhandled rejection.
 */
export function installProcessLogHandlers(
  logger: AppLogger,
  options: { onFatal?: (message: string) => void },
): () => void {
  const onUncaught = (error: unknown): void => {
    logger.error("process", `uncaughtException: ${describeError(error)}`);
    options.onFatal?.(describeError(error));
  };
  const onRejection = (reason: unknown): void => {
    logger.error("process", `unhandledRejection: ${describeError(reason)}`);
  };
  const onWarning = (warning: Error): void => {
    if (isIgnoredProcessWarning(warning.message)) return;
    logger.warn("process", `warning: ${warning.message}`);
  };

  // Bridge console so diagnostics from dependencies also reach the app log.
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = (...args: unknown[]): void => {
    logger.warn("console", args.map(describeError).join(" "));
    originalWarn.apply(console, args);
  };
  console.error = (...args: unknown[]): void => {
    logger.error("console", args.map(describeError).join(" "));
    originalError.apply(console, args);
  };

  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onRejection);
  process.on("warning", onWarning);
  return () => {
    console.warn = originalWarn;
    console.error = originalError;
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onRejection);
    process.off("warning", onWarning);
  };
}
