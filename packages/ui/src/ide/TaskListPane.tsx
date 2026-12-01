import type { TaskRecord } from "@attackgraph/shared";
import { useState } from "react";
import { StatusBadge } from "../components/StatusBadge.js";
import { menuItemsFor, type TaskAction, TaskContextMenu } from "./TaskContextMenu.js";

export interface TaskListPaneProps {
  tasks: readonly TaskRecord[];
  activeTaskId: string | null;
  loading: boolean;
  onOpen: (task: TaskRecord) => void;
  /** 右键菜单触发的任务操作；不传则不显示菜单。 */
  onAction?: (task: TaskRecord, action: TaskAction) => void;
}

interface MenuState {
  task: TaskRecord;
  x: number;
  y: number;
}

/** 侧边栏的任务列表：左键打开标签，右键弹出任务操作菜单。 */
export function TaskListPane({
  tasks,
  activeTaskId,
  loading,
  onOpen,
  onAction,
}: TaskListPaneProps) {
  const [menu, setMenu] = useState<MenuState | null>(null);

  return (
    <div className="ide-pane">
      {loading && tasks.length === 0 ? (
        <p className="ide-pane-hint">正在加载任务…</p>
      ) : tasks.length === 0 ? (
        <p className="ide-pane-hint">当前工作区还没有任务。</p>
      ) : (
        <ul className="ide-task-list">
          {tasks.map((task) => (
            <li key={task.id}>
              <button
                type="button"
                className={`ide-task-item${task.id === activeTaskId ? " is-active" : ""}`}
                onClick={() => onOpen(task)}
                onContextMenu={(event) => {
                  if (onAction === undefined) return;
                  event.preventDefault();
                  setMenu({ task, x: event.clientX, y: event.clientY });
                }}
                title={`${task.name}\n${task.id}`}
              >
                <span className="ide-task-name">{task.name}</span>
                <StatusBadge
                  status={task.status}
                  {...(task.pauseReason === undefined ? {} : { pauseReason: task.pauseReason })}
                />
              </button>
            </li>
          ))}
        </ul>
      )}

      {menu !== null && onAction !== undefined && (
        <TaskContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItemsFor(menu.task.status)}
          onSelect={(action) => onAction(menu.task, action)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
