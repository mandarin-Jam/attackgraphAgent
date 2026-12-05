import { taskStatusText } from "./TaskContextMenu.js";
import type { ThemeMode } from "./theme.js";

export interface StatusBarProps {
  taskName: string | null;
  taskStatus: string | null;
  streamState: string | null;
  tabCount: number;
  /** 当前主题模式；缺省时不渲染切换按钮（兼容旧调用）。 */
  theme?: ThemeMode;
  onToggleTheme?: () => void;
}

/** 底部状态栏，与 VS Code 同位置，展示当前任务、事件流状态与主题切换。 */
export function StatusBar({
  taskName,
  taskStatus,
  streamState,
  tabCount,
  theme,
  onToggleTheme,
}: StatusBarProps) {
  // 状态文案与右键菜单共用 `taskStatusText`，避免两处映射漂移。
  const statusText = taskStatus === null ? null : taskStatusText(taskStatus);
  const isDark = theme !== "light";
  return (
    <footer className="ide-statusbar" role="contentinfo">
      <div className="ide-statusbar-left">
        {taskName !== null && <span className="ide-status-item">{taskName}</span>}
        {statusText !== null && <span className="ide-status-item">{statusText}</span>}
      </div>
      <div className="ide-statusbar-right">
        {streamState !== null && (
          <span className="ide-status-item" title="任务事件流状态">
            {streamState}
          </span>
        )}
        <span className="ide-status-item">{tabCount} 个标签</span>
        {theme !== undefined && onToggleTheme !== undefined && (
          <button
            type="button"
            className="ide-theme-toggle"
            onClick={onToggleTheme}
            aria-label={isDark ? "切换到浅色主题" : "切换到深色主题"}
            title={isDark ? "切换到浅色主题" : "切换到深色主题"}
          >
            {isDark ? "☀ 浅色" : "☾ 深色"}
          </button>
        )}
      </div>
    </footer>
  );
}
