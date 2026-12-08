import type { ReportStore } from "@attackgraph/reports";
import { AttackgraphError, type GraphProjection } from "@attackgraph/shared";
import {
  Agent,
  type CallModelInputFilter,
  type FunctionTool,
  type ModelInputData,
  type ModelProvider,
  Runner,
  RunState,
} from "@openai/agents";
import { createGraphContextFilter } from "./checkpoints.js";
import { createGraphTools, type GraphToolStore } from "./graph-tools.js";
import { buildSystemPrompt, type ToolCatalogEntry } from "./prompts.js";
import { createReportTools } from "./report-tools.js";
import type { AgentSkill, SkillSummary } from "./skills.js";

type FilterWithFinalize = CallModelInputFilter & { finalize?: () => Promise<void> };

export type AgentControlState = "running" | "pause_requested" | "cancelled";

/**
 * AGT-5: control plane for one task loop. Pause aborts the in-flight model run
 * so it cannot hang a pause forever; progress stays durable in the event log
 * and a fresh loop resumes from the graph. Cancel is terminal.
 */
export class AgentControl {
  private state: AgentControlState = "running";
  private controller = new AbortController();
  private cancelReason: string | undefined;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get current(): AgentControlState {
    return this.state;
  }

  get cancelled(): boolean {
    return this.state === "cancelled";
  }

  get pauseRequested(): boolean {
    return this.state === "pause_requested";
  }

  get reason(): string | undefined {
    return this.cancelReason;
  }

  requestPause(): boolean {
    if (this.state !== "running") return false;
    this.state = "pause_requested";
    // Model/tool calls can block indefinitely; abort them instead of waiting
    // for a checkpoint that may never arrive.
    this.controller.abort("pause");
    return true;
  }

  requestCancel(reason?: string): boolean {
    if (this.state === "cancelled") return false;
    this.state = "cancelled";
    this.cancelReason = reason ?? "user";
    this.controller.abort(this.cancelReason);
    return true;
  }

  /** Clear a pending pause before resuming; cancellation is irreversible. */
  clearPause(): void {
    if (this.state !== "pause_requested") return;
    this.state = "running";
    // The pause aborted the previous run; resumed work needs a fresh signal.
    this.controller = new AbortController();
  }

  checkpoint(): "continue" | "pause" | "cancel" {
    if (this.state === "cancelled") return "cancel";
    if (this.state === "pause_requested") return "pause";
    return "continue";
  }
}

export const PAUSE_INSTRUCTION = `## 暂停请求（必须执行）
用户已请求暂停任务。请立即停止调用任何工具：
1. 不要再开始新的侦察/利用动作；
2. 用 2–5 句话说明已经完成了什么、当前卡在哪里、下一步是什么；
3. 结束本轮输出。尚未收尾的 running 节点先用 graph_update 标记为 running 状态不变即可，不要虚构结果。
暂停不会丢失已记录的事件；恢复后会从图上下文继续。`;

/**
 * Wrap the existing model-input filter so a pending pause request is appended
 * to the instructions at the next model call (a checkpoint, not a hard kill).
 */
export function createPauseAwareFilter(
  control: AgentControl,
  base?: CallModelInputFilter,
): FilterWithFinalize {
  const filter = (async (args) => {
    const modelData = base === undefined ? args.modelData : await base(args);
    if (!control.pauseRequested) return modelData;
    const instructions = `${modelData.instructions ?? ""}\n\n${PAUSE_INSTRUCTION}`.trimStart();
    return { ...modelData, instructions };
  }) as FilterWithFinalize;
  filter.preserveInputIdentity = base?.preserveInputIdentity ?? false;
  const baseFinalize = (base as FilterWithFinalize | undefined)?.finalize;
  if (baseFinalize !== undefined) filter.finalize = baseFinalize;
  return filter;
}

/** Everything the loop needs from the SDK; kept narrow for fake-model tests. */
export interface AgentRunRequest {
  prompt: string;
  /** Serialized `RunState` from a paused run, if one is available. */
  serializedState: string | undefined;
  inputFilter: CallModelInputFilter;
  signal: AbortSignal;
  maxTurns: number;
  control: AgentControl;
}

export interface AgentRunOutcome {
  output?: string;
  serializedState?: string;
}

export interface AgentRunPort {
  run(request: AgentRunRequest): Promise<AgentRunOutcome>;
}

export type LoopStatus = "idle" | "running" | "paused" | "completed" | "cancelled" | "error";

export type TerminalStatus = Exclude<LoopStatus, "idle" | "running">;

export interface AgentLoopError {
  code: string;
  message: string;
}

export interface AgentLoopSnapshot {
  status: LoopStatus;
  statePresent: boolean;
  output?: string;
  error?: AgentLoopError;
}

