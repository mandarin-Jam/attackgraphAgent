import type { KeyboardEvent } from "react";
import type { OpenTab, TaskView } from "./workspace-state.js";

/**
 * 编辑器式标签栏。
 *
 * 栏里只展示当前任务的「推理」「资产」两个视图标签，任务名由状态栏承载。
 */

export interface TabBarProps {
  tabs: readonly OpenTab[];
  activeId: string | null;
  /** 当前任务正在显示哪个视图。 */
  activeView: TaskView;
  onSelectView: (taskId: string, view: TaskView) => void;
  /** 是否存在常驻对话区；没有任务时不需要折叠按钮。 */
  chatVisible?: boolean;
  chatCollapsed?: boolean;
  onToggleChat?: () => void;
}

const VIEW_ORDER: readonly TaskView[] = ["reasoning", "assets"];

const VIEW_LABELS: Readonly<Record<TaskView, string>> = Object.freeze({
  reasoning: "推理",
  assets: "资产",
});

export function TabBar({
  tabs,
  activeId,
  activeView,
  onSelectView,
  chatVisible = false,
  chatCollapsed = false,
  onToggleChat,
}: TabBarProps) {
  if (tabs.length === 0) return null;

  const handleViewKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    taskId: string,
    index: number,
  ): void => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + delta + VIEW_ORDER.length) % VIEW_ORDER.length;
    const next = VIEW_ORDER[nextIndex];
    if (next === undefined) return;
    onSelectView(taskId, next);
    const buttons =
      event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  };

  return (
    <div className="ide-tabs" role="tablist" aria-label="打开的任务">
      {tabs.map((tab) => {
        const active = tab.taskId === activeId;
        return (
          <div
            className={`ide-tab${active ? " is-active" : ""}`}
            key={tab.taskId}
            data-tab={tab.taskId}
          >
            {active && (
              <span className="ide-tab-views" role="tablist" aria-label={`${tab.title} 视图`}>
                {VIEW_ORDER.map((view, index) => {
                  const selected = view === activeView;
                  return (
                    <button
                      type="button"
                      key={view}
                      role="tab"
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      className={`ide-tab-view${selected ? " is-active" : ""}`}
                      onClick={() => onSelectView(tab.taskId, view)}
                      onKeyDown={(event) => handleViewKeyDown(event, tab.taskId, index)}
                    >
                      {VIEW_LABELS[view]}
                    </button>
                  );
                })}
              </span>
            )}
          </div>
        );
      })}
      {chatVisible && onToggleChat !== undefined && (
        <button
          type="button"
          className="ide-tabstrip-action"
          aria-label={chatCollapsed ? "展开对话区" : "收起对话区"}
          aria-pressed={chatCollapsed}
          title={chatCollapsed ? "展开对话区" : "收起对话区"}
          onClick={onToggleChat}
        >
          {chatCollapsed ? "»" : "«"}
        </button>
      )}
    </div>
  );
}
