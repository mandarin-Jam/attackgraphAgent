import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText, logError } from "../logs/log-store.js";
import { MarkdownText } from "./MarkdownText.js";

/**
 * 常驻对话区：user agent 的对话框。
 *
 * 它挂在任务窗口的根布局上，而不是任何标签页内部——切换画布、漏洞
 * 详情时，消息历史与待发送的引用都不会丢失。
 */

export interface ChatReference {
  chain: string;
  nodeId: string;
  title: string;
}

export interface ChatMessage {
  id: string;
  /** Monotonic position in the mailbox log; used to sort live pushes. */
  seq: number;
  from: string;
  to: string;
  kind: string;
  body: string;
  refs?: string[];
  createdAt: string;
  /** Mailbox metadata used by the filter; absent for plain user-facing rows. */
  fromRole?: string;
  fromName?: string;
  toName?: string;
  toChain?: string;
  /** Fan-out group: one operator message delivered to several chains. */
  groupId?: string;
  /** Operator announcement fanned out to every active agent. */
  broadcast?: boolean;
}

/** 运行进度：工具开始/结束、文本草稿、节点状态变化。 */
export type ChatActivity =
  | { event: "agent.activity"; payload: { kind: "tool_start" | "tool_end"; tool: string } }
  | { event: "agent.activity"; payload: { kind: "text_delta"; text: string } }
  | {
      event: "graph.progress";
      payload: { nodeId: string; status: string; title: string };
    };

