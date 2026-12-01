import type { TaskRecord } from "@attackgraph/shared";
import { useEffect, useState } from "react";
import { menuItemsFor, type TaskAction, TaskContextMenu } from "./TaskContextMenu.js";

export interface TaskListPaneProps {
  tasks: readonly TaskRecord[];
  activeTaskId: string | null;
  loading: boolean;
  onOpen: (task: TaskRecord) => void;
  /** 右键菜单触发的任务操作；不传则不显示菜单。 */
  onAction?: (task: TaskRecord, action: TaskAction) => void;
  /** 右键时重新取一次最新状态，避免菜单基于过期数据。 */
  onRefreshTask?: (taskId: string) => Promise<TaskRecord>;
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
  onRefreshTask,
}: TaskListPaneProps) {
  const [menu, setMenu] = useState<MenuState | null>(null);

  // 列表数据更新后（例如状态事件到达），菜单里的状态要跟着走。
  useEffect(() => {
    if (menu === null) return;
    const latest = tasks.find((task) => task.id === menu.task.id);
    if (latest === undefined || latest === menu.task) return;
    setMenu((current) => (current === null ? null : { ...current, task: latest }));
  }, [menu, tasks]);

  const openMenu = (task: TaskRecord, x: number, y: number): void => {
    setMenu({ task, x, y });
    if (onRefreshTask === undefined) return;
    void onRefreshTask(task.id)
      .then((fresh) => {
        setMenu((current) =>
          current === null || current.task.id !== fresh.id ? current : { ...current, task: fresh },
        );
      })
      .catch(() => {
        // 取不到就用列表里的快照，不影响菜单可用。
      });
  };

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
                  openMenu(task, event.clientX, event.clientY);
                }}
                title={`${task.name}\n${task.id}`}
              >
                <span className="ide-task-name">{task.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {menu !== null && onAction !== undefined && (
        <TaskContextMenu
          x={menu.x}
          y={menu.y}
          status={menu.task.status}
          items={menuItemsFor(menu.task.status)}
          onSelect={(action) => onAction(menu.task, action)}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
