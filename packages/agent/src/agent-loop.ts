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
import { createGraphContextFilter, type GraphContextFilter } from "./checkpoints.js";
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

/** Live run feedback; the UI uses it to show progress while the agent works. */
export type AgentActivity =
  | { kind: "tool_start"; tool: string }
  | { kind: "tool_end"; tool: string }
  | { kind: "text_delta"; text: string };

export type AgentActivitySink = (activity: AgentActivity) => void;

/** Everything the loop needs from the SDK; kept narrow for fake-model tests. */
export interface AgentRunRequest {
  prompt: string;
  /** Serialized `RunState` from a paused run, if one is available. */
  serializedState: string | undefined;
  inputFilter: CallModelInputFilter;
  signal: AbortSignal;
  /**
   * Per-model-call budget. A call that burns through it is retried with a
   * "answer now" instruction instead of running tools forever.
   */
  maxTurns: number;
  control: AgentControl;
  /** Optional live feedback; ports that cannot stream simply ignore it. */
  onActivity?: AgentActivitySink;
}

export interface AgentRunOutcome {
  output?: string;
  serializedState?: string;
  /** The call hit its tool budget before producing a final answer. */
  budgetExhausted?: boolean;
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

/**
 * Per-model-call ceiling. One call may chain many tool rounds; past this the
 * loop forces a reply so the operator is never left waiting indefinitely.
 */
export const DEFAULT_CALL_TURNS = 40;

/** Kept for callers that genuinely want no ceiling (tests, replay). */
export const UNLIMITED_TURNS = Number.MAX_SAFE_INTEGER;

/**
 * Injected when a call exhausts its tool budget. The next call must answer; the
 * operator has been waiting and has no visibility into the tool chain.
 */
export const BUDGET_REPLY_INSTRUCTION =
  "本轮工具调用已达到预算上限。现在不要再调用任何工具（包括图工具）：用 3–6 句话直接回答操作者——已完成什么、发现了什么、当前卡点、下一步；如果操作者在等你回话，必须先在对话区给出可见答复。";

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
  /** Live tool/text activity for the chat panel. */
  onActivity?: AgentActivitySink;
  /** Tool rounds allowed per model call before a forced reply. */
  maxTurnsPerCall?: number;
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
  private readonly onActivity: AgentActivitySink | undefined;
  private readonly maxTurnsPerCall: number;
  private readonly graphFilter: GraphContextFilter | undefined;
  /** Reminder queued by the graph filter for the next model call. */
  private pendingGraphReminder: string | undefined;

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
    this.onActivity = options.onActivity;
    this.maxTurnsPerCall = options.maxTurnsPerCall ?? DEFAULT_CALL_TURNS;

    const graphFilter =
      options.projection === undefined ? undefined : createGraphContextFilter(options.projection);
    this.graphFilter = graphFilter;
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

    const inputFilter = createPauseAwareFilter(
      this.control,
      this.withGraphReminder(this.baseFilter),
    );
    const runOnce = (input: string): Promise<AgentRunOutcome> =>
      this.runner.run({
        prompt: input,
        serializedState: this.serializedState,
        inputFilter,
        signal: this.control.signal,
        maxTurns: this.maxTurnsPerCall,
        control: this.control,
        ...(this.onActivity === undefined ? {} : { onActivity: this.observeActivity() }),
      });

