import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  clearLogs,
  getLogs,
  type LogEntry,
  type LogLevel,
  subscribeLogs,
} from "../logs/log-store.js";

/**
 * 底部输出栏：展示界面运行期的系统信息与错误日志。
 *
 * 日志来源是模块级 `log-store`，任何组件都可以写入；这里只负责展示、
 * 过滤与清空。面板常驻在外壳底部，折叠后只保留标题条。
 */

export interface OutputPanelProps {
  collapsed: boolean;
  onToggle: () => void;
}

const LEVEL_LABELS: Readonly<Record<LogLevel, string>> = Object.freeze({
  info: "信息",
  warn: "警告",
  error: "错误",
});

const FILTERS = ["all", "error"] as const;
type Filter = (typeof FILTERS)[number];

function clockOf(at: number): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function OutputPanel({ collapsed, onToggle }: OutputPanelProps) {
  const entries = useSyncExternalStore(subscribeLogs, getLogs, getLogs);
  const [filter, setFilter] = useState<Filter>("all");
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);

  const visible = useMemo(
    () => (filter === "error" ? entries.filter((entry) => entry.level === "error") : entries),
    [entries, filter],
  );
  const errorCount = entries.filter((entry) => entry.level === "error").length;

  // 有新日志时，只有用户本来就停在底部才自动滚动，避免打断向上翻看。
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when entries change
  useEffect(() => {
    if (collapsed) return;
    const list = listRef.current;
    if (list !== null && stickToBottom.current) list.scrollTop = list.scrollHeight;
  }, [visible, collapsed]);

  return (
    <section
      className={`output-panel${collapsed ? " is-collapsed" : ""}`}
      aria-label="输出"
      data-collapsed={collapsed}
    >
      <div className="output-panel-header">
        <button
          type="button"
          className="output-panel-toggle"
          onClick={onToggle}
          aria-expanded={!collapsed}
          title={collapsed ? "展开输出" : "收起输出"}
        >
          <span className="output-panel-chevron" aria-hidden="true">
            {collapsed ? "▸" : "▾"}
          </span>
          输出
          {errorCount > 0 && <span className="output-panel-error-count">{errorCount}</span>}
        </button>

        <div className="output-panel-actions">
          {FILTERS.map((value) => (
            <button
              type="button"
              key={value}
              className={`output-panel-filter${filter === value ? " is-active" : ""}`}
              onClick={() => setFilter(value)}
              aria-pressed={filter === value}
            >
              {value === "all" ? "全部" : "仅错误"}
            </button>
          ))}
          <button
            type="button"
            className="output-panel-clear"
            onClick={clearLogs}
            disabled={entries.length === 0}
          >
            清空
          </button>
        </div>
      </div>

      {!collapsed && (
        <div
          className="output-panel-body"
          ref={listRef}
          role="log"
          aria-live="polite"
          onScroll={(event) => {
            const el = event.currentTarget;
            stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {visible.length === 0 ? (
            <p className="output-panel-empty">
              {entries.length === 0 ? "暂无输出。" : "没有符合当前过滤条件的日志。"}
            </p>
          ) : (
            visible.map((entry) => <OutputRow entry={entry} key={entry.id} />)
          )}
        </div>
      )}
    </section>
  );
}

function OutputRow({ entry }: { entry: LogEntry }) {
  return (
    <div className={`output-row output-level-${entry.level}`}>
      <span className="output-time">{clockOf(entry.at)}</span>
      <span className="output-level">{LEVEL_LABELS[entry.level]}</span>
      <span className="output-source">{entry.source}</span>
      <span className="output-message">{entry.message}</span>
    </div>
  );
}
