import { randomUUID } from "node:crypto";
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
3. 结束本轮输出。尚未收尾的 running 节点保留 running；如需挂起用 graph_update 只改 status，不要修改标题或内容，也不要虚构结果。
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
  | { kind: "tool_start"; tool: string; inputSummary?: string }
  | { kind: "tool_end"; tool: string; outputSummary?: string }
  | { kind: "thought_delta"; text: string }
  | { kind: "text_delta"; text: string };

export type AgentActivitySink = (activity: AgentActivity) => void;

/** One tool call of a turn, summarized for the chat panel. */
export interface AgentToolCall {
  name: string;
  inputSummary: string;
  outputSummary: string;
}

/**
 * Structured output of one model call, split into the three things the model
 * actually produced: private reasoning, tool calls, and the visible reply.
 * The runtime turns these into `thought` / `tool` / `reply` mailbox records.
 */
export interface AgentTurn {
  /** Reasoning text (SDK `reasoning` items) or the plan a tool-only turn implied. */
  thoughts: string[];
  toolCalls: AgentToolCall[];
  reply: string;
  /**
   * Set when the turn closes earlier turns of the same run: the panel folds it
   * together with those process records under one answer. Absent on a turn that
   * carries its own process, so each step keeps its own bubble.
   */
  turnId?: string;
}

export const EMPTY_AGENT_TURN: AgentTurn = Object.freeze({
  thoughts: [],
  toolCalls: [],
  reply: "",
});

/** Summaries are display text: clip long inputs/outputs instead of dumping them. */
export const MAX_SUMMARY_CHARS = 400;

function clipSummary(value: string, max = MAX_SUMMARY_CHARS): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Compact JSON for a tool input; long payloads are clipped, not dropped. */
export function summarizeValue(value: unknown, max = MAX_SUMMARY_CHARS): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return clipSummary(value, max);
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return clipSummary(text ?? "", max);
}

/** Accumulates a turn's reasoning and tool traffic while the stream runs. */
export class TurnCollector {
  private readonly thoughts: string[] = [];
  private readonly toolCalls: AgentToolCall[] = [];
  /** Open tool calls by name; a `tool_output` closes the oldest one. */
  private readonly open = new Map<string, number[]>();
  private collectingThought = false;

  recordThought(text: string): void {
    const trimmed = text.trim();
    if (trimmed === "") return;
    // A provider that streams reasoning sends one chunk per delta; appending
    // them keeps the paragraph intact instead of leaving a list of fragments.
    // A new reasoning item (`reasoning_item_created`) starts a new entry: the
    // SDK materializes each item at once, so consecutive calls are separate
    // thoughts and must not be glued together.
    const last = this.thoughts.length - 1;
    if (this.collectingThought && last >= 0) {
      this.thoughts[last] = `${this.thoughts[last] ?? ""}${trimmed}`;
      return;
    }
    this.thoughts.push(trimmed);
    this.collectingThought = true;
  }

  /** Close the current reasoning paragraph; the next thought starts a new one. */
  endThought(): void {
    this.collectingThought = false;
  }

  /** True while reasoning is still being appended to the last paragraph. */
  hasOpenThought(): boolean {
    return this.collectingThought;
  }

  recordToolStart(name: string, input: unknown): void {
    // Reasoning that led to a tool call is finished by the time the call is made.
    this.endThought();
    const inputSummary = summarizeValue(input);
    this.toolCalls.push({ name, inputSummary, outputSummary: "" });
    // Queue, not a single index: the same tool is routinely called several times
    // in one run, and each output must close its own call.
    const queue = this.open.get(name);
    if (queue === undefined) this.open.set(name, [this.toolCalls.length - 1]);
    else queue.push(this.toolCalls.length - 1);
  }

