import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorText, logError } from "../logs/log-store.js";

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
  from: string;
  to: string;
  kind: string;
  body: string;
  refs?: string[];
  createdAt: string;
}

export interface ChatClient {
  messages(taskId: string, agent?: string): Promise<{ messages: ChatMessage[] }>;
  postMessage(
    taskId: string,
    input: { from: string; to: string; kind: string; body: string; refs?: string[] },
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
  /** 宽度由外层 grid 控制；折叠态由 `collapsed` 决定。 */
}

const KIND_LABELS: Readonly<Record<string, string>> = Object.freeze({
  request: "指令",
  result: "结果",
  reply: "回复",
});

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ChatPanel({ taskId, api, references, onRemoveReference, onSent }: ChatPanelProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(() => {
    if (api === undefined || typeof api.messages !== "function") return;
    void api
      .messages(taskId)
      .then((payload) => {
        setMessages(Array.isArray(payload?.messages) ? payload.messages : []);
        setError(null);
      })
      .catch((reason: unknown) => {
        logError("chat", errorText(reason));
        setError(messageOf(reason));
      });
  }, [api, taskId]);

  useEffect(() => {
    const fetchMessages = (): void => {
      if (api === undefined || typeof api.messages !== "function") return;
      void api
        .messages(taskId)
        .then((payload) => {
          setMessages(Array.isArray(payload?.messages) ? payload.messages : []);
          setError(null);
        })
        .catch((reason: unknown) => {
          logError("chat", errorText(reason));
          setError(messageOf(reason));
        });
    };
    fetchMessages();
    const timer = window.setInterval(fetchMessages, 5000);
    return () => window.clearInterval(timer);
  }, [api, taskId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: ref identity is stable
  useEffect(() => {
    const list = listRef.current;
    if (list !== null) list.scrollTop = list.scrollHeight;
  }, [messages]);

  const canSend = useMemo(() => draft.trim() !== "" && !sending, [draft, sending]);

  const send = useCallback(() => {
    const body = draft.trim();
    if (body === "" || sending) return;
    setSending(true);
    setError(null);
    void api
      .postMessage(taskId, {
        from: "user",
        to: "root",
        kind: "request",
        body,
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
  }, [api, draft, load, onSent, references, sending, taskId]);

  // 标题栏与左侧栏的小节头同款；折叠由活动栏按钮控制，组件自身不再提供收起入口。
  const header = (
    <div className="ide-section-header chat-panel-header">
      <span className="ide-section-title">对话</span>
      {messages.length > 0 && <span className="ide-section-badge">{messages.length}</span>}
    </div>
  );

  return (
    <aside className="chat-panel" aria-label="常驻对话区">
      {header}

      <div className="chat-messages" ref={listRef}>
        {messages.length === 0 ? (
          <p className="empty-hint">还没有消息。在画布上右键节点可引用到此处。</p>
        ) : (
          messages.map((message) => (
            <article className={`chat-message chat-message-${message.kind}`} key={message.id}>
              <header>
                <span className="chat-message-from">{message.from}</span>
                <span className="chat-message-kind">
                  {KIND_LABELS[message.kind] ?? message.kind}
                </span>
              </header>
              <p>{message.body}</p>
              {(message.refs ?? []).length > 0 && (
                <div className="chat-message-refs">
                  {(message.refs ?? []).map((ref) => (
                    <span className="ref-chip" key={ref}>
                      {ref}
                    </span>
                  ))}
                </div>
              )}
            </article>
          ))
        )}
      </div>

      {references.length > 0 && (
        <div className="chat-references">
          {references.map((ref) => (
            <span className="ref-chip" key={`${ref.chain}/${ref.nodeId}`}>
              {ref.nodeId} {ref.title === "" ? "" : `· ${ref.title}`}
              <button
                type="button"
                aria-label={`移除引用 ${ref.nodeId}`}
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
          placeholder="说明你想让 root 做什么…（Ctrl+Enter 发送）"
          aria-label="消息内容"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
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
          title={sending ? "发送中…" : "发送（Ctrl+Enter）"}
        >
          <span aria-hidden="true">{sending ? "⋯" : "➤"}</span>
        </button>
      </form>
    </aside>
  );
}
