import { z } from "zod";
import { MAX_TITLE_LENGTH } from "./constants.js";
import {
  PauseReasonSchema,
  TaskOutcomeSchema,
  type TaskState,
  TaskStateSchema,
} from "./ontology.js";
import { ChainNameSchema } from "./refs.js";

/** Service-layer task record; never written into chain metadata (IMPLEMENTATION §2.1). */
export const TaskRecordSchema = z.strictObject({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(MAX_TITLE_LENGTH),
  targets: z.array(z.string().min(1)).min(1),
  model: z.string().min(1).max(200),
  status: TaskStateSchema,
  pauseReason: PauseReasonSchema.optional(),
  outcome: TaskOutcomeSchema.optional(),
  errorSummary: z.string().max(4096).optional(),
  createdAt: z.iso.datetime(),
  endedAt: z.iso.datetime().optional(),
  runDir: z.string().min(1).max(4096),
  chains: z.array(ChainNameSchema),
});

export type TaskRecord = z.infer<typeof TaskRecordSchema>;

/**
 * Allowed task lifecycle transitions (IMPLEMENTATION §2.1).
 * `running -> paused` covers both user pause and service-restart recovery.
 * `completed` is resumable (the agent summarized and awaits instructions).
 * `cancelled` and `archived` are both terminal: a cancelled task is discarded
 * outright, while an archived task keeps its run on disk read-only.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  pending: ["running", "cancelled", "archived"],
  running: ["paused", "completed", "cancelled", "archived"],
  paused: ["running", "cancelled", "archived"],
  completed: ["running", "cancelled", "archived"],
  cancelled: [],
  archived: [],
};

export function canTransitionTask(from: TaskState, to: TaskState): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

/** True when the task is read-only: no further agent work is possible. */
export function isTerminalTaskState(state: TaskState): boolean {
  return state === "cancelled" || state === "archived";
}

/** True when the agent has stopped but the run can be resumed with new input. */
export function isResumableTaskState(state: TaskState): boolean {
  return state === "pending" || state === "paused" || state === "completed";
}
