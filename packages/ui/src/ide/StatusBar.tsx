import { taskStatusText } from "./TaskContextMenu.js";

export interface StatusBarProps {
  taskName: string | null;
  taskStatus: string | null;
  streamState: string | null;
  health: "checking" | "ok" | "down";
  tabCount: number;
}

const HEALTH_TEXT: Readonly<Record<StatusBarProps["health"], string>> = Object.freeze({
  checking: "连接中…",
  ok: "后端在线",
  down: "后端不可达",
});

/** 底部状态栏，与 VS Code 同位置，展示当前任务与后端连接状态。 */
export function StatusBar({ taskName, taskStatus, streamState, health, tabCount }: StatusBarProps) {
  // 状态文案与右键菜单共用 `taskStatusText`，避免两处映射漂移。
  const statusText = taskStatus === null ? null : taskStatusText(taskStatus);
  return (
    <footer className="ide-statusbar" role="contentinfo">
      <div className="ide-statusbar-left">
        <span className={`ide-status-item ide-status-${health}`}>{HEALTH_TEXT[health]}</span>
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
      </div>
    </footer>
  );
}
