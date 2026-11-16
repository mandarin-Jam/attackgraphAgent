import type { ReportStore } from "@attackgraph/reports";
import type { TaskMode } from "@attackgraph/shared";
import type { FunctionTool, ModelProvider } from "@openai/agents";
import {
  type AgentControl,
  createTaskAgent,
  SdkAgentRunner,
  SingleAgentLoop,
} from "./agent-loop.js";
import type { BudgetTracker } from "./budget.js";
import {
  type AgentMessageBus,
  type AgentPresence,
  createCommunicationTool,
  createMessageDeliveryFilter,
} from "./communication.js";
import type { GraphToolStore } from "./graph-tools.js";
import type { SubAgentExecutionContext, SubAgentExecutor, SubAgentOutcome } from "./multi-agent.js";
import type { ToolCatalogEntry } from "./prompts.js";

export interface SubAgentTaskConfig {
  targets: readonly string[];
  mode: TaskMode;
  language?: string;
}

export interface LoopSubAgentExecutorOptions {
  task: SubAgentTaskConfig;
  model: string;
  /** Each subagent gets its own store bound to its chain and agent name. */
  storeFor: (context: SubAgentExecutionContext) => GraphToolStore;
  budgetFor: (context: SubAgentExecutionContext) => BudgetTracker;
  modelProvider?: ModelProvider;
  /** Shared task-level report store; subagents can archive findings into it. */
  reports?: ReportStore;
  /** Optional parent control; cancellation propagates through the signal. */
  control?: AgentControl;
  /** Action tools shared with subagents (shell). */
  extraTools?: readonly FunctionTool[];
  /** CLI catalog shared with subagents; display only. */
  toolCatalog?: readonly ToolCatalogEntry[];
  /** Per-task communication bus; when set, subagents get `communicate`. */
  bus?: AgentMessageBus;
  presence?: AgentPresence;
}

/**
 * AGT-6 adapter: run each subagent through the AGT-5 single-agent loop with a
 * dedicated chain. The SDK runner owns model calls; all state stays in events.
 */
export class LoopSubAgentExecutor implements SubAgentExecutor {
  constructor(private readonly options: LoopSubAgentExecutorOptions) {}

  async run(context: SubAgentExecutionContext): Promise<SubAgentOutcome> {
    const store = this.options.storeFor(context);
    const unregister = this.options.presence?.register({
      id: context.id,
      name: context.agent,
      chain: context.chain,
      role: "subagent",
    });
    try {
      // Skill tool lists are semantic guidance only: sandbox tools are not
      // filtered in code, so a subagent can always use the runtime's full set.
      const actionTools = this.options.extraTools ?? [];
      const communication =
        this.options.bus === undefined || this.options.presence === undefined
          ? undefined
          : createCommunicationTool({
              bus: this.options.bus,
              presence: this.options.presence,
              sender: {
                id: context.id,
                name: context.agent,
                chain: context.chain,
                role: "subagent",
              },
              store,
            });
      const extraTools =
        communication === undefined ? actionTools : [...actionTools, communication];
      const agent = createTaskAgent({
        name: context.agent,
        chain: context.chain,
        targets: this.options.task.targets,
        mode: this.options.task.mode,
        model: context.model ?? this.options.model,
        store,
        parentChain: context.parent.chain,
        ...(context.skill === undefined ? {} : { skill: context.skill }),
        ...(this.options.reports === undefined ? {} : { reports: this.options.reports }),
        ...(this.options.task.language === undefined
          ? {}
          : { language: this.options.task.language }),
        ...(this.options.toolCatalog === undefined
          ? {}
          : { toolCatalog: this.options.toolCatalog }),
        ...(extraTools.length === 0 ? {} : { extraTools }),
      });
      const runner = new SdkAgentRunner(agent, {
        ...(this.options.modelProvider === undefined
          ? {}
          : { modelProvider: this.options.modelProvider }),
      });
      const loop = new SingleAgentLoop({
        runner,
        budget: this.options.budgetFor(context),
        prompt: context.task,
        projection: () => store.projection(),
        ...(this.options.control === undefined ? {} : { control: this.options.control }),
        ...(this.options.bus === undefined
          ? {}
          : {
              inputFilter: createMessageDeliveryFilter({
                bus: this.options.bus,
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
