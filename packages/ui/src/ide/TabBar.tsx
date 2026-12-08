import type { OpenTab } from "./workspace-state.js";

/**
 * 编辑器式标签栏。
 *
 * 只展示打开的任务标签，任务名由状态栏承载；
 * 激活标签上标注当前视图（主区只有推理画布一种视图）。
 */

export interface TabBarProps {
  tabs: readonly OpenTab[];
  activeId: string | null;
  /** 是否存在常驻对话区；没有任务时不需要折叠按钮。 */
  chatVisible?: boolean;
  chatCollapsed?: boolean;
  onToggleChat?: () => void;
  /** 归档视图下显示的「返回任务列表」按钮回调。 */
  onBackFromArchived?: () => void;
}

export function TabBar({
  tabs,
  activeId,
  chatVisible = false,
  chatCollapsed = false,
  onToggleChat,
  onBackFromArchived,
}: TabBarProps) {
  if (tabs.length === 0 && onBackFromArchived === undefined) return null;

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
              <span className="ide-tab-views">
                <span className="ide-tab-view is-active">推理</span>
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
      {onBackFromArchived !== undefined && (
        <button
          type="button"
          className="ide-tabstrip-action"
          aria-label="返回任务列表"
          title="返回任务列表"
          onClick={onBackFromArchived}
        >
          返回
        </button>
      )}
    </div>
  );
}