/** The SDK runner still requires a turn count; there is no task-level ceiling. */
export const UNLIMITED_TURNS = Number.MAX_SAFE_INTEGER;

export interface AgentLoopResult extends AgentLoopSnapshot {
  status: TerminalStatus;
  serializedState?: string;
}

export const DEFAULT_RESUME_PROMPT =
  "继续执行任务。先调用 graph_status 读取当前图上下文，从未完成的节点继续；不要重复已记录的步骤。";

/**
 * Run-end oracle injected by the runtime. Returns a prompt when the operator
 * asked something this run did not answer in the chat; the loop then retries
 * once so a graph-only turn gains a visible reply.
 */
export type ReplyGuard = () => Promise<string | undefined>;

/** The run completed but the operator was answered only on the graph. */
export interface AgentReplyMissing {
  code: "REPLY_MISSING";
  message: string;
}

export interface SingleAgentLoopOptions {
  runner: AgentRunPort;
  /** Initial task prompt for a fresh run. */
  prompt: string;
  control?: AgentControl;
  /** Live projection used to inject graph context before every model call. */
  projection?: () => GraphProjection;
  /** Extra model-input filter (composed with the graph context filter). */
  inputFilter?: CallModelInputFilter;
  resumePrompt?: string;
  /** Retried at most once when it reports a missing operator reply. */
  replyGuard?: ReplyGuard;
  onSnapshot?: (snapshot: AgentLoopSnapshot) => void;
}

/**
 * AGT-5: single-agent task loop. The loop owns status transitions and
 * pause/resume/cancel checkpoints; the run port owns the SDK.
 */
export class SingleAgentLoop {
  readonly control: AgentControl;

  private readonly runner: AgentRunPort;
  private readonly prompt: string;
  private readonly resumePrompt: string;
  private readonly baseFilter: CallModelInputFilter;
  private readonly replyGuard: ReplyGuard | undefined;
  private readonly onSnapshot: ((snapshot: AgentLoopSnapshot) => void) | undefined;

  private status: LoopStatus = "idle";
  private serializedState: string | undefined;
  private output: string | undefined;
  private error: AgentLoopError | undefined;

  constructor(options: SingleAgentLoopOptions) {
    this.runner = options.runner;
    this.prompt = options.prompt;
    this.control = options.control ?? new AgentControl();
    this.resumePrompt = options.resumePrompt ?? DEFAULT_RESUME_PROMPT;
    this.replyGuard = options.replyGuard;
    this.onSnapshot = options.onSnapshot;

    const graphFilter =
      options.projection === undefined ? undefined : createGraphContextFilter(options.projection);
    const extra = options.inputFilter;
    this.baseFilter =
      graphFilter !== undefined && extra !== undefined
        ? composeFilters(graphFilter, extra)
        : (graphFilter ?? extra ?? identityFilter);
  }

  snapshot(): AgentLoopSnapshot {
    return {
      status: this.status,
      statePresent: this.serializedState !== undefined,
      ...(this.output === undefined ? {} : { output: this.output }),
      ...(this.error === undefined ? {} : { error: this.error }),
    };
  }

  requestPause(): boolean {
    const changed = this.control.requestPause();
    if (changed && this.status === "idle") {
      this.status = "paused";
      this.emit();
    }
    return changed;
  }

  requestCancel(reason?: string): boolean {
    const changed = this.control.requestCancel(reason);
    if (changed) {
      if (this.status !== "cancelled") {
        this.status = "cancelled";
        this.emit();
      }
    }
    return changed;
  }

  /** Run the task once. Used both for the first run and after a resume. */
  async start(): Promise<AgentLoopResult> {
    if (this.status === "running") {
      throw new AttackgraphError("AGENT_ERROR", "任务循环已在运行中");
    }
    if (this.status === "completed" || this.status === "error") {
      throw new AttackgraphError("AGENT_ERROR", "任务循环已结束，不能重复启动", {
        status: this.status,
      });
    }
    if (this.status === "cancelled" || this.control.cancelled) {
      return this.finish("cancelled");
    }
    if (this.control.pauseRequested) return this.finish("paused");
    return this.execute(this.prompt);
  }

  /** Resume a paused loop from its saved state (or from the graph context). */
  async resume(): Promise<AgentLoopResult> {
    if (this.status !== "paused") {
      throw new AttackgraphError("AGENT_ERROR", "只有 paused 状态的任务可以恢复", {
        status: this.status,
      });
    }
    if (this.control.cancelled) return this.finish("cancelled");
    this.control.clearPause();
    return this.execute(this.resumePrompt);
  }

