import type { ReportStore } from "@attackgraph/reports";
import type { FunctionTool, ModelProvider } from "@openai/agents";
import {
  type AgentControl,
  createTaskAgent,
  SdkAgentRunner,
  SingleAgentLoop,
} from "./agent-loop.js";
import {
  type AgentPresence,
  createCommunicationTool,
  createMessageDeliveryFilter,
} from "./communication.js";
import type { GraphToolStore } from "./graph-tools.js";
import type { Mailbox } from "./mailbox.js";
import type {
  TaskAgentExecutionContext,
  TaskAgentExecutor,
  TaskAgentOutcome,
} from "./multi-agent.js";
import type { ToolCatalogEntry } from "./prompts.js";

export interface TaskAgentConfig {
  targets: readonly string[];
  language?: string;
}

export interface LoopTaskAgentExecutorOptions {
  task: TaskAgentConfig;
  model: string;
  /** Each task agent gets its own store bound to its chain and agent name. */
  storeFor: (context: TaskAgentExecutionContext) => GraphToolStore;
  modelProvider?: ModelProvider;
  /** Shared task-level report store; taskAgents can archive findings into it. */
  reports?: ReportStore;
  /** Optional parent control; cancellation propagates through the signal. */
  control?: AgentControl;
  /** Action tools shared with taskAgents (shell). */
  extraTools?: readonly FunctionTool[];
  /** MCP tools shared with taskAgents (same server set as the composer agent). */
  mcpTools?: readonly FunctionTool[];
  /** Display-only MCP tool names/descriptions shown in the task agent prompt. */
  mcpToolCatalog?: readonly ToolCatalogEntry[];
  /** CLI catalog shared with taskAgents; display only. */
  toolCatalog?: readonly ToolCatalogEntry[];
  /** Per-task shared mailbox; when set, taskAgents get `communicate`. */
  mailbox?: Mailbox;
  presence?: AgentPresence;
}

/**
 * AGT-6 adapter: run each task agent through the AGT-5 single-agent loop with a
 * dedicated chain. The SDK runner owns model calls; all state stays in events.
 */
export class LoopTaskAgentExecutor implements TaskAgentExecutor {
  constructor(private readonly options: LoopTaskAgentExecutorOptions) {}

  async run(context: TaskAgentExecutionContext): Promise<TaskAgentOutcome> {
    const store = this.options.storeFor(context);
    const unregister = this.options.presence?.register({
      id: context.id,
      name: context.agent,
      chain: context.chain,
      role: "task",
    });
    try {
      // Skill tool lists are semantic guidance only: sandbox tools are not
      // filtered in code, so a task agent can always use the runtime's full set.
      const actionTools = this.options.extraTools ?? [];
      const communication =
        this.options.mailbox === undefined || this.options.presence === undefined
          ? undefined
          : createCommunicationTool({
              mailbox: this.options.mailbox,
              presence: this.options.presence,
              sender: {
                id: context.id,
                name: context.agent,
                chain: context.chain,
                role: "task",
              },
            });
      const extraTools =
        communication === undefined ? actionTools : [...actionTools, communication];
      const agent = createTaskAgent({
        name: context.agent,
        chain: context.chain,
        targets: this.options.task.targets,
        model: context.model ?? this.options.model,
        store,
        composerChain: context.parent.chain,
        ...(context.skill === undefined ? {} : { skill: context.skill }),
        ...(this.options.reports === undefined ? {} : { reports: this.options.reports }),
        ...(communication === undefined ? {} : { mailbox: true }),
        ...(this.options.task.language === undefined
          ? {}
          : { language: this.options.task.language }),
        ...(this.options.toolCatalog === undefined
          ? {}
          : { toolCatalog: this.options.toolCatalog }),
        ...(extraTools.length === 0 ? {} : { extraTools }),
        ...(this.options.mcpTools === undefined ? {} : { mcpTools: this.options.mcpTools }),
        ...(this.options.mcpToolCatalog === undefined
          ? {}
          : { mcpToolCatalog: this.options.mcpToolCatalog }),
      });
      const runner = new SdkAgentRunner(agent, {
        ...(this.options.modelProvider === undefined
          ? {}
          : { modelProvider: this.options.modelProvider }),
      });
      const loop = new SingleAgentLoop({
        runner,
        prompt: context.task,
        projection: () => store.projection(),
        ...(this.options.control === undefined ? {} : { control: this.options.control }),
        ...(this.options.mailbox === undefined
          ? {}
          : {
              inputFilter: createMessageDeliveryFilter({
                mailbox: this.options.mailbox,
                agentId: context.id,
                chain: context.chain,
                store,
              }),
            }),
      });

      const result = await loop.start();
      return {
        status: result.status,
        ...(result.output === undefined ? {} : { output: result.output }),
        ...(result.error === undefined ? {} : { error: result.error.message }),
        ...(result.serializedState === undefined
          ? {}
          : { serializedState: result.serializedState }),
      };
    } finally {
      unregister?.();
    }
  }
}
