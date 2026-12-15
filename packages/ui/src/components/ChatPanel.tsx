import { parseRef } from "@attackgraph/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText, logError } from "../logs/log-store.js";
import { MarkdownText } from "./MarkdownText.js";

/**
 * 常驻对话区：user agent 的对话框。
 *
 * 它挂在任务窗口的根布局上，而不是任何标签页内部——切换画布、漏洞
 * 详情时，消息历史与待发送的引用都不会丢失。
 */

export interface ChatMessage {
  id: string;
  /** Monotonic position in the mailbox log; used to sort live pushes. */
  seq: number;
  from: string;
  to: string;
  kind: string;
  body: string;
  /** `chain` or `chain/node` references this record carries (clickable chips). */
  refs?: string[];
  createdAt: string;
  /** Mailbox metadata used by the filter; absent for plain user-facing rows. */
  fromRole?: string;
  fromName?: string;
  /** 发言人所属 chain：群聊里用它识别是谁说的，也是 agent 过滤的依据。 */
  fromChain?: string;
  toName?: string;
  toChain?: string;
  /** Fan-out group: one operator message delivered to several chains. */
  groupId?: string;
  /** 同一轮的推理/工具记录与回复共享该 id，用于把过程折叠到回复下。 */
  turnId?: string;
  /** Operator announcement fanned out to every active agent. */
  broadcast?: boolean;
}

export interface ChatClient {
  messages(taskId: string, agent?: string): Promise<{ messages: ChatMessage[] }>;
  /** 订阅新消息推送（SSE 式）；缺省时退化为一次性加载。 */
  subscribeMessages?(taskId: string, handler: (message: ChatMessage) => void): () => void;
  postMessage(
    taskId: string,
    input: {
      from: string;
      body: string;
      refs?: string[];
      /** 定向单发目标（来自 `@agent`）；省略表示全体通告。 */
      to?: string;
      broadcast?: boolean;
    },
  ): Promise<unknown>;
}

export interface ChatPanelProps {
  taskId: string;
  api: ChatClient;
  /** 可用的活跃 agent 名称（composer + task agent），用于渲染顶部对话标签。 */
  agents?: readonly string[];
  /** Click on a `chain` / `chain/node` ref chip: jump to that node on the canvas. */
  onOpenRef?: (ref: string) => void;
  /**
   * Message the canvas wants the chat to reveal (a clicked node carries the
   * message it was produced in). The nonce re-triggers the same target.
   */
  highlightMessage?: { messageId: string; nonce: number } | null;
}

/**
 * Which entry the chat should reveal for a message the canvas points at.
 *
 * Pure so the agent-tab switch can be computed before touching state: the
 * panel's single-selection tab may still be on another agent, and the chosen
 * entry must be the one visible *after* the switch.
 */
export function targetEntryIndex(
  entries: readonly ChatEntry[],
  messageId: string,
  speaker: string | null,
): number {
  const holdsMessage = (entry: ChatEntry): boolean =>
    entry.message.id === messageId ||
    entry.process?.thoughts.some((item) => item.id === messageId) === true ||
    entry.process?.tools.some((item) => item.id === messageId) === true ||
    entry.process?.outputs.some((item) => item.id === messageId) === true;

  const direct = entries.findIndex(holdsMessage);
  const entry = entries[direct];
  if (entry === undefined || entry.speaker === null) return direct;

  const nextSpeaker = speaker ?? entry.speaker;
  const visible = (candidate: ChatEntry): boolean =>
    candidate.speaker === null || candidate.speaker === nextSpeaker;
  if (visible(entry)) return direct;

  // Process records are nested under the reply of their turn: reveal that reply.
  const reply = entries.find(
    (candidate) => candidate.message.turnId === entry.message.turnId && visible(candidate),
  );
  return reply === undefined ? direct : entries.indexOf(reply);
}

/**
 * 解析操作者输入里的 `@agent`：第一个有效目标作为定向单发，其余文本作为正文。
 * 没有 `@`（或 `@` 名字不在活跃列表里）时返回 `target: null`，表示全体通告。
 */