  private async execute(prompt: string): Promise<AgentLoopResult> {
    this.status = "running";
    this.error = undefined;
    this.emit();

    const inputFilter = createPauseAwareFilter(this.control, this.baseFilter);
    const runOnce = (input: string): Promise<AgentRunOutcome> =>
      this.runner.run({
        prompt: input,
        serializedState: this.serializedState,
        inputFilter,
        signal: this.control.signal,
        maxTurns: UNLIMITED_TURNS,
        control: this.control,
      });

    try {
      let outcome = await runOnce(prompt);
      // At most one retry: a graph-only turn is corrected once with a nudge, then
      // reported rather than looped (the operator already has a fallback reply).
      if (this.canRetryReply(outcome)) {
        const nudge = await this.replyGuard?.();
        if (nudge !== undefined) outcome = await runOnce(nudge);
      }

      if (outcome.serializedState !== undefined) this.serializedState = outcome.serializedState;
      if (outcome.output !== undefined) this.output = outcome.output;

      // A run that performed no model turn (aborted / ignored) never answered.
      const answered = outcome.output !== undefined && outcome.output.length > 0;
      if (this.control.cancelled) return this.finish("cancelled");
      if (this.control.pauseRequested) return this.finish("paused");
      if (!answered) return this.finish("completed");
      if (await this.replyMissing()) {
        return this.finish("completed", {
          code: "REPLY_MISSING",
          message: "本轮只更新了攻击图，未在对话区给出答复",
        });
      }
      return this.finish("completed");
    } catch (error) {
      if (this.control.cancelled) return this.finish("cancelled");
      // Pause aborts the run, so any error raised while pausing is expected.
      if (this.control.pauseRequested) return this.finish("paused");
      if (isAbortError(error)) return this.finish("cancelled");
      return this.finish("error", describeRunError(error));
    } finally {
      const finalize = inputFilter.finalize;
      if (finalize !== undefined) {
        try {
          await finalize();
        } catch {
          // Best effort: focus cleanup must not mask the run outcome.
        }
      }
    }
  }

  private canRetryReply(outcome: AgentRunOutcome): boolean {
    return (
      this.replyGuard !== undefined &&
      !this.control.cancelled &&
      !this.control.pauseRequested &&
      outcome.output !== undefined
    );
  }

  /** Non-throwing guard check; only an explicit "answered only the graph" counts. */
  private async replyMissing(): Promise<boolean> {
    if (this.replyGuard === undefined) return false;
    try {
      return (await this.replyGuard()) !== undefined;
    } catch {
      return false;
    }
  }

  private finish(status: TerminalStatus, error?: AgentLoopError): AgentLoopResult {
    this.status = status;
    this.error = error;
    this.emit();
    return {
      ...this.snapshot(),
      status,
      ...(this.serializedState === undefined ? {} : { serializedState: this.serializedState }),
    };
  }

  private emit(): void {
    this.onSnapshot?.(this.snapshot());
  }
}

function identityFilter(filterArgs: { modelData: ModelInputData }): ModelInputData {
  return filterArgs.modelData;
}

function composeFilters(
  first: CallModelInputFilter,
  second: CallModelInputFilter,
): FilterWithFinalize {
  const filter = (async (args) =>
    second({ ...args, modelData: await first(args) })) as FilterWithFinalize;
  filter.preserveInputIdentity =
    first.preserveInputIdentity === true && second.preserveInputIdentity === true;
  const finalizers = [first, second]
    .map((entry) => (entry as FilterWithFinalize).finalize)
    .filter((entry): entry is () => Promise<void> => entry !== undefined);
  if (finalizers.length > 0) {
    filter.finalize = async () => {
      for (const finalize of finalizers) await finalize();
    };
  }
  return filter;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" && error !== null && "name" in error && error.name === "AbortError")
  );
}

function describeRunError(error: unknown): AgentLoopError {
  if (error instanceof AttackgraphError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    if (error.name === "MaxTurnsExceededError") {
      return { code: "MAX_TURNS", message: "任务已达到最大轮次预算" };
    }
    return { code: "AGENT_ERROR", message: error.message };
  }
  return { code: "AGENT_ERROR", message: String(error) };
}

/** Narrow runner surface used by the SDK adapter; injectable in tests. */
export interface RunnerLike {
  run: (
    agent: Agent,
    input: string | RunState<unknown, Agent>,
    options: {
      maxTurns: number;
      signal: AbortSignal;
      callModelInputFilter: CallModelInputFilter;
    },
  ) => Promise<unknown>;
}

export interface SdkAgentRunnerOptions {
  modelProvider?: ModelProvider;
  runner?: RunnerLike;
  tracingDisabled?: boolean;
}

/**
 * AGT-5: default run port over `@openai/agents`. Paused runs are restored from
 * their serialized state, with the resume prompt staged as pending input.
 */
export class SdkAgentRunner implements AgentRunPort {
  private readonly runner: RunnerLike;
  /** Latest raw model turn; used by the reply guard to tell graph-only turns apart. */
  private lastTurn: string | undefined;

