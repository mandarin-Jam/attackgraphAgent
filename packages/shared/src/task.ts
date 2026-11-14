import { z } from "zod";
import { MAX_TITLE_LENGTH } from "./constants.js";
import {
  PauseReasonSchema,
  TaskModeSchema,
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
  mode: TaskModeSchema,
  model: z.string().min(1).max(200),
  status: TaskStateSchema,
  pauseReason: PauseReasonSchema.optional(),
  outcome: TaskOutcomeSchema.optional(),
  errorSummary: z.string().max(4096).optional(),
  createdAt: z.iso.datetime(),
  endedAt: z.iso.datetime().optional(),
  configPath: z.string().max(4096).optional(),
  runDir: z.string().min(1).max(4096),
  chains: z.array(ChainNameSchema),
});

export type TaskRecord = z.infer<typeof TaskRecordSchema>;

/**
 * Allowed task lifecycle transitions (IMPLEMENTATION §2.1).
 * `running -> paused` covers both user pause and service-restart recovery.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
  pending: ["running", "cancelled"],
  running: ["paused", "completed", "cancelled"],
  paused: ["running", "cancelled"],
  completed: [],
  cancelled: [],
};

export function canTransitionTask(from: TaskState, to: TaskState): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

/** True when the task is in a terminal state and therefore read-only. */
export function isTerminalTaskState(state: TaskState): boolean {
  return state === "completed" || state === "cancelled";
}