export function parseAgentTarget(
  draft: string,
  agents: readonly string[],
): { target: string | null; body: string } {
  const trimmed = draft.trim();
  const match = /^@([A-Za-z0-9_.-]{1,64})\s*/.exec(trimmed);
  if (match === null) return { target: null, body: trimmed };
  const name = match[1] ?? "";
  const resolved = agents.find((agent) => agent === name);
  if (resolved === undefined) return { target: null, body: trimmed };
  return { target: resolved, body: trimmed.slice(match[0].length).trim() };
}

/** True when a message involves the operator (sent by them or addressed to them). */
export function isUserFacingMessage(message: ChatMessage): boolean {
  return message.from === "user" || message.to === "user";
}

/**
 * 过程记录：运行时根据模型的结构化输出写入的推理与工具调用。
 * 它们不是对话，只是"这一轮怎么做的"。
 */
export function isProcessMessage(message: ChatMessage): boolean {
  return message.kind === "thought" || message.kind === "tool";
}

/**
 * 群聊视图的消息集合：全部消息。
 *
 * 会话框是这一任务唯一的输出出口——操作者的指令、每个 agent 的输出、agent
 * 之间的通信、以及推理与工具调用，都要能在这里看到。过滤只发生在渲染层
 * （过程折叠到所属回复下、agent 多选），不再按消息类别丢弃。
 */
export function visibleChatMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return [...messages];
}

/** 消息类别用于图标与配色；`output` 是模型的文本输出，`message` 是参与者之间的一句话。 */
export type ChatMessageKind = "thought" | "tool" | "output" | "message";
export function messageKindOf(message: ChatMessage): ChatMessageKind {
  switch (message.kind) {
    case "thought":
    case "tool":
    case "output":
    case "message":
      return message.kind;
    // 历史数据里的 request / reply / inform 统一按普通消息展示。
    default:
      return "message";
  }
}

const KIND_ICONS: Readonly<Record<ChatMessageKind, string>> = Object.freeze({
  thought: "💭",
  tool: "⌨",
  output: "💬",
  message: "•",
});

export function messageIcon(message: ChatMessage): string {
  return KIND_ICONS[messageKindOf(message)];
}

/** 工具记录正文的第一行就是工具名（运行时写入时的固定格式）。 */
export function toolNameOf(message: ChatMessage): string | undefined {
  if (messageKindOf(message) !== "tool") return undefined;
  const firstLine = message.body.split("\n")[0]?.trim() ?? "";
  const stripped = firstLine.replace(/^`|`$/g, "").trim();
  return stripped === "" ? undefined : stripped;
}

/**
 * 过程折叠：把一轮里的 thought/tool 收成一组，挂在它所属的回复气泡下。
 *
 * 三类记录展示方式不同，所以分组时就分开：
 * - `tools` 恒定收成一行行名目，展开也只看得到名字，不看输入输出；
 * - `thoughts` 先展开、逐字输出完整后自动收起；
 * - `outputs` 展开并一直保持展开。
 */
export interface ProcessGroup {
  /** 稳定的展开键：组内第一条消息的 id。 */
  id: string;
  /** 推理记录，按写入顺序。 */
  thoughts: ChatMessage[];
  /** 工具调用记录，按调用顺序。 */
  tools: ChatMessage[];
  /** 文本输出记录。 */
  outputs: ChatMessage[];
  /** 摘要：`💭 2 · ⌨ 3`，即使收起也能看出这一轮做了什么。 */
  summary: string;
}

/** 群聊中的一条消息：发言人 + 正文 + 该轮的过程记录。 */
export interface ChatEntry {
  message: ChatMessage;
  /** 该发言人这一轮的过程记录（推理/工具），按 turnId 归组到回复下。 */
  process: ProcessGroup | undefined;
  /** 发言人 chain，用于 agent 过滤；操作者消息为 `null`。 */
  speaker: string | null;
}

/** 过程记录默认展开：会话框是唯一输出出口，默认就应看得见。 */
export const PROCESS_EXPANDED_BY_DEFAULT = true;

