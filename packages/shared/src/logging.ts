import { z } from "zod";

/**
 * Application log records shared by the main process, the embedded server, and
 * the renderer. Every layer writes the same shape so the output panel can show
 * one ordered stream and `logs/app.log` keeps the same history across restarts.
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export const LogLevelSchema = z.enum(LOG_LEVELS);

export type LogLevel = z.infer<typeof LogLevelSchema>;

/** Which layer produced the record. */
export const LOG_SOURCES = ["main", "server", "ui"] as const;

export const LogSourceSchema = z.enum(LOG_SOURCES);

export type LogSource = z.infer<typeof LogSourceSchema>;

export const MAX_LOG_MESSAGE = 8000;

export const LogRecordSchema = z.strictObject({
  /** Monotonic id; renderer-supplied ids are reused so a mirrored record is not duplicated. */
  id: z.string().min(1).max(64),
  at: z.iso.datetime(),
  level: LogLevelSchema,
  /** Subsystem, e.g. `task`, `sandbox`, `ipc`, `config`. */
  scope: z.string().min(1).max(64),
  message: z.string().min(1).max(MAX_LOG_MESSAGE),
  source: LogSourceSchema,
});

export type LogRecord = z.infer<typeof LogRecordSchema>;

export const LogQuerySchema = z.strictObject({
  limit: z.number().int().min(1).max(2000).optional(),
  /** Minimum level, ordered debug < info < warn < error. */
  level: LogLevelSchema.optional(),
  scope: z.string().min(1).max(64).optional(),
  /** Only records with `id` strictly greater than this cursor. */
  afterId: z.string().min(1).max(64).optional(),
});

export type LogQuery = z.infer<typeof LogQuerySchema>;

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
});

export function levelRank(level: LogLevel): number {
  return LEVEL_RANK[level];
}

/** True when `level` is at least as severe as `min`. */
export function matchesLevel(level: LogLevel, min: LogLevel): boolean {
  return levelRank(level) >= levelRank(min);
}
