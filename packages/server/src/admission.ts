import { AttackgraphError, type TaskRecord } from "@attackgraph/shared";

/**
 * SVC-5: task-level admission control against `max_concurrent_tasks`.
 * Pending/paused tasks are queued, not running, and do not consume a slot.
 */

export interface TaskCapacityInput {
  maxConcurrentTasks: number;
  tasks: readonly TaskRecord[];
  /** Ignore this task (resume checks count every *other* active task). */
  excludeId?: string;
}

export function activeTaskCount(tasks: readonly TaskRecord[], excludeId?: string): number {
  return tasks.filter((task) => task.id !== excludeId && task.status === "running").length;
}

/** Throws `CONFLICT` when admitting one more task would exceed the limit. */
export function assertTaskCapacity(input: TaskCapacityInput): void {
  const active = activeTaskCount(input.tasks, input.excludeId);
  if (active >= input.maxConcurrentTasks) {
    throw new AttackgraphError("CONFLICT", "并发任务已达上限", {
      limit: input.maxConcurrentTasks,
      active,
    });
  }
}
