import type { GraphAppendOutcome, GraphToolStore } from "@attackgraph/agent";
import type { NewEventInput } from "@attackgraph/core";
import type { TaskRecord, TaskSpec } from "@attackgraph/shared";
import type { TaskEventStore } from "./event-store.js";

/**
 * SVC-3 / AGT-5 runtime seam: the service owns lifecycle and persistence, the
 * executor owns model-driven work. `@attackgraph/agent` never imports server.
 */

export interface TaskExecutionRequest {
  task: TaskRecord;
  /** Parsed task config retained by the service (model, description, sandbox). */
  spec?: TaskSpec;
  /** Event store bound to the task; tools append through `store`. */
  events: TaskEventStore;
  /** Root graph tool store, bound to the task's primary chain. */
  store: GraphToolStore;
  /** True when the task was paused and is being resumed. */
  resume?: boolean;
}

export type TaskExecutionStatus = "completed" | "paused" | "cancelled" | "error";

export interface TaskExecutionOutcome {
  status: TaskExecutionStatus;
  output?: string;
  error?: { code: string; message: string };
}

export interface TaskExecutionControl {
  /** Resolves when the underlying loop reaches a terminal status. */
  readonly result: Promise<TaskExecutionOutcome>;
  /** Cooperative checkpoint: stop before the next action. */
  pause(): void;
  /** Abort immediately; terminal. */
  cancel(reason?: string): void;
}

export interface TaskExecutor {
  start(request: TaskExecutionRequest): TaskExecutionControl | Promise<TaskExecutionControl>;
  /** Best-effort cleanup of sandbox resources left by a previous process. */
  reap?(): Promise<void>;
}

/**
 * Bind the server's single-writer event store to the narrow graph tool port
 * used by `@attackgraph/agent`.
 */
export function createEventGraphToolStore(
  events: TaskEventStore,
  chain: string,
  agent: string,
): GraphToolStore {
  return {
    chain,
    agent,
    projection: () => events.projectionOf(chain),
    append: async (inputs: readonly NewEventInput[]): Promise<GraphAppendOutcome> => {
      const result = await events.append(chain, inputs);
      return { revision: result.revision, duplicates: result.duplicates };
    },
  };
}