  constructor(
    private readonly agent: Agent,
    options: SdkAgentRunnerOptions = {},
  ) {
    this.runner =
      options.runner ??
      (new Runner({
        tracingDisabled: options.tracingDisabled ?? true,
        ...(options.modelProvider === undefined ? {} : { modelProvider: options.modelProvider }),
      }) as unknown as RunnerLike);
  }

  /** JSON of the newest turn's items, or `undefined` when there is none. */
  finalTurnText(): string | undefined {
    return this.lastTurn;
  }

  async run(request: AgentRunRequest): Promise<AgentRunOutcome> {
    let input: string | RunState<unknown, Agent> = request.prompt;
    if (request.serializedState !== undefined) {
      const state = await RunState.fromString(this.agent, request.serializedState);
      state.addInput(request.prompt);
      input = state as RunState<unknown, Agent>;
    }

    const result = (await this.runner.run(this.agent, input, {
      maxTurns: request.maxTurns,
      signal: request.signal,
      callModelInputFilter: request.inputFilter,
    })) as {
      finalOutput: unknown;
      state: { toString: () => string };
      lastResponseId?: string | null;
      history?: unknown[];
      newItems?: unknown[];
    };

    this.lastTurn = serializeLastTurn(result);
    // 模型输出不在这里流式外发：整段回复由 `communicate` 落到 mailbox，
    // 对话区收到完整消息后再在本地做打字机式呈现。
    return {
      output: normalizeOutput(result.finalOutput),
      serializedState: result.state.toString(),
    };
  }
}

/**
 * Items after the last user message of the run; `undefined` when the result
 * carries no history. The reply guard parses this to see the final answer.
 */
function serializeLastTurn(result: {
  lastResponseId?: string | null;
  history?: unknown[];
  newItems?: unknown[];
}): string | undefined {
  const items = result.newItems ?? result.history;
  if (!Array.isArray(items) || items.length === 0) return undefined;
  let start = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index] as { type?: unknown; role?: unknown } | null;
    if (
      item !== null &&
      typeof item === "object" &&
      item.type === "message" &&
      item.role === "user"
    ) {
      start = index + 1;
      break;
    }
  }
  try {
    return JSON.stringify(items.slice(start));
  } catch {
    return undefined;
  }
}

function normalizeOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export interface CreateTaskAgentOptions {
  name: string;
  chain: string;
  targets: readonly string[];
  /** Model name passed to the run port's provider. */
  model: string;
  store: GraphToolStore;
  /** Parent chain for taskAgents; distinguishes composer vs task agent prompt. */
  composerChain?: string;
  /** Composer-only skill catalog rendered into the system prompt. */
  skillCatalog?: readonly SkillSummary[];
  /** Task agent skill body injected verbatim into the system prompt. */
  skill?: AgentSkill;
  /** When set, the agent can archive, list, and read vulnerability reports. */
  reports?: ReportStore;
  /** A mailbox is attached (communicate tool present); drives prompt tool list. */
  mailbox?: boolean;
  language?: string;
  /** Extra action tools (shell) attached by the runtime. */
  extraTools?: readonly FunctionTool[];
  /** MCP tools resolved for this run; they share the prompt, not the graph. */
  mcpTools?: readonly FunctionTool[];
  /** Display-only CLI catalog declared by the sandbox image. */
  toolCatalog?: readonly ToolCatalogEntry[];
  /** Display-only MCP tool names/descriptions shown in the system prompt. */
  mcpToolCatalog?: readonly ToolCatalogEntry[];
}

/** AGT-5: assemble the single agent with graph tools and the shared prompt. */
export function createTaskAgent(options: CreateTaskAgentOptions): Agent {
  const instructions = buildSystemPrompt({
    taskName: options.name,
    targets: options.targets,
    chain: options.chain,
    ...(options.composerChain === undefined ? {} : { composerChain: options.composerChain }),
    ...(options.skillCatalog === undefined ? {} : { skillCatalog: options.skillCatalog }),
    ...(options.skill === undefined ? {} : { skill: options.skill }),
    ...(options.language === undefined ? {} : { language: options.language }),
    ...(options.toolCatalog === undefined ? {} : { toolCatalog: options.toolCatalog }),
    ...(options.mcpToolCatalog === undefined || options.mcpToolCatalog.length === 0
      ? {}
      : { mcpTools: options.mcpToolCatalog }),
    mailbox: options.mailbox === true,
  });
  return new Agent({
    name: options.name,
    instructions,
    model: options.model,
    tools: [
      ...createGraphTools(options.store),
      ...(options.reports === undefined ? [] : createReportTools(options.reports)),
      ...(options.extraTools ?? []),
      ...(options.mcpTools ?? []),
    ],
  });
}