  recordToolEnd(name: string, output: unknown): void {
    const queue = this.open.get(name);
    const index = queue?.shift();
    const outputSummary = summarizeValue(output);
    if (queue !== undefined && queue.length === 0) this.open.delete(name);
    if (index === undefined) {
      // Output without a start (resumed state, replayed stream): keep the fact.
      this.toolCalls.push({ name, inputSummary: "", outputSummary });
      return;
    }
    const call = this.toolCalls[index];
    if (call !== undefined) call.outputSummary = outputSummary;
  }

  snapshot(reply: string): AgentTurn {
    return {
      thoughts: [...this.thoughts],
      toolCalls: this.toolCalls.map((call) => ({ ...call })),
      reply: reply.trim(),
    };
  }

  /** How far a caller has consumed this collector; pass back to `drainSince`. */
  get cursor(): { thoughts: number; tools: number } {
    return { thoughts: this.thoughts.length, tools: this.toolCalls.length };
  }

  /**
   * Records added since `from`, so a long run can publish each step as it
   * happens instead of holding everything until the run ends.
   *
   * A reasoning paragraph is only released once it is closed: while the model is
   * still streaming that thought, its text would change under the reader. The
   * accumulated answer text is released the same way, in whole chunks.
   */
  drainSince(from: { thoughts: number; tools: number }, reply = ""): AgentTurn {
    // The trailing thought is still being appended to; hold it back.
    const released = this.collectingThought ? this.thoughts.length - 1 : this.thoughts.length;
    const thoughts = this.thoughts.slice(
      Math.min(from.thoughts, released),
      Math.max(released, from.thoughts),
    );
    const tools = this.toolCalls.slice(from.tools);
    return { thoughts, toolCalls: tools.map((call) => ({ ...call })), reply: reply.trim() };
  }
}

/**
 * Fold several calls of one run into one turn: thoughts concatenate, tool calls
 * stay in order, and the last non-empty reply wins because later calls
 * supersede earlier drafts.
 *
 * Only *adjacent* duplicate thoughts are dropped: a retried call re-emits the
 * same reasoning, but a model legitimately repeats a phrase twice in one run
 * and that must survive — a full-list dedupe silently deletes reasoning.
 */
export function mergeAgentTurns(turns: readonly (AgentTurn | undefined)[]): AgentTurn {
  const thoughts: string[] = [];
  const toolCalls: AgentToolCall[] = [];
  let reply = "";
  for (const turn of turns) {
    if (turn === undefined) continue;
    for (const thought of turn.thoughts) {
      const last = thoughts[thoughts.length - 1];
      if (last === thought) continue;
      thoughts.push(thought);
    }
    toolCalls.push(...turn.toolCalls);
    if (turn.reply !== "") reply = turn.reply;
  }
  return { thoughts, toolCalls, reply };
}

/** Identity of one tool call, for skipping calls that were already published. */
function toolKey(call: AgentToolCall): string {
  return `${call.name}\u0000${call.inputSummary}\u0000${call.outputSummary}`;
}

/**
 * Remove thoughts already sent by streaming.
 *
 * Matching is positional-by-content: each published thought consumes at most one
 * later occurrence, so a model that repeats a phrase twice still shows the
 * second one.
 */
function dropAlreadyPublished(thoughts: readonly string[], published: readonly string[]): string[] {
  if (published.length === 0) return [...thoughts];
  const remaining = new Map<string, number>();
  for (const text of published) {
    remaining.set(text, (remaining.get(text) ?? 0) + 1);
  }
  const kept: string[] = [];
  for (const text of thoughts) {
    const count = remaining.get(text) ?? 0;
    if (count > 0) {
      remaining.set(text, count - 1);
      continue;
    }
    kept.push(text);
  }
  return kept;
}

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
  /**
   * Incremental turn records while the run is still in flight. A single call can
   * chain dozens of tool rounds; without this the conversation stays empty until
   * the whole run ends.
   */
  onStep?: (turn: AgentTurn) => void;
}

