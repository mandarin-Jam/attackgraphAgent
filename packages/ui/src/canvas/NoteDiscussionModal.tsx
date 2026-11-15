import type { NoteDiscussionMessage } from "@attackgraph/shared";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { NoteDiscussionApi } from "../api/client.js";
import { FloatingDialog } from "../components/FloatingDialog.js";
import { Markdown } from "../components/Markdown.js";

/**
 * Ephemeral, read-only conversation opened after an operator annotation is
 * saved. Closing aborts the in-flight request and discards the server session;
 * nothing here writes to the graph.
 */

export interface NoteDiscussionModalProps {
  taskId: string;
  chain: string;
  noteId: string;
  noteLines: readonly string[];
  api: NoteDiscussionApi;
  onClose: () => void;
}

type PendingState = "opening" | "replying" | null;

type TranscriptMessage = NoteDiscussionMessage & { key: number; forwarded?: boolean };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function NoteDiscussionModal({
  taskId,
  chain,
  noteId,
  noteLines,
  api,
  onClose,
}: NoteDiscussionModalProps) {
  const titleId = useId();
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingState>("opening");
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const nextKeyRef = useRef(0);

  const allocateKey = useCallback((): number => {
    nextKeyRef.current += 1;
    return nextKeyRef.current;
  }, []);

  const start = useCallback(() => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setMessages([]);
    setError(null);
    setPending("opening");
    void api
      .startNoteDiscussion(taskId, chain, noteId, controller.signal)
      .then((result) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        sessionIdRef.current = result.sessionId;
        setSessionId(result.sessionId);
        setMessages([
          {
            key: allocateKey(),
            role: "assistant",
            content: result.message,
            ...(result.forwarded === true ? { forwarded: true } : {}),
          },
        ]);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setError(messageOf(reason));
      })
      .finally(() => {
        if (mountedRef.current && requestRef.current === controller) setPending(null);
      });
  }, [api, taskId, chain, noteId, allocateKey]);

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    mountedRef.current = true;
    start();
    return () => {
      mountedRef.current = false;
      requestRef.current?.abort();
      requestRef.current = null;
      const id = sessionIdRef.current;
      sessionIdRef.current = null;
      if (id !== null) void api.endNoteDiscussion(taskId, chain, id).catch(() => {});
      previousFocusRef.current?.focus();
    };
  }, [api, taskId, chain, start]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (sessionId !== null) inputRef.current?.focus();
  }, [sessionId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scrolling follows transcript growth
  useEffect(() => {
    const list = listRef.current;
    if (list !== null) list.scrollTop = list.scrollHeight;
  }, [messages, pending]);

  const send = (): void => {
    const content = draft.trim();
    if (content === "" || sessionId === null || pending !== null) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setDraft("");
    setError(null);
    setPending("replying");
    setMessages((current) => [...current, { key: allocateKey(), role: "user", content }]);
    void api
      .replyNoteDiscussion(taskId, chain, sessionId, content, controller.signal)
      .then((result) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setMessages((current) => [
          ...current,
          {
            key: allocateKey(),
            role: "assistant",
            content: result.message,
            ...(result.forwarded === true ? { forwarded: true } : {}),
          },
        ]);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setError(messageOf(reason));
        // The server rolled the failed turn back; mirror that locally and let
        // the operator retry the same text.
        setMessages((current) => {
          const last = current[current.length - 1];
          return last?.role === "user" && last.content === content ? current.slice(0, -1) : current;
        });
        setDraft(content);
      })
      .finally(() => {
        if (mountedRef.current && requestRef.current === controller) setPending(null);
      });
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  };

  return (
    <FloatingDialog titleId={titleId} className="note-discussion-modal">
      <header className="modal-header">
        <div>
          <h3 id={titleId}>Agent 对注释的响应</h3>
          <p className="section-hint">
            注释 <span className="mono">{noteId}</span> · 回答只读；转交由目标 Agent 记录通信节点
          </p>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="关闭 Agent 响应"
          onClick={onClose}
        >
          ×
        </button>
      </header>

      {noteLines.length > 0 && (
        <section className="note-discussion-note" aria-label="当前注释">
          {noteLines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </section>
      )}

      <div
        className="note-discussion-messages"
        ref={listRef}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
      >
        {messages.map((message) => (
          <article key={message.key} className={`note-discussion-message is-${message.role}`}>
            <header>{message.role === "assistant" ? "Agent" : "你"}</header>
            {message.role === "assistant" ? (
              <>
                <Markdown>{message.content}</Markdown>
                {message.forwarded === true && (
                  <p className="section-hint" role="status">
                    已转交给任务 Agent，通信节点将由目标 Agent 记录。
                  </p>
                )}
              </>
            ) : (
              <p>{message.content}</p>
            )}
          </article>
        ))}
        {pending !== null && (
          <p className="note-discussion-pending" role="status">
            {pending === "opening" ? "Agent 正在阅读注释与图上下文…" : "Agent 正在思考…"}
          </p>
        )}
      </div>

      {error !== null && (
        <div className="alert alert-error" role="alert">
          <span>{error}</span>
          {sessionId === null && pending === null && (
            <button type="button" className="button button-small" onClick={start}>
              重试
            </button>
          )}
        </div>
      )}

      {sessionId !== null && (
        <div className="note-discussion-compose">
          <label className="field">
            <span>继续追问</span>
            <textarea
              ref={inputRef}
              name="note-discussion-input"
              rows={3}
              value={draft}
              disabled={pending !== null}
              placeholder="基于这条注释继续提问（Enter 发送，Shift+Enter 换行）"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onInputKeyDown}
            />
          </label>
          <div className="note-discussion-actions">
            <button
              type="button"
              className="button button-primary"
              disabled={pending !== null || draft.trim() === ""}
              onClick={send}
            >
              发送
            </button>
          </div>
        </div>
      )}
    </FloatingDialog>
  );
}
