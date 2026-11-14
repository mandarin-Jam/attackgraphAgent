import type { TaskRecord, TaskState } from "@attackgraph/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

const TASK_STATE_LABELS: Readonly<Record<TaskState, string>> = Object.freeze({
  pending: "等待中",
  running: "运行中",
  paused: "已暂停",
  completed: "已完成",
  cancelled: "已取消",
});

const TASK_STATE_ORDER: readonly TaskState[] = [
  "running",
  "paused",
  "pending",
  "completed",
  "cancelled",
];

/** Short labels for dense count chips; intentionally distinct from badge text. */
const TASK_STATE_COUNT_LABELS: Readonly<Record<TaskState, string>> = Object.freeze({
  pending: "待启动",
  running: "活跃",
  paused: "暂停",
  completed: "完成",
  cancelled: "取消",
});

const DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium",
  timeStyle: "short",
});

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
  return Number.isNaN(date.getTime()) ? value : DATE_FORMAT.format(date);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTaskState(value: string): value is TaskState {
  return Object.hasOwn(TASK_STATE_LABELS, value);
}

export interface TaskConsoleProps {
  client: TaskConsoleApi;
  onSelectTask: (task: TaskRecord) => void;
  pollIntervalMs?: number;
  /** Notifies the parent whenever the task list changes. */
  onTasksChange?: (tasks: TaskRecord[]) => void;
  /** Bumping this value triggers an immediate refresh (e.g. after creation). */
  refreshKey?: number;
}

export function TaskConsole({
  client,
  onSelectTask,
  pollIntervalMs = POLL_INTERVAL_MS,
  onTasksChange,
  refreshKey = 0,
}: TaskConsoleProps) {
  const onTasksChangeRef = useRef(onTasksChange);
  useEffect(() => {
    onTasksChangeRef.current = onTasksChange;
  }, [onTasksChange]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [stateFilter, setStateFilter] = useState<TaskState | "all">("all");
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const activeRef = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await client.listTasks();
      if (activeRef.current) {
        const sorted = sortTasks(next);
        setTasks(sorted);
        onTasksChangeRef.current?.(sorted);
        setError(null);
        setUpdatedAt(new Date());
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

  useEffect(() => {
    if (refreshKey === 0) return;
    activeRef.current = true;
    void refresh();
  }, [refresh, refreshKey]);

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

  const counts = useMemo(() => {
    const byState = new Map<TaskState, number>();
    for (const task of tasks) byState.set(task.status, (byState.get(task.status) ?? 0) + 1);
    return byState;
  }, [tasks]);

  const visibleTasks = useMemo(
    () => (stateFilter === "all" ? tasks : tasks.filter((task) => task.status === stateFilter)),
    [stateFilter, tasks],
  );

  return (
    <section className="task-console" aria-labelledby="task-console-title">
      <div className="section-heading">
        <div>
          <h2 id="task-console-title">任务控制台</h2>
          <p className="section-hint">
            任务状态每 {Math.round(pollIntervalMs / 1000)} 秒刷新一次
            {updatedAt === null ? "。" : `，上次更新 ${DATE_FORMAT.format(updatedAt)}。`}
          </p>
        </div>
        <div className="heading-meta">
          <label className="canvas-control">
            <span>状态</span>
            <select
              name="task-state-filter"
              value={stateFilter}
              onChange={(event) => {
                const value = event.target.value;
                setStateFilter(isTaskState(value) ? value : "all");
              }}
            >
              <option value="all">全部</option>
              {TASK_STATE_ORDER.map((state) => (
                <option value={state} key={state}>
                  {TASK_STATE_LABELS[state]}（{counts.get(state) ?? 0}）
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="button" onClick={() => void refresh()}>
            刷新
          </button>
        </div>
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

      {!loading && tasks.length > 0 && (
        <fieldset className="task-console-counts" aria-label="任务状态统计">
          <span className="count-chip">
            全部 <strong>{tasks.length}</strong>
          </span>
          {TASK_STATE_ORDER.filter((state) => (counts.get(state) ?? 0) > 0).map((state) => (
            <span className="count-chip" key={state}>
              {TASK_STATE_COUNT_LABELS[state]} <strong>{counts.get(state)}</strong>
            </span>
          ))}
        </fieldset>
      )}

      {loading ? (
        <p className="empty-hint" role="status">
          正在加载任务…
        </p>
      ) : tasks.length === 0 ? (
        <p className="empty-hint">暂无任务。可在上方新建任务。</p>
      ) : visibleTasks.length === 0 ? (
        <p className="empty-hint" role="status">
          没有处于“{TASK_STATE_LABELS[stateFilter as TaskState]}”状态的任务。
        </p>
      ) : (
        <div className="table-scroll">
          <table className="task-table">
            <caption className="visually-hidden">任务列表，按创建时间从新到旧排序</caption>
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
              {visibleTasks.map((task) => {
                const actions = taskActions(task.status);
                const busy = busyId === task.id;
                return (
                  <tr key={task.id} aria-busy={busy}>
                    <td>
                      <div className="task-name">
                        <button
                          type="button"
                          className="link-button"
                          title={`打开任务 ${task.name}`}
                          onClick={() => onSelectTask(task)}
                        >
                          {task.name}
                        </button>
                        <span className="task-id mono" title={task.id} translate="no">
                          {task.id}
                        </span>
                      </div>
                    </td>
                    <td>
                      <StatusBadge status={task.status} pauseReason={task.pauseReason} />
                      {task.errorSummary !== undefined && (
                        <div className="muted small">{task.errorSummary}</div>
                      )}
                    </td>
                    <td>{task.mode === "multi" ? "多 Agent" : "单 Agent"}</td>
                    <td className="targets" title={task.targets.join(", ")}>
                      {task.targets.join(", ")}
                    </td>
                    <td>
                      <time className="task-time" dateTime={task.createdAt}>
                        {formatTime(task.createdAt)}
                      </time>
                    </td>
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