export interface ChatClient {
  messages(taskId: string, agent?: string): Promise<{ messages: ChatMessage[] }>;
  /** 订阅新消息推送（SSE 式）；缺省时退化为一次性加载。 */
  subscribeMessages?(taskId: string, handler: (message: ChatMessage) => void): () => void;
  /** 订阅运行进度；缺省时不显示进度条。 */
  subscribeProgress?(taskId: string, handler: (progress: ChatActivity) => void): () => void;
  postMessage(
    taskId: string,
    input: {
      from: string;
      kind: string;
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
  /** 画布右键「引用到对话」注入的引用，由父级持有。 */
  references: ChatReference[];
  onRemoveReference: (ref: ChatReference) => void;
  /** 提交后清空待发送引用。 */
  onSent?: () => void;
  /** 可用的活跃 agent 名称（composer + task agent），用于 `@` 定向与提示。 */
  agents?: readonly string[];
  /** 宽度由外层 grid 控制；折叠态由 `collapsed` 决定。 */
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

const FILTER_LABELS: Readonly<Record<ChatFilter, string>> = Object.freeze({
  conversation: "仅对话",
  request: "指令",
  inform: "通知",
  all: "全部",
});

export type ChatFilter = "conversation" | "request" | "inform" | "all";

/** True when a message involves the operator (sent by them or addressed to them). */
export function isUserFacingMessage(message: ChatMessage): boolean {
  return message.from === "user" || message.to === "user";
}

/** Chat-panel filter: hide agent-to-agent traffic unless the operator asks for it. */
export function filterChatMessages(
  messages: readonly ChatMessage[],
  filter: ChatFilter,
): ChatMessage[] {
  switch (filter) {
    case "all":
      return [...messages];
    case "conversation":
      return messages.filter(isUserFacingMessage);
    case "request":
      return messages.filter((message) => message.kind === "request");
    case "inform":
      return messages.filter((message) => message.kind === "inform");
  }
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

/**
 * 节点引用展示成 `agent.节点编号`：`chain` 即 agent 名（composer 或 task agent），
 * 也接受 `chain/node` 形式的字符串引用。
 */
export function refLabel(ref: string): string {
  const slash = ref.lastIndexOf("/");
  if (slash <= 0) return ref;
  return `${ref.slice(0, slash)}.${ref.slice(slash + 1)}`;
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

export function ChatPanel({
  taskId,
  api,
  references,
  onRemoveReference,
  onSent,
  agents = [],
}: ChatPanelProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [filter, setFilter] = useState<ChatFilter>("conversation");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 运行中提示：agent 正在调用什么工具 / 正在做哪个节点。 */
  const [activity, setActivity] = useState<string | null>(null);
  /** 正在本地"打字"的消息：完整正文已落盘，这里只做呈现。 */
  const [typing, setTyping] = useState<{ id: string; shown: string } | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const typewriterRef = useRef<ReturnType<typeof createTypewriter> | null>(null);
  /** 已经见过的消息 id：历史与已推送的不再重复播放打字动画。 */
  const seenIdsRef = useRef<Set<string>>(new Set());
  /** 正在打字的这条先不出现在列表里，打完再并入；重复推送时短暂隐藏。 */
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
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
      if (visible && incoming.kind !== "request" && !prefersReducedMotion()) {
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

  // 运行进度：工具开始即提示，结束或收到正式消息后清空。
  useEffect(() => {
    if (api.subscribeProgress === undefined) return;
    return api.subscribeProgress(taskId, (progress) => {
      if (progress.event === "graph.progress") {
        setActivity(
          progress.payload.status === "running"
            ? `正在推进：${progress.payload.title}`
            : `已${progress.payload.status === "success" ? "完成" : "更新"}：${progress.payload.title}`,
        );
        return;
      }
      const { payload } = progress;
      // 结束、文本草稿或收到正式消息后清空，避免提示永远停在旧工具上。
      if (payload.kind !== "tool_start") {
        setActivity(null);
        return;
      }
      setActivity(`正在调用 ${payload.tool}…`);
    });
  }, [api, taskId]);

  useEffect(
    () => () => {
      typewriterRef.current?.stop();
    },
    [],
  );

  const visibleMessages = useMemo(() => {
    const filtered = collapseGroupedMessages(filterChatMessages(messages, filter));
    return hidden.size === 0 ? filtered : filtered.filter((message) => !hidden.has(message.id));
  }, [messages, filter, hidden]);

  /** 正在打字的原始消息：用来沿用气泡的标签与引用展示。 */
  const typingMessage = useMemo(
    () => (typing === null ? undefined : messages.find((message) => message.id === typing.id)),
    [messages, typing],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: ref identity is stable
  useEffect(() => {
    const list = listRef.current;
    if (list !== null) list.scrollTop = list.scrollHeight;
  }, [visibleMessages, typing]);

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
        kind: "request",
        body,
        ...(target === null ? { broadcast: true } : { to: target }),
        ...(references.length === 0
          ? {}
          : { refs: references.map((ref) => `${ref.chain}/${ref.nodeId}`) }),
      })
      .then(() => {
        setDraft("");
        onSent?.();
        load();
      })
      .catch((reason: unknown) => {
        logError("chat", errorText(reason));
        setError(messageOf(reason));
      })
      .finally(() => setSending(false));
  }, [api, load, onSent, references, routed, sending, taskId]);

  // 标题栏与左侧栏的小节头同款；折叠由活动栏按钮控制，组件自身不再提供收起入口。
  const header = (
    <div className="ide-section-header chat-panel-header">
      <span className="ide-section-title">对话</span>
      {visibleMessages.length > 0 && (
        <span
          className="ide-section-badge"
          title={`显示 ${visibleMessages.length} / 共 ${messages.length}`}
        >
          {visibleMessages.length}
        </span>
      )}
      <select
        className="chat-filter"
        aria-label="消息过滤"
        title="过滤对话区消息"
        value={filter}
        onChange={(event) => setFilter(event.target.value as ChatFilter)}
      >
        {(Object.keys(FILTER_LABELS) as ChatFilter[]).map((value) => (
          <option key={value} value={value}>
            {FILTER_LABELS[value]}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <aside className="chat-panel" aria-label="常驻对话区">
      {header}

      <div className="chat-messages" ref={listRef}>
        {visibleMessages.map((message) => {
          const isUser = message.from === OPERATOR_PARTICIPANT;
          return (
            <article
              className={`chat-message ${isUser ? "chat-message-out" : "chat-message-in"}`}
              key={message.id}
            >
              <span className="chat-message-role">{agentLabel(message)}</span>
              <div className="chat-message-body">
                {isUser ? <p>{message.body}</p> : <MarkdownText>{message.body}</MarkdownText>}
                {(message.refs ?? []).length > 0 && (
                  <div className="chat-message-refs">
                    {(message.refs ?? []).map((ref) => (
                      <span className="ref-chip" key={ref}>
                        {refLabel(ref)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </article>
          );
        })}
        {typing !== null && typingMessage !== undefined && (
          <article className="chat-message chat-message-in" key={`typing-${typing.id}`}>
            <span className="chat-message-role">{agentLabel(typingMessage)}</span>
            <div className="chat-message-body chat-message-streaming">
              <MarkdownText>{typing.shown}</MarkdownText>
              {(typingMessage.refs ?? []).length > 0 && (
                <div className="chat-message-refs">
                  {(typingMessage.refs ?? []).map((ref) => (
                    <span className="ref-chip" key={ref}>
                      {refLabel(ref)}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </article>
        )}
        {activity !== null && (
          <p className="chat-activity" role="status">
            {activity}
          </p>
        )}
      </div>

      {references.length > 0 && (
        <div className="chat-references">
          {references.map((ref) => (
            <span className="ref-chip" key={`${ref.chain}/${ref.nodeId}`}>
              {ref.chain}.{ref.nodeId}
              <button
                type="button"
                aria-label={`移除引用 ${ref.chain}.${ref.nodeId}`}
                onClick={() => onRemoveReference(ref)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {error !== null && (
        <p className="chat-error" role="alert">
          {error}
        </p>
      )}

      {/* 路由提示：`@agent` 定向单发，否则视为全体通告。 */}
      {(routed.target !== null || routed.body !== "") && (
        <p className="chat-route" data-target={routed.target ?? ""}>
          {routed.target === null ? "全体通告" : `发送给 ${routed.target}`}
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
