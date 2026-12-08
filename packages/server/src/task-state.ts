import {
  AttackgraphError,
  canTransitionTask,
  type PauseReason,
  type TaskOutcome,
  type TaskRecord,
  type TaskState,
} from "@attackgraph/shared";

export interface TaskTransitionOptions {
  /** Timestamp recorded on transitions that end or pause the task. */
  now?: string;
  /** Required when moving to `paused`; defaults to a user pause. */
  pauseReason?: PauseReason;
  /** Recorded when moving to `completed`; defaults to `success`. */
  outcome?: TaskOutcome;
  errorSummary?: string;
}

function fail(message: string, details?: Record<string, unknown>): never {
  throw new AttackgraphError("INVALID_STATE", message, details);
}

function clearLifecycle(record: TaskRecord): TaskRecord {
  const next: TaskRecord = {
    ...record,
    pauseReason: undefined,
    outcome: undefined,
    errorSummary: undefined,
    endedAt: undefined,
  };
  return next;
}

/**
 * Pure task state machine (IMPLEMENTATION §2.1). Callers persist the returned
 * record; terminal states are immutable.
 */
export function transitionTask(
  record: TaskRecord,
  to: TaskState,
  options: TaskTransitionOptions = {},
): TaskRecord {
  if (!canTransitionTask(record.status, to)) {
    fail(`cannot transition task ${record.id} from ${record.status} to ${to}`, {
      task: record.id,
      from: record.status,
      to,
    });
  }

  const now = options.now ?? new Date().toISOString();

  switch (to) {
    case "running": {
      return { ...clearLifecycle(record), status: "running" };
    }
    case "paused": {
      return {
        ...clearLifecycle(record),
        status: "paused",
        pauseReason: options.pauseReason ?? "user",
      };
    }
    case "completed": {
      return {
        ...clearLifecycle(record),
        status: "completed",
        outcome: options.outcome ?? "success",
        endedAt: now,
        ...(options.errorSummary === undefined ? {} : { errorSummary: options.errorSummary }),
      };
    }
    case "cancelled": {
      return { ...clearLifecycle(record), status: "cancelled", endedAt: now };
    }
    case "archived": {
      return { ...clearLifecycle(record), status: "archived", endedAt: now };
    }
    case "pending": {
      return clearLifecycle(record);
    }
    default: {
      return record;
    }
  }
}

/**
 * Service restart semantics (DESIGN F.2.3): a running task becomes paused
 * with `pause_reason=restart`; every other state is left untouched.
 */
export function recoverTaskAfterRestart(
  record: TaskRecord,
  options: { now?: string } = {},
): TaskRecord {
  if (record.status !== "running") return record;
  return transitionTask(record, "paused", {
    pauseReason: "restart",
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}
