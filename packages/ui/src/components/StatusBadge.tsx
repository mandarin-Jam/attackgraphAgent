import type { TaskState } from "@attackgraph/shared";

const LABELS: Record<TaskState, string> = {
  pending: "等待中",
  running: "运行中",
  paused: "已暂停",
  completed: "已完成",
  cancelled: "已取消",
};

export interface StatusBadgeProps {
  status: TaskState;
  pauseReason?: string;
}

export function StatusBadge({ status, pauseReason }: StatusBadgeProps) {
  const reason = status === "paused" && pauseReason !== undefined ? ` (${pauseReason})` : "";
  return (
    <span className={`status-badge status-${status}`}>
      <span className="status-dot" aria-hidden="true" />
      {LABELS[status]}
      {reason}
    </span>
  );
}