export interface AgentRunOutcome {
  output?: string;
  serializedState?: string;
  /** The call hit its tool budget before producing a final answer. */
  budgetExhausted?: boolean;
  /** Reasoning / tool calls / reply split of this call; absent on fake ports. */
  turn?: AgentTurn;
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
  /**
   * One structured turn per model call: reasoning, tool calls, reply. The
   * runtime persists these as `thought` / `tool` / `reply` mailbox records, so
   * the UI never has to parse prose to know what the agent did.
   */
  onTurn?: (turn: AgentTurn) => void;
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
  private readonly onSnapshot: ((snapshot: AgentLoopSnapshot) => void) | undefined;
  private readonly onActivity: AgentActivitySink | undefined;
  private readonly onTurn: ((turn: AgentTurn) => void) | undefined;
  private readonly maxTurnsPerCall: number;
  /** Reasoning already published incrementally, so the closing turn skips it. */
  private readonly publishedThoughts: string[] = [];
  /** Tool calls already published, keyed by name + input. */
  private readonly publishedTools = new Set<string>();
  /** Answer text already published while streaming. */
  private publishedReply = "";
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
    this.onSnapshot = options.onSnapshot;
    this.onActivity = options.onActivity;
    this.onTurn = options.onTurn;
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
      this.withGraphConstraint(this.withGraphReminder(this.baseFilter)),
    );
    // Every call of this execution contributes to one turn record, so the
    // mailbox gets a single coherent thought/tool/reply batch per run.
    const turns: (AgentTurn | undefined)[] = [];
    const runTurnId = randomUUID();
    const runOnce = async (input: string): Promise<AgentRunOutcome> => {
      const outcome = await this.runner.run({
        prompt: input,
        serializedState: this.serializedState,
        inputFilter,
        signal: this.control.signal,
        maxTurns: this.maxTurnsPerCall,
        control: this.control,
        // Each finished tool call and closed reasoning item is published as it
        // happens; the final `publishTurn` below covers only the answer text.
        ...(this.onTurn === undefined ? {} : { onStep: (step) => this.emitStep(step) }),
        ...(this.onActivity === undefined ? {} : { onActivity: this.observeActivity() }),
      });
      turns.push(this.turnOf(outcome));
      return outcome;
    };

    try {
      let outcome = await runOnce(prompt);
      if (outcome.budgetExhausted === true) {
        // The call burned its tool rounds without answering; ask it to answer.
        if (this.control.cancelled || this.control.pauseRequested) {
          return this.finish(this.control.cancelled ? "cancelled" : "paused");
        }
        outcome = await runOnce(BUDGET_REPLY_INSTRUCTION);
      }

      if (outcome.serializedState !== undefined) this.serializedState = outcome.serializedState;
      if (outcome.output !== undefined) this.output = outcome.output;

      // Publish every turn of this execution, whatever it contained. There is no
      // "did the agent answer?" gate any more: reasoning, tool calls and text all
      // belong in the conversation, and a silent turn is a fact worth showing.
      this.publishTurn(turns, runTurnId);
      if (this.control.cancelled) return this.finish("cancelled");
      if (this.control.pauseRequested) return this.finish("paused");
      return this.finish("completed");
    } catch (error) {
      // A failed call still produced reasoning and tool traffic worth showing.
      if (turns.length > 0) this.publishTurn(turns, runTurnId);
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
   * Normalize a port's outcome into a turn. Ports that do not split reasoning
   * (fake models, non-streaming providers) still yield a `reply`, and a
   * tool-only call yields `tool` records with no reply — the UI then shows the
   * process instead of pretending nothing happened.
   */
  private turnOf(outcome: AgentRunOutcome): AgentTurn {
    const reply = outcome.output?.trim() ?? "";
    if (outcome.turn !== undefined) {
      return reply === "" ? outcome.turn : { ...outcome.turn, reply };
    }
    return { thoughts: [], toolCalls: [], reply };
  }

  /**
   * Publish one incremental step while the run is still in flight. The records
   * are already final (a closed thought, a finished tool call), so they can be
   * written to the conversation immediately instead of waiting for the run.
   */
  private emitStep(turn: AgentTurn): void {
    if (this.onTurn === undefined) return;
    if (turn.thoughts.length === 0 && turn.toolCalls.length === 0 && turn.reply === "") return;
    // Remember what went out, so the closing turn does not repeat it.
    this.publishedThoughts.push(...turn.thoughts);
    for (const call of turn.toolCalls) this.publishedTools.add(toolKey(call));
    this.publishedReply += turn.reply;
    try {
      this.onTurn(turn);
    } catch {
      // Narrating the run must never fail the run.
    }
  }

  /**
   * Emit the run's closing turn: only what streaming did not already publish.
   *
   * Streaming covers reasoning and tool calls, so normally just the answer text
   * remains. A port that cannot stream (fake models, non-streaming providers)
   * publishes nothing incrementally and this becomes the whole turn.
   */
  private publishTurn(turns: readonly (AgentTurn | undefined)[], runTurnId: string): void {
    if (this.onTurn === undefined) return;
    const merged = mergeAgentTurns(turns);
    const unseenThoughts = dropAlreadyPublished(merged.thoughts, this.publishedThoughts);
    const unseenTools = merged.toolCalls.filter((call) => !this.publishedTools.has(toolKey(call)));
    // Streaming already released the answer; only send what it did not cover.
    // A port that cannot stream publishes nothing here and sends the whole turn.
    const reply = this.publishedReply !== "" ? "" : merged.reply;
    const turn: AgentTurn = {
      thoughts: unseenThoughts,
      toolCalls: unseenTools,
      reply,
      // An answer-only close belongs to the run's single bubble and pulls in the
      // steps already published; a turn with its own process keeps its own.
      ...(unseenThoughts.length === 0 && unseenTools.length === 0 ? { turnId: runTurnId } : {}),
    };
    if (turn.thoughts.length === 0 && turn.toolCalls.length === 0 && turn.reply === "") return;
    try {
      this.onTurn(turn);
    } catch {
      // Narrating the run must never fail the run.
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

  /** Put the short, state-specific drawing constraint at the end of the input. */
  private withGraphConstraint(base: CallModelInputFilter): CallModelInputFilter {
    const filter = (async (args) => {
      const modelData = await base(args);
      const constraint = this.graphFilter?.constraint() ?? "";
      if (constraint.length === 0) return modelData;
      return {
        ...modelData,
        input: [
          ...modelData.input,
          {
            role: "user",
            content: [{ type: "input_text", text: constraint }],
          },
        ],
      };
    }) as CallModelInputFilter & { finalize?: () => Promise<void> };
    filter.preserveInputIdentity = base.preserveInputIdentity ?? false;
    const finalize = (base as { finalize?: () => Promise<void> }).finalize;
    if (finalize !== undefined) filter.finalize = finalize;
    return filter;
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

    const streamed = await publishStream(result, request.onActivity, request.onStep);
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
    // Prefer `finalOutput`, but fall back to the streamed text: some providers
    // leave `finalOutput` empty and the operator would then see no reply at all.
    const finalText = normalizeOutput(result.finalOutput).trim();
    const output = finalText !== "" ? finalText : streamed.streamedText.trim();
    const turn = mergeStreamAndItems(
      streamed.collector.snapshot(output),
      turnFromItems(result.newItems ?? result.history, output),
    );
    // 会话框要能看到这一轮的全部输出：推理、工具调用、文本。
    return {
      output,
      serializedState: result.state.toString(),
      // 只有推理或工具调用时才附带 turn；纯文本回合的 turn 不含额外信息。
      ...(turn.thoughts.length === 0 && turn.toolCalls.length === 0 ? {} : { turn }),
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
    const output = normalizeOutput(result.finalOutput);
    // The item history is the only record on this path: recover reasoning and
    // tool calls from it so a non-streaming provider still yields a full turn.
    const turn = turnFromItems(result.newItems ?? result.history, output);
    return {
      output,
      serializedState: result.state.toString(),
      ...(turn === undefined ? {} : { turn }),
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
 * Forward tool start/end, reasoning and text deltas while the run is still in
 * flight, so the operator sees "正在做什么" instead of a frozen panel.
 */
async function publishStream(
  result: StreamedResultShape,
  onActivity: AgentActivitySink | undefined,
  onStep?: (turn: AgentTurn) => void,
): Promise<{ toolCalls: number; collector: TurnCollector; streamedText: string }> {
  let toolCalls = 0;
  let streamedText = "";
  const collector = new TurnCollector();
  // Records already handed to `onStep`, so each one is published exactly once.
  let published = collector.cursor;
  /** Characters of `streamedText` already sent to the conversation. */
  let publishedText = 0;
  const flush = (): void => {
    if (onStep === undefined) return;
    // Answer text is released together with the step, never duplicated: the
    // slice below is exactly what the reader has not seen yet.
    const pending = streamedText.slice(publishedText);
    const turn = collector.drainSince(published, pending);
    published = collector.cursor;
    if (pending !== "") publishedText = streamedText.length;
    if (turn.thoughts.length === 0 && turn.toolCalls.length === 0 && turn.reply === "") return;
    try {
      onStep(turn);
    } catch {
      // Narrating the run must never fail the run.
    }
  };
  // Drain even without a sink: a stream nobody reads never starts, and its
  // completion promise would hang forever. Never break out early — an early
  // exit cancels the run and discards its state.
  if (typeof result[Symbol.asyncIterator] !== "function") {
    return { toolCalls, collector, streamedText };
  }
  try {
    for await (const event of result as AsyncIterable<unknown>) {
      const activity = toActivity(event);
      if (activity === undefined) continue;
      if (activity.kind === "tool_start") {
        toolCalls += 1;
        // `recordToolStart` closes the open reasoning paragraph, so the thought
        // that led to this call is complete — publish it together with the call.
        collector.recordToolStart(activity.tool, activity.inputSummary);
        flush();
      } else if (activity.kind === "tool_end") {
        collector.recordToolEnd(activity.tool, activity.outputSummary);
        // A finished tool is a complete fact: show it now, not at the end.
        flush();
      } else if (activity.kind === "thought_delta") {
        collector.recordThought(activity.text);
        // A whole reasoning item arrived: it is complete, so the next one is a
        // new thought. Token deltas keep appending to the current paragraph.
        if (isCompleteReasoningEvent(event)) {
          collector.endThought();
          flush();
        }
      } else if (activity.kind === "text_delta") {
        // Chat Completions never emits `reasoning_item_created`: the thinking
        // simply stops when the answer starts. Close it here, or the paragraph
        // would stay "still streaming" and never reach the conversation.
        if (collector.hasOpenThought()) {
          collector.endThought();
          flush();
        }
        // `message_output_created` carries the whole message while the deltas
        // already delivered it piece by piece — appending both duplicates the
        // answer. The item is only a fallback for providers that never stream.
        if (isWholeMessageEvent(event) && streamedText !== "") continue;
        // Keep the visible answer as it streams: `finalOutput` is empty on some
        // providers, and the chat reply must not depend on it.
        streamedText += activity.text;
        // Deliberately not published per delta: an answer belongs to the turn it
        // closes, and the chat shows it as one entry when the next tool call or
        // the end of the run arrives.
      }
      onActivity?.(activity);
    }
  } catch {
    // Streaming is best-effort telemetry: the run outcome must not depend on it.
  }
  // Whatever is still unflushed (a tool call with no output, an open thought).
  // Close the paragraph first: a run that only reasoned would otherwise hold its
  // thought back forever, because Chat Completions sends no completion event.
  collector.endThought();
  flush();
  return { toolCalls, collector, streamedText };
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

export function toActivity(event: unknown): AgentActivity | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const typed = event as { type?: unknown; name?: unknown; item?: unknown; data?: unknown };
  if (typed.type === "run_item_stream_event" && typed.name === "tool_called") {
    const tool = toolNameOf(typed.item);
    if (tool === undefined) return undefined;
    const inputSummary = summarizeValue(toolInputOf(typed.item));
    return inputSummary === ""
      ? { kind: "tool_start", tool }
      : { kind: "tool_start", tool, inputSummary };
  }
  if (typed.type === "run_item_stream_event" && typed.name === "tool_output") {
    const tool = toolNameOf(typed.item);
    if (tool === undefined) return undefined;
    const outputSummary = summarizeValue(toolOutputOf(typed.item));
    return outputSummary === ""
      ? { kind: "tool_end", tool }
      : { kind: "tool_end", tool, outputSummary };
  }
  // The SDK materializes the whole reasoning item at once (there is no
  // per-token reasoning delta), so this is the only place reasoning arrives.
  if (typed.type === "run_item_stream_event" && typed.name === "reasoning_item_created") {
    const reasoning = reasoningTextOf(typed.item);
    return reasoning === undefined ? undefined : { kind: "thought_delta", text: reasoning };
  }
  // The model's visible answer. Without this branch a reply that arrives as a
  // finished item (not as deltas) never reaches the chat.
  if (typed.type === "run_item_stream_event" && typed.name === "message_output_created") {
    const text = assistantTextOf(typed.item);
    return text === undefined ? undefined : { kind: "text_delta", text };
  }
  if (typed.type === "raw_model_stream_event") {
    const data = typed.data;
    const reasoning = reasoningDeltaOf(data);
    if (reasoning !== undefined) return { kind: "thought_delta", text: reasoning };
    const text = textDeltaOf(data);
    return text === undefined ? undefined : { kind: "text_delta", text };
  }
  return undefined;
}

/**
 * Visible text of an assistant message item. The SDK wraps the protocol item in
 * `rawItem` and stores prose in `content[]` blocks (strings or `{ text }`).
 */
function assistantTextOf(item: unknown): string | undefined {
  const payload = unwrapRawItem(item);
  if (typeof payload === "string") return payload.trim() === "" ? undefined : payload.trim();
  if (typeof payload !== "object" || payload === null) return undefined;

  const typed = payload as { content?: unknown; text?: unknown; role?: unknown };
  if (typeof typed.text === "string" && typed.text.trim() !== "") return typed.text.trim();
  const content = typed.content;
  if (typeof content === "string") return content.trim() === "" ? undefined : content.trim();
  if (!Array.isArray(content)) return undefined;

  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      if (block.trim() !== "") parts.push(block);
      continue;
    }
    if (typeof block !== "object" || block === null) continue;
    const entry = block as { type?: unknown; text?: unknown };
    // Skip non-text blocks (audio/image/refusal) — they are not chat prose.
    if (entry.type === "audio" || entry.type === "image") continue;
    if (typeof entry.text === "string" && entry.text.trim() !== "") parts.push(entry.text);
  }
  const joined = parts.join("\n").trim();
  return joined === "" ? undefined : joined;
}

/** True when the event delivered a finished reasoning item rather than a delta. */
function isCompleteReasoningEvent(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  const typed = event as { type?: unknown; name?: unknown };
  return typed.type === "run_item_stream_event" && typed.name === "reasoning_item_created";
}

/**
 * True when the event carries the entire assistant message at once.
 *
 * `message_output_created` repeats text that `output_text_delta` already sent, so
 * it must not be appended a second time — only used when nothing streamed.
 */
function isWholeMessageEvent(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  const typed = event as { type?: unknown; name?: unknown };
  return typed.type === "run_item_stream_event" && typed.name === "message_output_created";
}

/** Tool call input: the SDK keeps the raw call under `rawItem`. */
function toolInputOf(item: unknown): unknown {
  if (typeof item !== "object" || item === null) return undefined;
  const candidates: unknown[] = [(item as { rawItem?: unknown }).rawItem, item];
  for (const candidate of candidates) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const typed = candidate as { arguments?: unknown; input?: unknown };
    if (typeof typed.arguments === "string" && typed.arguments.length > 0) {
      try {
        return JSON.parse(typed.arguments) as unknown;
      } catch {
        return typed.arguments;
      }
    }
    if (typed.input !== undefined) return typed.input;
    if (typed.arguments !== undefined) return typed.arguments;
  }
  return undefined;
}

/** Tool result: `RunToolCallOutputItem.output` or the raw item's `output`/`content`. */
function toolOutputOf(item: unknown): unknown {
  if (typeof item !== "object" || item === null) return undefined;
  const candidates: unknown[] = [
    (item as { output?: unknown }).output,
    (item as { rawItem?: unknown }).rawItem,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate !== "object") return candidate;
    const typed = candidate as { output?: unknown; content?: unknown };
    if (typed.output !== undefined) return typed.output;
    if (typed.content !== undefined) return typed.content;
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
 * Reasoning deltas. Providers disagree on where they put it:
 *
 * - OpenAI Responses emits `response.reasoning_summary_text.delta` /
 *   `response.reasoning_text.delta`.
 * - The SDK stream builder uses `reasoning_text_delta` and friends.
 * - Chat Completions providers (DeepSeek) wrap the raw chunk as
 *   `{ type: "model", event: { choices: [{ delta: { reasoning_content } }] } }`,
 *   where neither the type name nor `delta` is at the top level.
 */
function reasoningDeltaOf(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;

  // Chat Completions raw chunk: reasoning lives in choices[].delta.
  const fromChunk = reasoningOfChatChunk(data);
  if (fromChunk !== undefined) return fromChunk;

  const typed = data as { type?: unknown; delta?: unknown };
  if (typeof typed.type !== "string" || !typed.type.toLowerCase().includes("reasoning")) {
    return undefined;
  }
  return typeof typed.delta === "string" && typed.delta.trim().length > 0 ? typed.delta : undefined;
}

/**
 * `reasoning_content` of a wrapped Chat Completions chunk.
 *
 * DeepSeek (and other OpenAI-compatible reasoning models) stream their thinking
 * there while `content` stays null, so a loop that only reads `content` shows
 * tool traffic and no reasoning at all.
 */
function reasoningOfChatChunk(data: unknown): string | undefined {
  const event = (data as { event?: unknown }).event;
  if (typeof event !== "object" || event === null) return undefined;
  const choices = (event as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return undefined;
  let text = "";
  for (const choice of choices) {
    const delta = (choice as { delta?: { reasoning_content?: unknown } }).delta;
    const piece = delta?.reasoning_content;
    if (typeof piece === "string") text += piece;
  }
  return text.length > 0 ? text : undefined;
}

/**
 * Items after the last user message of the run; `undefined` when the result
 * carries no history. The reply guard parses this to see the final answer.
 */ function serializeLastTurn(result: {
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

/**
 * Combine what the stream reported with what the item history holds.
 *
 * Neither source is complete on its own: a provider may stream reasoning
 * deltas but omit the finished item, or emit the item without streaming it. The
 * operator expects to see every output, so take the union instead of picking a
 * winner — reasoning is deduplicated by text and tool calls by position.
 */
export function mergeStreamAndItems(
  streamed: AgentTurn,
  fromItems: AgentTurn | undefined,
): AgentTurn {
  if (fromItems === undefined) return streamed;
  // History items are the authoritative record when present, but streamed tool
  // calls carry summaries the items may lack.
  const toolCalls =
    streamed.toolCalls.length >= fromItems.toolCalls.length
      ? streamed.toolCalls
      : fromItems.toolCalls;
  const thoughts: string[] = [];
  for (const thought of [...streamed.thoughts, ...fromItems.thoughts]) {
    if (!thoughts.includes(thought)) thoughts.push(thought);
  }
  return {
    thoughts,
    toolCalls,
    reply: streamed.reply !== "" ? streamed.reply : fromItems.reply,
  };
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

/**
 * Rebuild a turn from the SDK item list, for runs that never streamed. Only
 * items after the last user message count, so a resumed state's earlier turns
 * are not re-reported as if they happened now.
 */
function turnFromItems(items: unknown[] | undefined, reply: string): AgentTurn | undefined {
  if (!Array.isArray(items) || items.length === 0) return undefined;
  let start = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index] as { type?: unknown; role?: unknown } | null;
    if (item !== null && item.type === "message" && item.role === "user") {
      start = index + 1;
      break;
    }
  }
  const collector = new TurnCollector();
  let sawReasoning = false;
  for (const raw of items.slice(start)) {
    const item = raw as { type?: unknown; name?: unknown; content?: unknown } | null;
    if (item === null || typeof item !== "object") continue;
    // SDK run items use `reasoning_item`; protocol items use `reasoning`. The
    // payload may be nested under `rawItem`, so accept either spelling.
    const kind = typeof item.type === "string" ? item.type : undefined;
    const nestedType = (unwrapRawItem(item) as { type?: unknown }).type;
    if (kind === "reasoning" || kind === "reasoning_item" || nestedType === "reasoning") {
      const text = reasoningTextOf(item);
      if (text !== undefined) {
        sawReasoning = true;
        collector.recordThought(text);
        collector.endThought();
      }
      continue;
    }
    if (kind === "tool_call_item") {
      const name = toolNameOf(item) ?? "tool";
      collector.recordToolStart(name, toolInputOf(item));
      continue;
    }
    if (kind === "tool_call_output_item") {
      const name = toolNameOf(item) ?? "tool";
      collector.recordToolEnd(name, toolOutputOf(item));
    }
  }
  const turn = collector.snapshot(reply);
  if (!sawReasoning && turn.thoughts.length === 0 && turn.toolCalls.length === 0 && reply === "") {
    return undefined;
  }
  return turn;
}

/**
 * Reasoning text of a reasoning item or event payload.
 *
 * The SDK wraps the protocol item twice (`RunReasoningItem.rawItem`), and the
 * provider only sets some of these fields, so unwrap first and then read every
 * known shape:
 * - `content[].text` — `input_text` blocks the SDK's own protocol type uses;
 * - `rawContent[].text` — `reasoning_text` blocks (the unredacted reasoning);
 * - `summary[].text` — OpenAI Responses summaries, when the provider sends them.
 */
function reasoningTextOf(item: unknown): string | undefined {
  const payload = unwrapRawItem(item);
  if (typeof payload === "string") {
    return payload.trim() === "" ? undefined : payload.trim();
  }
  if (typeof payload !== "object" || payload === null) return undefined;

  const typed = payload as {
    summary?: unknown;
    content?: unknown;
    rawContent?: unknown;
    text?: unknown;
    reasoning?: unknown;
  };
  if (typeof typed.text === "string" && typed.text.trim() !== "") return typed.text.trim();
  if (typeof typed.reasoning === "string" && typed.reasoning.trim() !== "") {
    return typed.reasoning.trim();
  }

  const parts: string[] = [];
  // `rawContent` carries the actual reasoning; `content` is often empty for it.
  for (const block of [typed.rawContent, typed.content, typed.summary]) {
    if (!Array.isArray(block)) continue;
    for (const entry of block) {
      if (typeof entry === "string") {
        if (entry.trim() !== "") parts.push(entry.trim());
        continue;
      }
      if (typeof entry !== "object" || entry === null) continue;
      const text = (entry as { text?: unknown }).text;
      if (typeof text === "string" && text.trim() !== "") parts.push(text.trim());
    }
  }
  if (parts.length === 0) return undefined;
  // Blocks of one item repeat the same prose when a provider fills both
  // `rawContent` and `summary`; keep the first occurrence only.
  return [...new Set(parts)].join("\n");
}

/** Peel the SDK's `rawItem` wrapper; the protocol item lives one level down. */
function unwrapRawItem(item: unknown): unknown {
  let current = item;
  // Wrapped runs are shallow (`{ rawItem: { rawItem: … } }` at most twice).
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current !== "object" || current === null) return current;
    const raw = (current as { rawItem?: unknown }).rawItem;
    if (raw === undefined || raw === null) return current;
    current = raw;
  }
  return current;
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
