import type { LogLevel, LogQuery, LogRecord } from "@attackgraph/shared";

/**
 * 运行期日志总线：底部输出栏的数据源。
 *
 * 渲染进程写入的日志先进入本地环形缓冲（立即显示），同时通过 `sink`
 * 转发给主进程的应用日志（`logs/app.log`）。主进程与其他层的日志由
 * `fetchRemoteLogs()` 拉取后合并，因此一次运行里的 warning/error/info
 * 都汇总到同一个视图里。
 */

export type { LogLevel, LogQuery, LogRecord };

export interface LogEntry {
  id: string;
  /** ISO 时间戳；与主进程日志保持同一格式，便于合并排序。 */
  at: string;
  level: LogLevel;
  /** 日志来源，例如 `task`、`config`、`ipc`。 */
  source: string;
  message: string;
}

/** 主进程日志通道；渲染端只需要这三个方法。 */
export interface LogSink {
  appendLog(record: LogRecord): Promise<unknown>;
  listLogs(query?: LogQuery): Promise<LogRecord[]>;
  clearLogs(): Promise<unknown>;
}

const MAX_ENTRIES = 500;

let entries: readonly LogEntry[] = [];
let nextId = 1;
let sink: LogSink | undefined;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function configureLogSink(next: LogSink | undefined): void {
  sink = next;
}

/** 单行化，避免多行错误把输出栏撑散。 */
function normalize(message: string): string {
  const text = message.replace(/\r?\n/g, " ⏎ ").trim();
  return text === "" ? "(空)" : text;
}

export function appendLog(level: LogLevel, source: string, message: string): void {
  const now = new Date();
  const entry: LogEntry = {
    id: `${now.getTime().toString(36)}-ui-${nextId}`,
    at: now.toISOString(),
    level,
    source,
    message: normalize(message),
  };
  nextId += 1;
  entries = [...entries, entry].slice(-MAX_ENTRIES);
  emit();
  // 转发失败不能影响调用方；本地视图已经更新。
  void sink
    ?.appendLog({
      id: entry.id,
      at: entry.at,
      level: entry.level,
      scope: entry.source,
      message: entry.message,
      source: "ui",
    })
    .catch(() => undefined);
}

export function logDebug(source: string, message: string): void {
  appendLog("debug", source, message);
}

export function logInfo(source: string, message: string): void {
  appendLog("info", source, message);
}

export function logWarn(source: string, message: string): void {
  appendLog("warn", source, message);
}

export function logError(source: string, message: string): void {
  appendLog("error", source, message);
}

/** 把任意异常转成一行可展示的文本。 */
export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    return typeof code === "string" && code !== "" ? `${error.message} [${code}]` : error.message;
  }
  return String(error);
}

export function clearLogs(): void {
  const had = entries.length > 0;
  entries = [];
  if (had) emit();
  void sink?.clearLogs().catch(() => undefined);
}

export function subscribeLogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `useSyncExternalStore` 快照：条目变化时返回新引用。 */
export function getLogs(): readonly LogEntry[] {
  return entries;
}

/** 拉取主进程日志（含历史文件内容）。 */
export async function fetchRemoteLogs(query: LogQuery = {}): Promise<LogRecord[]> {
  if (sink === undefined) return [];
  try {
    const records = await sink.listLogs(query);
    // 桥接异常时可能返回非数组；日志轮询不能因此让面板崩溃。
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

/** 合并本地与主进程日志，按时间排序并用 id 去重。 */
export function mergeLogs(local: readonly LogEntry[], remote: readonly LogRecord[]): LogEntry[] {
  return mergeEntries(
    local,
    remote.map((record) => ({
      id: record.id,
      at: record.at,
      level: record.level,
      source: record.source === "ui" ? record.scope : `${record.source}/${record.scope}`,
      message: record.message,
    })),
  );
}

/** 合并两组已经归一化的条目（本地缓存 + 主进程快照）。 */
export function mergeEntries(local: readonly LogEntry[], remote: readonly LogEntry[]): LogEntry[] {
  const byId = new Map<string, LogEntry>();
  for (const entry of remote) byId.set(entry.id, entry);
  for (const entry of local) byId.set(entry.id, entry);
  return [...byId.values()].sort((left, right) =>
    left.at === right.at ? left.id.localeCompare(right.id) : left.at.localeCompare(right.at),
  );
}

/** 仅供测试重置模块级状态。 */
export function resetLogsForTest(): void {
  entries = [];
  nextId = 1;
  sink = undefined;
  listeners.clear();
}