/** 消息所属的发言人 chain：操作者没有 chain，返回 `null`。 */
export function speakerOf(message: ChatMessage): string | null {
  if (message.from === OPERATOR_PARTICIPANT) return null;
  return message.fromChain ?? message.from;
}

function summarizeProcess(group: Pick<ProcessGroup, "thoughts" | "tools">): string {
  const parts: string[] = [];
  if (group.thoughts.length > 0) parts.push(`💭 ${group.thoughts.length}`);
  if (group.tools.length > 0) parts.push(`⌨ ${group.tools.length}`);
  return parts.join(" · ");
}

/**
 * 过程记录（thought / tool）不单独成泡：每条可见消息只吸收「它之前、同一发言人」
 * 尚未归属的推理与工具调用，紧挨其上的那次输出拿它之后的过程，互不重复。末尾
 * 没有后续输出的过程会单独成一条（用过程本身占位），避免数据丢失。
 * 只有"谁说了什么"，过程默认收起、点开才看。
 */
export function buildChatEntries(messages: readonly ChatMessage[]): ChatEntry[] {
  const entries: ChatEntry[] = [];

  // 每条过程记录只属于产生它的那次调用（turnId）。把过程按 turn 归组，
  // 再决定挂到哪条气泡上：同一轮的最后一条可见消息，或该轮自己的占位条目。
  const processByTurn = new Map<string, ChatMessage[]>();
  /** 没有 turnId 的旧记录：按写入顺序攒成一批，最后单独成条。 */
  const loose: ChatMessage[] = [];
  for (const message of messages) {
    if (!isProcessMessage(message)) continue;
    if (message.turnId === undefined) {
      loose.push(message);
      continue;
    }
    const bucket = processByTurn.get(message.turnId);
    if (bucket === undefined) processByTurn.set(message.turnId, [message]);
    else bucket.push(message);
  }

  /** turnId -> 该轮最后一条可见消息在 entries 中的下标。 */
  const lastVisibleIndex = new Map<string, number>();
  for (const message of messages) {
    if (isProcessMessage(message)) continue;
    const index = entries.push({ message, speaker: speakerOf(message), process: undefined }) - 1;
    if (message.turnId !== undefined) lastVisibleIndex.set(message.turnId, index);
  }
  // 把每轮的过程挂到该轮最后一条可见消息上（一个 turn 的过程只出现一次）。
  for (const [turnId, records] of processByTurn) {
    const index = lastVisibleIndex.get(turnId);
    if (index === undefined) continue;
    const entry = entries[index];
    if (entry !== undefined) entries[index] = { ...entry, process: groupOf(records) };
  }

  // 没有任何可见输出的轮次：为每个这样的 turn 单独成条，而不是全部压成一条巨型气泡。
  for (const [turnId, records] of processByTurn) {
    if (lastVisibleIndex.has(turnId)) continue;
    const first = records[0];
    if (first === undefined) continue;
    entries.push({
      message: { ...first, body: "", kind: "output" },
      speaker: speakerOf(first),
      process: groupOf(records),
    });
  }
  if (loose.length > 0) {
    const first = loose[0];
    if (first !== undefined) {
      entries.push({
        message: { ...first, body: "", kind: "output" },
        speaker: speakerOf(first),
        process: groupOf(loose),
      });
    }
  }

  return entries.sort((left, right) => left.message.seq - right.message.seq);
}

function groupOf(messages: ChatMessage[]): ProcessGroup {
  const thoughts = messages.filter((message) => messageKindOf(message) === "thought");
  const tools = messages.filter((message) => messageKindOf(message) === "tool");
  const outputs = messages.filter((message) => messageKindOf(message) === "output");
  return {
    id: messages[0]?.id ?? "process",
    thoughts,
    tools,
    outputs,
    summary: summarizeProcess({ thoughts, tools }),
  };
}

/**
 * 对话标签过滤器：只保留该发言人（chain）的条目，以及操作者自己的消息。
 * 操作者消息永远可见——否则切换 agent 后看不到自己发过的指令，
 * 也保证任务还没有任何 agent 时，操作者的消息不会从对话框消失。
 */
