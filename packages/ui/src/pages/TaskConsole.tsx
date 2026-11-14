import type { TaskRecord, TaskState } from "@attackgraph/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { StatusBadge } from "../components/StatusBadge.js";

/** UI-2: task console with lifecycle actions over the local service. */

export interface TaskConsoleApi {
  listTasks(): Promise<TaskRecord[]>;
  pauseTask(taskId: string): Promise<TaskRecord>;
  resumeTask(taskId: string): Promise<TaskRecord>;
  cancelTask(taskId: string): Promise<TaskRecord>;
  deleteTask(taskId: string): Promise<void>;
}

export interface TaskActions {
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
}

const POLL_INTERVAL_MS = 10_000;

export function taskActions(status: TaskState): TaskActions {
  return {
    canPause: status === "running",
    canResume: status === "pending" || status === "paused",
    canCancel: status === "pending" || status === "running" || status === "paused",
  };
}

export function sortTasks(tasks: readonly TaskRecord[]): TaskRecord[] {
  return [...tasks].sort((left, right) => {
    if (left.createdAt === right.createdAt) return 0;
    return left.createdAt < right.createdAt ? 1 : -1;
  });
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface TaskConsoleProps {
  client: TaskConsoleApi;
  onSelectTask: (task: TaskRecord) => void;
  pollIntervalMs?: number;
}

export function TaskConsole({
  client,
  onSelectTask,
  pollIntervalMs = POLL_INTERVAL_MS,
}: TaskConsoleProps) {
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const activeRef = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await client.listTasks();
      if (activeRef.current) {
        setTasks(sortTasks(next));
        setError(null);
      }
    } catch (reason) {
      if (activeRef.current) setError(messageOf(reason));
    } finally {
      if (activeRef.current) setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    activeRef.current = true;
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, pollIntervalMs);
    return () => {
      activeRef.current = false;
      clearInterval(timer);
    };
  }, [refresh, pollIntervalMs]);

  const runAction = useCallback(
    async (task: TaskRecord, action: () => Promise<unknown>) => {
      setBusyId(task.id);
      setError(null);
      setNotice(null);
      try {
        await action();
        await refresh();
        if (activeRef.current) setNotice("服务操作完成");
      } catch (reason) {
        if (activeRef.current) setError(messageOf(reason));
      } finally {
        if (activeRef.current) setBusyId(null);
      }
    },
    [refresh],
  );

  const handleDelete = (task: TaskRecord): void => {
    const confirmed = globalThis.confirm?.(
      `删除任务「${task.name}」？未删除的运行目录仍保留在磁盘上。`,
    );
    if (confirmed !== true) return;
    void runAction(task, () => client.deleteTask(task.id));
  };

  return (
    <section className="task-console" aria-labelledby="task-console-title">
      <div className="section-heading">
        <div>
          <h2 id="task-console-title">任务控制台</h2>
          <p className="section-hint">任务状态每 {pollIntervalMs / 1000} 秒刷新一次。</p>
        </div>
        <button type="button" className="button" onClick={() => void refresh()}>
          刷新
        </button>
      </div>

      {error !== null && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {notice !== null && error === null && (
        <div className="alert alert-success" role="status">
          {notice}
        </div>
      )}

      {loading ? (
        <p className="empty-hint" role="status">
          正在加载任务…
        </p>
      ) : tasks.length === 0 ? (
        <p className="empty-hint">暂无任务。可使用 CLI 创建任务后在此查看。</p>
      ) : (
        <div className="table-scroll">
          <table className="task-table">
            <thead>
              <tr>
                <th scope="col">任务</th>
                <th scope="col">状态</th>
                <th scope="col">模式</th>
                <th scope="col">目标</th>
                <th scope="col">创建时间</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => {
                const actions = taskActions(task.status);
                const busy = busyId === task.id;
                return (
                  <tr key={task.id}>
                    <td>
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => onSelectTask(task)}
                      >
                        {task.name}
                      </button>
                      <div className="muted mono">{task.id}</div>
                    </td>
                    <td>
                      <StatusBadge status={task.status} pauseReason={task.pauseReason} />
                      {task.errorSummary !== undefined && (
                        <div className="muted small">{task.errorSummary}</div>
                      )}
                    </td>
                    <td>{task.mode === "multi" ? "多 Agent" : "单 Agent"}</td>
                    <td className="targets">{task.targets.join(", ")}</td>
                    <td>{formatTime(task.createdAt)}</td>
                    <td>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="button button-small"
                          disabled={!actions.canPause || busy}
                          onClick={() => void runAction(task, () => client.pauseTask(task.id))}
                        >
                          暂停
                        </button>
                        <button
                          type="button"
                          className="button button-small"
                          disabled={!actions.canResume || busy}
                          onClick={() => void runAction(task, () => client.resumeTask(task.id))}
                        >
                          恢复
                        </button>
                        <button
                          type="button"
                          className="button button-small"
                          disabled={!actions.canCancel || busy}
                          onClick={() => void runAction(task, () => client.cancelTask(task.id))}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="button button-small button-danger"
                          disabled={busy}
                          onClick={() => handleDelete(task)}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
