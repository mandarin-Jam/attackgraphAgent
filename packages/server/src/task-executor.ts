import type {
  Conversation,
  GraphAppendOutcome,
  GraphToolStore,
  McpEndpoint,
} from "@attackgraph/agent";
import type { NewEventInput } from "@attackgraph/core";
import type { Vulnerability } from "@attackgraph/reports";
import type { StagedAttachment, TaskRecord, TaskSpec } from "@attackgraph/shared";
import type { FunctionTool, ToolInputParameters } from "@openai/agents";
import type { TaskEventStore } from "./event-store.js";

/**
 * SVC-3 / AGT-5 runtime seam: the service owns lifecycle and persistence, the
 * executor owns model-driven work. `@attackgraph/agent` never imports server.
 */

/** Live run feedback forwarded to the event hub (tool activity / reasoning / draft text). */
export type TaskActivityPayload =
  | { kind: "tool_start"; tool: string; inputSummary?: string }
  | { kind: "tool_end"; tool: string; outputSummary?: string }
  | { kind: "thought_delta"; text: string }
  | { kind: "text_delta"; text: string };

/** Typing is intentional: `kind` narrows the payload, so a spread would lose it. */
export type TaskActivityHandler = (activity: TaskActivityPayload) => void;

/** Structured turn of one model call, as produced by the agent loop. */
export interface TaskTurn {
  thoughts: string[];
  toolCalls: { name: string; inputSummary: string; outputSummary: string }[];
  reply: string;
  /** Grouping id from the loop; see `AgentTurn.turnId`. */
  turnId?: string;
}

export type TaskTurnHandler = (turn: TaskTurn) => void | Promise<void>;

export interface TaskExecutionRequest {
  task: TaskRecord;
  /** Parsed task config retained by the service (model, description, sandbox). */
  spec?: TaskSpec;
  /** User attachments staged for this run, surfaced to the agent prompt. */
  stagedAttachments?: readonly StagedAttachment[];
  /** MCP servers opened for this run; the runtime closes them when it ends. */
  mcp?: {
    endpoints: readonly McpEndpoint[];
    close: () => Promise<void>;
  };
  /** MCP tools already wrapped for the model (composer + taskAgents share these). */
  mcpTools?: readonly FunctionTool<unknown, ToolInputParameters, unknown>[];
  /** Event store bound to the task; tools append through `store`. */
  events: TaskEventStore;
  /** Root graph tool store, bound to the task's primary chain. */
  store: GraphToolStore;
  /**
   * Task-scoped conversation. The service owns the single instance so the user
   * chat panel and every agent share one log and cursor file.
   */
  conversation: Conversation;
  /** True when the task was paused and is being resumed. */
  resume?: boolean;
  /** True when the task had summarized and was woken by an operator message:
   * it does not drive itself forward, it acts on the given instruction.
   */
  awaitingInstruction?: boolean;
  /**
   * Explicit vulnerability persistence: the executor seeds the report book with
   * already ingested reports and saves each new finding, so the database (not
   * a directory scan) is the source for AI duplicate detection.
   */
  vulnerabilities?: {
    initial: readonly Vulnerability[];
    save: (report: Vulnerability) => void;
  };
  /** Live run feedback; the executor forwards tool activity and draft text. */
  onActivity?: TaskActivityHandler;
  /**
   * One structured turn per model call (reasoning / tool calls / reply). The
   * service writes these into the conversation as `thought` / `tool` / `output`
   * records, so the chat panel renders process and conversation from facts
   * rather than from prompt-guessed prose.
   */
  onTurn?: TaskTurnHandler;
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

/** Container handle used by the host-side terminal bridge (ttyd). */
export interface SandboxShellTarget {
  containerId: string;
}

export interface TaskExecutor {
  start(request: TaskExecutionRequest): TaskExecutionControl | Promise<TaskExecutionControl>;
  /** Best-effort cleanup of sandbox resources left by a previous process. */
  reap?(): Promise<void>;
  /** Release a task's retained sandbox (for example when the task is deleted). */
  dispose?(taskId: string): Promise<void>;
  /** Release every retained sandbox on application shutdown. */
  shutdown?(): Promise<void>;
  /** Container id for the host-side terminal (ttyd runs `docker exec -it`). */
  shellTarget?(taskId: string): Promise<SandboxShellTarget>;
}

/** The conversation facts a graph tool needs to bind a node to a message. */
export type ConversationHeadReader = Pick<Conversation, "head">;

/**
 * Bind the server's single-writer event store to the narrow graph tool port
 * used by `@attackgraph/agent`.
 *
 * `currentMessage` makes nodes remember the chat message they were produced in:
 * the conversation is the live log, so its newest record is the message the
 * model is reasoning inside when it calls a graph tool.
 */
export function createEventGraphToolStore(
  events: TaskEventStore,
  chain: string,
  agent: string,
  conversation?: ConversationHeadReader,
): GraphToolStore {
  return {
    chain,
    agent,
    projection: () => events.projectionOf(chain),
    append: async (inputs: readonly NewEventInput[]): Promise<GraphAppendOutcome> => {
      const result = await events.append(chain, inputs);
      return { revision: result.revision, duplicates: result.duplicates };
    },
    ...(conversation === undefined
      ? {}
      : {
          currentMessage: async () => {
            const head = await conversation.head();
            return head === undefined ? undefined : { messageId: head.messageId };
          },
        }),
  };
}