    try {
      let outcome = await runOnce(prompt);
      if (outcome.budgetExhausted === true) {
        // The call burned its tool rounds without answering; ask it to answer.
        if (this.control.cancelled || this.control.pauseRequested) {
          return this.finish(this.control.cancelled ? "cancelled" : "paused");
        }
        outcome = await runOnce(BUDGET_REPLY_INSTRUCTION);
      }
      // At most one retry: a graph-only turn is corrected once with a nudge, then
      // reported rather than looped (the operator already has a fallback reply).
      if (this.canRetryReply(outcome)) {
        const nudge = await this.replyGuard?.();
        if (nudge !== undefined) outcome = await runOnce(nudge);
      }

      if (outcome.serializedState !== undefined) this.serializedState = outcome.serializedState;
      if (outcome.output !== undefined) this.output = outcome.output;

      // A turn that only ran tools leaves `output` as `""`; that is not an
      // answer, so it must go through the reply guard like a missing output.
      const answered = outcome.output !== undefined && outcome.output.trim().length > 0;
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

  /**
   * Observe tool activity: forward it to the UI and, when the agent has run
   * several tools without touching the graph, queue one recording reminder.
   */
  private observeActivity(): AgentActivitySink {
    const sink = this.onActivity;
    return (activity) => {
      sink?.(activity);
      if (activity.kind !== "tool_end") return;
      const reminder = this.graphFilter?.afterTool(activity.tool);
      if (reminder !== undefined) this.pendingGraphReminder = reminder;
    };
  }

  /** Append the queued graph reminder once, to the next model call. */
  private withGraphReminder(base: CallModelInputFilter): CallModelInputFilter {
    const filter = (async (args) => {
      const modelData = await base(args);
      const reminder = this.pendingGraphReminder;
      if (reminder === undefined) return modelData;
      this.pendingGraphReminder = undefined;
      const instructions = `${modelData.instructions ?? ""}\n\n${reminder}`.trimStart();
      return { ...modelData, instructions };
    }) as CallModelInputFilter & { finalize?: () => Promise<void> };
    filter.preserveInputIdentity = base.preserveInputIdentity ?? false;
    const finalize = (base as { finalize?: () => Promise<void> }).finalize;
    if (finalize !== undefined) filter.finalize = finalize;
    return filter;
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
  // The SDK reports a malformed stream as a bare `null` error.
  if (error === null || error === undefined) {
    return { code: "AGENT_ERROR", message: "模型流式响应异常（未返回错误详情）" };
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
      /** The runner always streams internally; `stream` keeps the type explicit. */
      stream?: boolean;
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

    // A resumed `RunState` carries the previous call's turn counter; reset it so
    // every model call gets the full tool budget instead of failing at once.
    // A call whose budget ran out also carries the *previous* `_maxTurns`, and
    // the SDK only re-applies it when one is passed, so pin it to this request.
    if (typeof input === "object") {
      const state = input as RunState<unknown, Agent> & { _maxTurns?: number | null };
      state._currentTurn = 0;
      state._maxTurns = request.maxTurns;
    }
    const result = (await this.runner.run(this.agent, input, {
      maxTurns: request.maxTurns,
      signal: request.signal,
      callModelInputFilter: request.inputFilter,
      stream: true,
    })) as StreamedResultShape;

    const streamed = await publishStream(result, request.onActivity);
    // While streaming the run is still in flight: finalOutput/state are only
    // valid after `completed` resolves. A model/provider that cannot stream
    // rejects here; rerun without streaming so the task is not lost.
    try {
      await settleStream(result);
    } catch (error) {
      if (isAbortError(error)) throw error;
      return this.runUnstreamed(input, request, streamed.toolCalls);
    }
    this.lastTurn = serializeLastTurn(result);
    const failed = result.error;
    const answered =
      result.state._currentStep?.type === "next_step_final_output" ||
      result.finalOutput !== undefined;
    // A run that answered carries a trailing error from the stream teardown;
    // only an unanswered failure needs recovery.
    if (failed !== undefined && !isMaxTurnsError(failed) && !answered) {
      if (isAbortError(failed)) throw failed;
      // Retrying after the agent already ran tools would replay every side
      // effect; report the run instead of duplicating work.
      if (streamed.toolCalls === 0) return this.runUnstreamed(input, request, 0);
      throw unstreamFailure(failed, streamed.toolCalls);
    }
    this.lastTurn = serializeLastTurn(result);
    // 对话正文仍以 `communicate` 写入 mailbox 为准；流式只用于工具活动与
    // 尚未提交的草稿文本，避免同一条回复出现两次。
    return {
      output: normalizeOutput(result.finalOutput),
      serializedState: result.state.toString(),
      ...(isMaxTurnsError(failed) ? { budgetExhausted: true } : {}),
    };
  }

  /**
   * Compatibility path for models that cannot produce a streamed response.
   * Only safe before the agent ran any tool, otherwise it would repeat them.
   */
  private async runUnstreamed(
    input: string | RunState<unknown, Agent>,
    request: AgentRunRequest,
    toolCalls: number,
  ): Promise<AgentRunOutcome> {
    if (toolCalls > 0) {
      throw new AttackgraphError(
        "AGENT_ERROR",
        "流式运行中断，且已执行工具，不再重放以避免重复副作用",
      );
    }
    const result = (await this.runner.run(this.agent, input, {
      maxTurns: request.maxTurns,
      signal: request.signal,
      callModelInputFilter: request.inputFilter,
    })) as Pick<StreamedResultShape, "finalOutput" | "state" | "history" | "newItems"> & {
      error?: unknown;
    };
    this.lastTurn = serializeLastTurn(result);
    return {
      output: normalizeOutput(result.finalOutput),
      serializedState: result.state.toString(),
      ...(isMaxTurnsError(result.error) ? { budgetExhausted: true } : {}),
    };
  }
}

/** A stream that broke after tool calls cannot be retried without replaying them. */
function unstreamFailure(cause: unknown, toolCalls: number): AttackgraphError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new AttackgraphError(
    "AGENT_ERROR",
    `模型流式响应中断（已执行 ${toolCalls} 个工具，未重放以避免重复副作用）：${detail}`,
  );
}

function isMaxTurnsError(error: unknown): boolean {
  const name = (error as { name?: unknown } | undefined)?.name;
  return name === "MaxTurnsExceededError";
}

/** The subset of `StreamedRunResult` the runner consumes. */
interface StreamedResultShape {
  finalOutput: unknown;
  state: { toString: () => string; _currentStep?: { type?: string } };
  lastResponseId?: string | null;
  history?: unknown[];
  newItems?: unknown[];
  completed?: Promise<void>;
  /** Set when the run loop rejected; `completed` rejects instead of resolving. */
  error?: unknown;
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
}

/**
 * Forward tool start/end and text deltas while the run is still in flight, so
 * the operator sees "正在做什么" instead of a frozen panel.
 */
async function publishStream(
  result: StreamedResultShape,
  onActivity: AgentActivitySink | undefined,
): Promise<{ toolCalls: number }> {
  let toolCalls = 0;
  // Drain even without a sink: a stream nobody reads never starts, and its
  // completion promise would hang forever. Never break out early — an early
  // exit cancels the run and discards its state.
  if (typeof result[Symbol.asyncIterator] !== "function") {
    return { toolCalls };
  }
  try {
    for await (const event of result as AsyncIterable<unknown>) {
      const activity = toActivity(event);
      if (activity === undefined) continue;
      if (activity.kind === "tool_start") toolCalls += 1;
      onActivity?.(activity);
    }
  } catch {
    // Streaming is best-effort telemetry: the run outcome must not depend on it.
  }
  return { toolCalls };
}

/**
 * Wait for the run to settle. `completed` rejects on any stream error while
 * `error` also carries max-turn exhaustion, so success is decided by `error`.
 */
async function settleStream(result: StreamedResultShape): Promise<void> {
  if (result.completed === undefined) return;
  let resolved = false;
  await result.completed.then(
    () => {
      resolved = true;
    },
    () => undefined,
  );
  // `completed` resolving means a final response was produced, even when the
  // stream loop recorded a (recoverable) error alongside it.
  if (resolved) return;
  if (result.error !== undefined && !isMaxTurnsError(result.error)) {
    throw isAbortError(result.error) ? result.error : unstreamFailure(result.error, 0);
  }
}

function toActivity(event: unknown): AgentActivity | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const typed = event as { type?: unknown; name?: unknown; item?: unknown; data?: unknown };
  if (typed.type === "run_item_stream_event" && typed.name === "tool_called") {
    const tool = toolNameOf(typed.item);
    return tool === undefined ? undefined : { kind: "tool_start", tool };
  }
  if (typed.type === "run_item_stream_event" && typed.name === "tool_output") {
    const tool = toolNameOf(typed.item);
    return tool === undefined ? undefined : { kind: "tool_end", tool };
  }
  if (typed.type === "raw_model_stream_event") {
    const text = textDeltaOf(typed.data);
    return text === undefined ? undefined : { kind: "text_delta", text };
  }
  return undefined;
}

/** Tool name: `RunToolCallItem` keeps it under `rawItem`, wrapped items directly. */
function toolNameOf(item: unknown): string | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const candidates: unknown[] = [
    (item as { rawItem?: unknown }).rawItem,
    (item as { tool?: unknown }).tool,
    item,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const name = (candidate as { name?: unknown }).name;
    if (typeof name === "string" && name.length > 0) return name;
  }
  return undefined;
}

function textDeltaOf(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const typed = data as { type?: unknown; delta?: unknown };
  // Raw Responses events and SDK `StreamEvent`s use different type names.
  if (typed.type !== "response.output_text.delta" && typed.type !== "output_text_delta") {
    return undefined;
  }
  return typeof typed.delta === "string" && typed.delta.length > 0 ? typed.delta : undefined;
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
