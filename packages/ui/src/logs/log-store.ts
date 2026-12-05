/**
 * 运行期日志总线：底部输出栏的数据源。
 *
 * 组件直接调用 `logInfo/logWarn/logError`，不需要层层传递回调；输出栏通过
 * `useSyncExternalStore` 订阅。日志只在内存中保留最近若干条，不做持久化。
 */

export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  id: number;
  /** 毫秒时间戳。 */
  at: number;
  level: LogLevel;
  /** 日志来源，例如 `task`、`config`、`ipc`。 */
  source: string;
  message: string;
}

const MAX_ENTRIES = 500;

let entries: readonly LogEntry[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function appendLog(level: LogLevel, source: string, message: string): void {
  const entry: LogEntry = {
    id: nextId,
    at: Date.now(),
    level,
    source,
    message: message.trim() === "" ? "(空)" : message,
  };
  nextId += 1;
  entries = [...entries, entry].slice(-MAX_ENTRIES);
  emit();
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
  return error instanceof Error ? error.message : String(error);
}

export function clearLogs(): void {
  if (entries.length === 0) return;
  entries = [];
  emit();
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

/** 仅供测试重置模块级状态。 */
export function resetLogsForTest(): void {
  entries = [];
  nextId = 1;
  listeners.clear();
}
