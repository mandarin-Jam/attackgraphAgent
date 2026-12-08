import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePaneResize } from "../ide/usePaneResize.js";
import {
  clearLogs,
  fetchRemoteLogs,
  getLogs,
  type LogEntry,
  type LogLevel,
  mergeEntries,
  subscribeLogs,
} from "../logs/log-store.js";
import { SandboxShell, type SandboxTerminalApi } from "./SandboxShell.js";

/**
 * 底部输出栏：展示界面运行期的系统信息与错误日志，并提供进入任务容器
 * 的沙箱终端。日志来源是模块级 `log-store`，任何组件都可以写入；
 * 面板常驻在外壳底部，折叠后只保留标题条。
 */

export interface OutputPanelProps {
  collapsed: boolean;
  onToggle: () => void;
  /** 当前选中的任务；沙箱终端在任务容器内运行。 */
  taskId?: string | null;
  /** 沙箱终端通道；缺省时 shell 页提示不可用。 */
  sandbox?: SandboxTerminalApi;
}

const LEVEL_LABELS: Readonly<Record<LogLevel, string>> = Object.freeze({
  debug: "调试",
  info: "信息",
  warn: "警告",
  error: "错误",
});

const FILTERS = ["all", "warn", "error"] as const;
type Filter = (typeof FILTERS)[number];
type Tab = "logs" | "shell";

function clockOf(at: string): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function OutputPanel({ collapsed, onToggle, taskId = null, sandbox }: OutputPanelProps) {
  const local = useSyncExternalStore(subscribeLogs, getLogs, getLogs);
  const [remote, setRemote] = useState<readonly LogEntry[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [tab, setTab] = useState<Tab>("logs");
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  /** 纵向拖动调高：向上拖动让输出栏变高。 */
  const resize = usePaneResize({
    initial: 190,
    limits: { min: 90, max: 640 },
    invert: true,
    axis: "y",
    cssVar: "--output-height",
  });

  const entries = useMemo(() => mergeEntries(local, remote), [local, remote]);

  // 主进程日志（含历史文件）只在面板展开时轮询，折叠后不做无用请求。
  useEffect(() => {
    if (collapsed) return;
    let active = true;
    const pull = (): void => {
      void fetchRemoteLogs({ limit: 2000 }).then((records) => {
        if (!active) return;
        setRemote(
          records.map((record) => ({
            id: record.id,
            at: record.at,
            level: record.level,
            source: record.source === "ui" ? record.scope : `${record.source}/${record.scope}`,
            message: record.message,
          })),
        );
      });
    };
    pull();
    const timer = window.setInterval(pull, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [collapsed]);

  const visible = useMemo(() => {
    if (filter === "all") return entries;
    if (filter === "warn")
      return entries.filter((entry) => entry.level !== "info" && entry.level !== "debug");
    return entries.filter((entry) => entry.level === "error");
  }, [entries, filter]);
  const errorCount = entries.filter((entry) => entry.level === "error").length;
  const warnCount = entries.filter((entry) => entry.level === "warn").length;

  // 有新日志时，只有用户本来就停在底部才自动滚动，避免打断向上翻看。
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when entries change
  useEffect(() => {
    if (collapsed) return;
    const list = listRef.current;
    if (list !== null && stickToBottom.current) list.scrollTop = list.scrollHeight;
  }, [visible, collapsed]);

  return (
    <section
      className={`output-panel${collapsed ? " is-collapsed" : ""}${
        resize.dragging ? " is-resizing" : ""
      }`}
      aria-label="输出"
      data-collapsed={collapsed}
    >
      {!collapsed && (
        <hr
          className="output-resize"
          aria-orientation="horizontal"
          aria-label="调整输出栏高度"
          title="拖动调整输出栏高度"
          onPointerDown={resize.onPointerDown}
        />
      )}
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
          {errorCount === 0 && warnCount > 0 && (
            <span className="output-panel-warn-count">{warnCount}</span>
          )}
        </button>

        <div className="output-panel-tabs" role="tablist" aria-label="输出视图">
          {(
            [
              { id: "logs", label: "日志" },
              { id: "shell", label: "沙箱" },
            ] as const
          ).map((item) => (
            <button
              type="button"
              key={item.id}
              role="tab"
              aria-selected={tab === item.id}
              className={`output-panel-tab${tab === item.id ? " is-active" : ""}`}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="output-panel-actions">
          {tab === "logs" &&
            FILTERS.map((value) => (
              <button
                type="button"
                key={value}
                className={`output-panel-filter${filter === value ? " is-active" : ""}`}
                onClick={() => setFilter(value)}
                aria-pressed={filter === value}
              >
                {value === "all" ? "全部" : value === "warn" ? "警告+" : "仅错误"}
              </button>
            ))}
          {tab === "logs" && (
            <button
              type="button"
              className="output-panel-clear"
              onClick={clearLogs}
              disabled={entries.length === 0}
            >
              清空
            </button>
          )}
        </div>
      </div>

      {!collapsed && tab === "shell" && (
        <div className="output-panel-body output-panel-shell">
          <SandboxShell taskId={taskId} api={sandbox} />
        </div>
      )}

      {!collapsed && tab === "logs" && (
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
