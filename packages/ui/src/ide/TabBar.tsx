import { type KeyboardEvent, useCallback } from "react";
import type { OpenTab } from "./workspace-state.js";

export interface TabBarProps {
  tabs: readonly OpenTab[];
  activeId: string | null;
  onActivate: (taskId: string) => void;
  onClose: (taskId: string) => void;
}

/**
 * 编辑器式标签栏。
 *
 * 键盘操作与 VS Code 一致：←/→ 移动焦点并激活，Delete 或 Backspace 关闭。
 */
export function TabBar({ tabs, activeId, onActivate, onClose }: TabBarProps) {
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        const tab = tabs[index];
        if (tab !== undefined) onClose(tab.taskId);
        return;
      }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (tabs.length === 0) return;
      event.preventDefault();
      const delta = event.key === "ArrowRight" ? 1 : -1;
      const next = tabs[(index + delta + tabs.length) % tabs.length];
      if (next === undefined) return;
      onActivate(next.taskId);
      const buttons =
        event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[data-tab]");
      buttons?.[(index + delta + tabs.length) % tabs.length]?.focus();
    },
    [onActivate, onClose, tabs],
  );

  if (tabs.length === 0) return null;

  return (
    <div className="ide-tabs" role="tablist" aria-label="打开的任务">
      {tabs.map((tab, index) => {
        const active = tab.taskId === activeId;
        return (
          <div
            className={`ide-tab${active ? " is-active" : ""}`}
            key={tab.taskId}
            data-tab={tab.taskId}
          >
            <button
              type="button"
              role="tab"
              className="ide-tab-label"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              title={tab.title}
              onClick={() => onActivate(tab.taskId)}
              onKeyDown={(event) => handleKeyDown(event, index)}
            >
              {tab.title}
            </button>
            <button
              type="button"
              className="ide-tab-close"
              aria-label={`关闭 ${tab.title}`}
              onClick={() => onClose(tab.taskId)}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
