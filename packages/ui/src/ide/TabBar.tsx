import type { KeyboardEvent } from "react";
import type { OpenTab, TaskView } from "./workspace-state.js";

/**
 * 编辑器式标签栏。
 *
 * 栏里每个打开的任务占一个标签；当前激活的标签内部再分出
 * 「推理」「资产」两个平级视图标签，与 VS Code 的编辑器分页一致。
 */

export interface TabBarProps {
  tabs: readonly OpenTab[];
  activeId: string | null;
  /** 当前任务正在显示哪个视图。 */
  activeView: TaskView;
  onActivate: (taskId: string) => void;
  onSelectView: (taskId: string, view: TaskView) => void;
  onClose: (taskId: string) => void;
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
  onActivate,
  onSelectView,
  onClose,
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
            <span className="ide-tab-task">
              <button
                type="button"
                className="ide-tab-label"
                title={tab.title}
                onClick={() => onActivate(tab.taskId)}
              >
                {tab.title}
              </button>
              <button
                type="button"
                className="ide-tab-close"
                aria-label={`关闭 ${tab.title}`}
                title={`关闭 ${tab.title}`}
                onClick={() => onClose(tab.taskId)}
              >
                ×
              </button>
            </span>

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
    </div>
  );
}