export function filterEntriesBySpeaker(
  entries: readonly ChatEntry[],
  speaker: string | null,
): ChatEntry[] {
  return entries.filter((entry) => entry.speaker === null || entry.speaker === speaker);
}

/** 群里出现过的 agent（发言人），用于渲染对话标签。 */
export function chatParticipants(messages: readonly ChatMessage[]): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    const speaker = speakerOf(message);
    if (speaker !== null) names.add(speaker);
  }
  return [...names].sort();
}

/** Collapse a fan-out delivery (same groupId) into one chat bubble. */
export function collapseGroupedMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const seen = new Set<string>();
  return messages.filter((message) => {
    if (message.groupId === undefined) return true;
    if (seen.has(message.groupId)) return false;
    seen.add(message.groupId);
    return true;
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const OPERATOR_PARTICIPANT = "user";

/**
 * 消息左上角的发送者标识：操作者固定显示 `user`，composer 用角色名，
 * 其余 agent 优先显示创建时指定的具体名字。
 */
export function agentLabel(message: ChatMessage): string {
  if (message.from === OPERATOR_PARTICIPANT) return OPERATOR_PARTICIPANT;
  if (message.fromRole === "composer") return message.fromName ?? "composer";
  return message.fromName ?? message.from;
}

/** 按 seq 合并实时消息：重复推送幂等，乱序也不会打乱列表。 */
export function mergeMessage(
  current: readonly ChatMessage[],
  incoming: ChatMessage,
): ChatMessage[] {
  const byId = new Map(current.map((message) => [message.id, message]));
  byId.set(incoming.id, incoming);
  return [...byId.values()].sort((left, right) => left.seq - right.seq);
}

/** 打字机节拍：每帧的时长与每帧吐出的字符数，约合 360 字/秒。 */
export const TYPE_FRAME_MS = 33;
export const TYPE_CHARS_PER_FRAME = 12;

/** 字幕式呈现的输出流：按文本下标逐个吐字，完成后回调 `onDone`。 */
export function createTypewriter(onChange: (shown: string) => void, onDone: () => void) {
  let text = "";
  let shown = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = (): void => {
    shown = Math.min(text.length, shown + TYPE_CHARS_PER_FRAME);
    onChange(text.slice(0, shown));
    if (shown >= text.length) {
      timer = undefined;
      onDone();
      return;
    }
    timer = setTimeout(tick, TYPE_FRAME_MS);
  };

  return {
    /** 追加一段文本；若正在显示则顺延，否则立刻开始。 */
    push(next: string): void {
      text += next;
      if (timer === undefined) tick();
    },
    stop(): void {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** 思考"输出完整"的判定：最后一条思考稳定存在一段时间后视为写完。 */
const THOUGHT_SETTLE_MS = 1000;

/** 画布点中节点后，对应消息高亮保持的时长。 */
const REVEAL_MS = 2400;

function useThoughtFinished(thoughts: readonly ChatMessage[]): boolean {
  const last = thoughts[thoughts.length - 1];
  const key = last === undefined ? "" : `${last.id}:${last.body.length}`;
  const [settledKey, setSettledKey] = useState<string | null>(null);

  useEffect(() => {
    if (key === "") return;
    const timer = setTimeout(() => setSettledKey(key), THOUGHT_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [key]);

  return key !== "" && settledKey === key;
}

/**
 * 思考默认展开，写完自动收起一次；之后用户手动展开/收起不再被自动接管。
 */
function useAutoCollapse(done: boolean): { collapsed: boolean; toggle: () => void } {
  const [collapsed, setCollapsed] = useState(false);
  const collapsedOnce = useRef(false);
  const userTouched = useRef(false);

  useEffect(() => {
    if (!done || collapsedOnce.current || userTouched.current) return;
    collapsedOnce.current = true;
    setCollapsed(true);
  }, [done]);

  const toggle = useCallback(() => {
    userTouched.current = true;
    setCollapsed((value) => !value);
  }, []);

  return { collapsed, toggle };
}

/** 一条思考记录：只渲染 Markdown 正文（图标、发言人、引用都不展示）。 */
function ProcessRow({ message }: { message: ChatMessage }) {
  return (
    <article className="chat-message chat-message-in chat-process chat-kind-thought">
      <div className="chat-message-body chat-process-body">
        <MarkdownText>{message.body}</MarkdownText>
      </div>
    </article>
  );
}

/**
 * 思维过程区：默认展开并逐字输出，完整显示后自动折叠；之后用户手动展开不再被自动收起。
 */
function ThoughtList({ messages }: { messages: readonly ChatMessage[] }) {
  const done = useThoughtFinished(messages);
  const { collapsed, toggle } = useAutoCollapse(done);
  const expanded = !collapsed;

  return (
    <section className={`chat-process-group chat-thought-group${expanded ? " is-expanded" : ""}`}>
      <button
        type="button"
        className="chat-process-toggle"
        aria-expanded={expanded}
        aria-label={expanded ? "收起思考过程" : "展开思考过程"}
        onClick={toggle}
        title={expanded ? "收起思考过程" : "展开思考过程"}
      >
        <span className="chat-process-caret" aria-hidden="true">
          {expanded ? "▾" : "▸"}
        </span>
        <span className="chat-process-summary">💭 思考过程 {messages.length}</span>
      </button>
      {expanded && (
        <div className="chat-process-list">
          {messages.map((message) => (
            <ProcessRow key={message.id} message={message} />
          ))}
        </div>
      )}
    </section>
  );
}

/** 文本输出：按答复气泡展示，始终展开、不折叠。 */
function OutputList({ messages }: { messages: readonly ChatMessage[] }) {
  return (
    <div className="chat-output-list">
      {messages.map((message) => (
        <div className="chat-bubble chat-kind-output" key={message.id}>
          <MarkdownText>{message.body}</MarkdownText>
        </div>
      ))}
    </div>
  );
}

/**
 * 工具过程区：直接折叠、不提供展开（只保留名目计数标签，不展开明细）。
 */
function ToolList({ messages }: { messages: readonly ChatMessage[] }) {
  return (
    <section className="chat-process-group chat-tool-group">
      <span className="chat-process-toggle chat-process-static">
        <span className="chat-process-caret" aria-hidden="true">
          ▸
        </span>
        <span className="chat-process-summary">⌨ 工具调用 {messages.length}</span>
      </span>
    </section>
  );
}

/**
 * 一组过程记录：
 * - 工具调用直接折叠，不提供展开；
 * - 思考默认展开并逐字输出，完整显示后自动折叠（可再次手动展开）；
 * - 文本输出始终展开、不再折叠。
 * 过程区按“工具 → 思考 → 输出”的顺序纵向排列。
 */
function ProcessCard({ group }: { group: ProcessGroup }) {
  return (
    <div className="chat-process-stack">
      {group.tools.length > 0 && <ToolList messages={group.tools} />}
      {group.thoughts.length > 0 && <ThoughtList messages={group.thoughts} />}
      {group.outputs.length > 0 && <OutputList messages={group.outputs} />}
    </div>
  );
}

/** 群聊里的一条发言：头像 + 名字 + 气泡，过程记录折叠在气泡下方。 */
function ChatEntryView({
  entry,
  activeAgent,
  onOpenRef,
  highlighted,
}: {
  entry: ChatEntry;
  activeAgent: string | null;
  onOpenRef: ((ref: string) => void) | undefined;
  /** The canvas pointed the operator at a message that belongs to this entry. */
  highlighted: boolean;
}) {
  const { message, process } = entry;
  const isUser = message.from === OPERATOR_PARTICIPANT;
  const kind = messageKindOf(message);
  // 过程记录（thought / tool）只属于过程区，不作为对话正文单独成泡。
  const isProcess = kind === "thought" || kind === "tool";
  const refs = isProcess || message.refs === undefined ? [] : message.refs;
  return (
    <div
      className={`chat-entry${isUser ? " chat-entry-own" : ""}${highlighted ? " is-highlighted" : ""}`}
      data-message-id={message.id}
    >
      <span className="chat-avatar" aria-hidden="true">
        {avatarOf(message)}
      </span>
      <div className="chat-entry-main">
        <div className="chat-entry-meta">
          <span className="chat-entry-name">{agentLabel(message)}</span>
          <span className="chat-entry-time">{timeOf(message.createdAt)}</span>
        </div>
        {message.body !== "" && !isProcess && (
          <>
            <div className={`chat-bubble chat-kind-${kind}`}>
              {isUser ? <p>{message.body}</p> : <MarkdownText>{message.body}</MarkdownText>}
            </div>
            {refs.length > 0 && (
              <div className="chat-refs">
                {refs.map((ref) => (
                  <RefChip key={ref} value={ref} activeAgent={activeAgent} onOpenRef={onOpenRef} />
                ))}
              </div>
            )}
          </>
        )}
        {process !== undefined && <ProcessCard group={process} />}
      </div>
    </div>
  );
}

/**
 * 引用芯片：`chain` 或 `chain/node`。点击跳到画布上的对应节点；
 * 指向其它 agent 的引用只在对应对话标签下显示，避免点开空画布。
 */
function RefChip({
  value,
  activeAgent,
  onOpenRef,
}: {
  value: string;
  activeAgent: string | null;
  onOpenRef: ((ref: string) => void) | undefined;
}) {
  const parsed = parseRef(value);
  if (activeAgent !== null && parsed.chain !== activeAgent) return null;
  if (onOpenRef === undefined) {
    return <span className="chat-ref chat-ref-static">{value}</span>;
  }
  return (
    <button
      type="button"
      className="chat-ref"
      title={`在画布上定位 ${value}`}
      onClick={() => onOpenRef(value)}
    >
      <span aria-hidden="true">↗</span> {value}
    </button>
  );
}

/** 头像用发言人名字首字：群聊里比图标更容易分辨是谁。 */
function avatarOf(message: ChatMessage): string {
  if (message.from === OPERATOR_PARTICIPANT) return "你";
  const name = message.fromName ?? message.from;
  return name.slice(0, 1).toUpperCase();
}

/** 只显示时分，群聊的时间戳不需要日期。 */
function timeOf(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

export function ChatPanel({
  taskId,
  api,
  agents = [],
  onOpenRef,
  highlightMessage = null,
}: ChatPanelProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Entry the canvas pointed at, and until when it stays visually marked. */
  const [revealed, setRevealed] = useState<{ entryId: string; until: number } | null>(null);
  /** 正在本地"打字"的消息：完整正文已落盘，这里只做呈现。 */
  const [typing, setTyping] = useState<{ id: string; shown: string } | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const typewriterRef = useRef<ReturnType<typeof createTypewriter> | null>(null);
  /** 已经见过的消息 id：历史与已推送的不再重复播放打字动画。 */
  const seenIdsRef = useRef<Set<string>>(new Set());
  /** 正在打字的这条先不出现在列表里，打完再并入；重复推送时短暂隐藏。 */
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  /**
   * 当前选中的对话 agent（chain）。顶部标签单选，未选择时跟随首个可用 agent，
   * 对话框始终只显示该 agent 的发言与过程记录（操作者消息始终可见），不提供
   * "全部" 合并视图。
   */
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  /** 首次加载的历史消息打点后直接显示，不再补打字动画。 */
  const primedRef = useRef(false);

  const load = useCallback(() => {
    if (api === undefined || typeof api.messages !== "function") return;
    void api
      .messages(taskId)
      .then((payload) => {
        if (typewriterRef.current !== null) {
          typewriterRef.current.stop();
          typewriterRef.current = null;
        }
        setTyping(null);
        const next = Array.isArray(payload?.messages) ? payload.messages : [];
        if (!primedRef.current) {
          primedRef.current = true;
          for (const message of next) seenIdsRef.current.add(message.id);
        }
        setMessages(next);
        setHidden(new Set());
        setError(null);
      })
      .catch((reason: unknown) => {
        logError("chat", errorText(reason));
        setError(messageOf(reason));
      });
  }, [api, taskId]);

  useEffect(() => {
    load();
  }, [load]);

  // 实时推送：服务端在 mailbox 追加消息时立即发事件，面板按 seq 合并，不再轮询。
  // 消息正文到这里已经完整，打字机只负责"怎么呈现"。
  useEffect(() => {
    if (api.subscribeMessages === undefined) return;
    return api.subscribeMessages(taskId, (incoming) => {
      const visible = !seenIdsRef.current.has(incoming.id);
      seenIdsRef.current.add(incoming.id);
      setMessages((current) => mergeMessage(current, incoming));
      if (visible && incoming.kind === "output" && !prefersReducedMotion()) {
        typewriterRef.current?.stop();
        setTyping({ id: incoming.id, shown: "" });
        setHidden(new Set([incoming.id]));
        const typewriter = createTypewriter(
          (shown) => setTyping({ id: incoming.id, shown }),
          () => {
            setTyping(null);
            setHidden(new Set());
            typewriterRef.current = null;
          },
        );
        typewriterRef.current = typewriter;
        typewriter.push(incoming.body);
      }
    });
  }, [api, taskId]);

  useEffect(
    () => () => {
      typewriterRef.current?.stop();
    },
    [],
  );

  const visibleMessages = useMemo(() => {
    const filtered = collapseGroupedMessages(visibleChatMessages(messages));
    return hidden.size === 0 ? filtered : filtered.filter((message) => !hidden.has(message.id));
  }, [messages, hidden]);

  /** 群聊条目：过程记录按 turnId 归到对应回复下，不再各自成气泡。 */
  const entries = useMemo(() => buildChatEntries(visibleMessages), [visibleMessages]);

  /** 对话标签页里可选的 agent：历史里出现过的发言人，加上父级给的活跃 agent。 */
  const members = useMemo(() => {
    const found = new Set(chatParticipants(messages));
    for (const agent of agents) found.add(agent);
    if (selectedAgent !== null) found.add(selectedAgent);
    return [...found].sort();
  }, [messages, agents, selectedAgent]);

  // 未指定或指定的 agent 已不在列表里时，跟随首个可用 agent。
  const activeAgent =
    selectedAgent !== null && members.includes(selectedAgent)
      ? selectedAgent
      : (members.at(0) ?? null);

  /** 仅显示当前对话 agent 的发言与过程记录（操作者消息始终可见）。 */
  const visibleEntries = useMemo(
    () => filterEntriesBySpeaker(entries, activeAgent),
    [entries, activeAgent],
  );

  /** 正在打字的原始消息：用来沿用气泡的标签与引用展示。 */
  const typingMessage = useMemo(
    () => (typing === null ? undefined : messages.find((message) => message.id === typing.id)),
    [messages, typing],
  );

  /**
   * Canvas → chat: a clicked node names the message it was produced in. Reveal
   * that entry (switching to its agent tab when it belongs to another agent),
   * scroll it into view and mark it briefly. Runs after the list auto-scrolls so
   * the jump wins.
   */
  const highlightNonce = highlightMessage?.nonce ?? null;
  const highlightId = highlightMessage?.messageId ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the nonce restarts the reveal when the same message is clicked again
  useEffect(() => {
    if (highlightId === null) return;
    const index = targetEntryIndex(entries, highlightId, activeAgent);
    const entry = entries[index];
    if (entry === undefined) return;
    setSelectedAgent((current) =>
      entry.speaker === null || entry.speaker === current ? current : entry.speaker,
    );
    // The same node may be clicked twice: restart the reveal so the mark shows.
    setRevealed({ entryId: entry.message.id, until: Date.now() + REVEAL_MS });
  }, [highlightId, highlightNonce, entries, activeAgent]);

  useEffect(() => {
    if (revealed === null) return;
    const list = listRef.current;
    const target = list?.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(revealed.entryId)}"]`,
    );
    target?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    const timer = setTimeout(() => setRevealed(null), REVEAL_MS);
    return () => clearTimeout(timer);
  }, [revealed]);

  // Keep the viewport pinned only when the operator is already at the bottom.
  // If they scrolled up to inspect history, new output must not yank them back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ref identity is stable
  useEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight <= 32;
    if (!nearBottom) return;
    list.scrollTop = list.scrollHeight;
  }, [visibleEntries, typing]);

  const canSend = useMemo(() => draft.trim() !== "" && !sending, [draft, sending]);

  const routed = useMemo(() => parseAgentTarget(draft, agents), [draft, agents]);

  const send = useCallback(() => {
    const { target, body } = routed;
    if (body === "" || sending) return;
    setSending(true);
    setError(null);
    void api
      .postMessage(taskId, {
        from: "user",
        body,
        ...(target === null ? { broadcast: true } : { to: target }),
      })
      .then(() => {
        setDraft("");
        load();
      })
      .catch((reason: unknown) => {
        logError("chat", errorText(reason));
        setError(messageOf(reason));
      })
      .finally(() => setSending(false));
  }, [api, load, routed, sending, taskId]);

  // 对话框顶部：标题 + 条数；下面一排 agent 标签，单选决定当前对话的是谁。
  const header = (
    <div className="chat-header">
      <div className="ide-section-header chat-panel-header">
        <span className="ide-section-title">对话</span>
        {visibleEntries.length > 0 && (
          <span className="ide-section-badge" title={`显示 ${visibleEntries.length} 条`}>
            {visibleEntries.length}
          </span>
        )}
      </div>

      {/* 对话 agent 标签：单选，当前标签决定对话框显示谁的推理与回复。 */}
      <div className="chat-agents" role="tablist" aria-label="选择对话 agent">
        {members.map((agent) => {
          const active = activeAgent === agent;
          return (
            <button
              type="button"
              role="tab"
              key={agent}
              className={`chat-agent-tab${active ? " is-active" : ""}`}
              aria-selected={active}
              title={`只显示 ${agent} 的对话`}
              onClick={() => setSelectedAgent(agent)}
            >
              <span className="chat-agent-dot" aria-hidden="true">
                {agent.slice(0, 1).toUpperCase()}
              </span>
              {agent}
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <aside className="chat-panel" aria-label="任务群聊">
      {header}

      <div className="chat-messages" ref={listRef} role="log" aria-live="polite">
        {visibleEntries.map((entry) => (
          <ChatEntryView
            entry={entry}
            key={entry.message.id}
            activeAgent={activeAgent}
            onOpenRef={onOpenRef}
            highlighted={revealed?.entryId === entry.message.id}
          />
        ))}
        {typing !== null && typingMessage !== undefined && (
          <div className="chat-entry" key={`typing-${typing.id}`}>
            <span className="chat-avatar" aria-hidden="true">
              {avatarOf(typingMessage)}
            </span>
            <div className="chat-entry-main">
              <div className="chat-entry-meta">
                <span className="chat-entry-name">{agentLabel(typingMessage)}</span>
              </div>
              <div
                className={`chat-bubble chat-message-streaming chat-kind-${messageKindOf(typingMessage)}`}
              >
                <MarkdownText>{typing.shown}</MarkdownText>
              </div>
            </div>
          </div>
        )}
      </div>

      {error !== null && (
        <p className="chat-error" role="alert">
          {error}
        </p>
      )}

      {/* 路由提示：群聊里不 @ 就是全群可见，@ 才是定向。 */}
      {(routed.target !== null || routed.body !== "") && (
        <p className="chat-route" data-target={routed.target ?? ""}>
          {routed.target === null ? "群发：全部 agent 可见" : `定向 @${routed.target}`}
        </p>
      )}

      {/* 输入框与发送按钮合并成一个整体：按钮内嵌在输入框右下角。 */}
      <form
        className="chat-composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <textarea
          name="chat-draft"
          className="chat-composer-input"
          value={draft}
          rows={3}
          aria-label="消息内容"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
        />
        <button
          type="submit"
          className="chat-composer-send"
          disabled={!canSend}
          aria-label={sending ? "发送中" : "发送"}
          title={sending ? "发送中…" : "发送（Enter）"}
        >
          <span aria-hidden="true">{sending ? "⋯" : "➤"}</span>
        </button>
      </form>
    </aside>
  );
}
