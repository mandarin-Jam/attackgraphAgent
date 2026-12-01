import type { TaskRecord } from "@attackgraph/shared";
import { StatusBadge } from "../components/StatusBadge.js";

export interface TaskListPaneProps {
  tasks: readonly TaskRecord[];
  activeTaskId: string | null;
  loading: boolean;
  onOpen: (task: TaskRecord) => void;
}

/** 侧边栏的任务列表：点击即在标签页中打开。 */
export function TaskListPane({ tasks, activeTaskId, loading, onOpen }: TaskListPaneProps) {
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
    </div>
  );
}
