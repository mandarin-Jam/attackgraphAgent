import type { ReportStore } from "@attackgraph/reports";
import type { FunctionTool, ModelProvider } from "@openai/agents";
import {
  type AgentControl,
  type AgentLoopResult,
  createTaskAgent,
  SdkAgentRunner,
  SingleAgentLoop,
} from "./agent-loop.js";
import {
  type AgentMessageBus,
  type AgentPresence,
  createCommunicationTool,
  createMessageDeliveryFilter,
} from "./communication.js";
import { GraphToolService, type GraphToolStore } from "./graph-tools.js";
import type { SubAgentExecutionContext, SubAgentExecutor, SubAgentOutcome } from "./multi-agent.js";
import type { ToolCatalogEntry } from "./prompts.js";

export interface SubAgentTaskConfig {
  targets: readonly string[];
  language?: string;
}

export interface LoopSubAgentExecutorOptions {
  task: SubAgentTaskConfig;
  model: string;
  /** Each subagent gets its own store bound to its chain and agent name. */
  storeFor: (context: SubAgentExecutionContext) => GraphToolStore;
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

function receiptStatus(status: string): "success" | "partial" | "fail" | "abandoned" {
  switch (status) {
    case "completed":
      return "success";
    case "paused":
      return "partial";
    case "cancelled":
      return "abandoned";
    default:
      return "fail";
  }
}

function clip(value: string, max = 1900): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * The prompt asks subagents to write a receipt, but a model can forget. Add a
 * deterministic fallback so every subagent chain remains navigable from its
 * parent chain.
 */
async function ensureParentReceipt(
  store: GraphToolStore,
  context: SubAgentExecutionContext,
  result: AgentLoopResult,
): Promise<void> {
  const parent = context.parent.chain;
  const existing = store
    .projection()
    .nodes.some((node) => node.type === "communication" && node.refs.includes(parent));
  if (existing) return;

  await new GraphToolService(store).link({
    title: `回执：${parent}（${result.status}）`,
    lines: [
      `任务：${clip(context.task)}`,
      `结果：${clip(result.output ?? result.error?.message ?? result.status)}`,
      `来源 chain：${context.chain}`,
    ],
    status: receiptStatus(result.status),
    refs: [parent],
    client_event_id: `receipt:${context.id}:${parent}`,
  });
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
      await ensureParentReceipt(store, context, result).catch(() => undefined);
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
