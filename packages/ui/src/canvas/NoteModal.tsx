import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

/** Modal editor for a new operator note bound to one graph node. */

export interface NoteModalProps {
  anchorId: string;
  anchorTitle: string;
  saving: boolean;
  error: string | null;
  onSave: (lines: string[]) => void;
  onCancel: () => void;
}

function splitEntries(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function NoteModal({
  anchorId,
  anchorTitle,
  saving,
  error,
  onSave,
  onCancel,
}: NoteModalProps) {
  const titleId = useId();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || saving) return;
      event.preventDefault();
      onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel, saving]);

  const submit = (): void => {
    const lines = splitEntries(text);
    if (lines.length === 0) {
      setValidationError("注释内容不能为空");
      return;
    }
    setValidationError(null);
    onSave(lines);
  };

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  };

  const shownError = validationError ?? error;

  return (
    <div className="modal-backdrop">
      <div className="modal note-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header className="modal-header">
          <div>
            <h3 id={titleId}>新增注释</h3>
            <p className="section-hint">
              绑定到 <span className="mono">{anchorId}</span>
              {anchorTitle.trim() === "" ? "" : ` · ${anchorTitle}`}
              ；保存后由自动布局放置在绑定节点周围。
            </p>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="关闭注释弹窗"
            disabled={saving}
            onClick={onCancel}
          >
            ×
          </button>
        </header>

        {shownError !== null && (
          <div className="alert alert-error" role="alert">
            {shownError}
          </div>
        )}

        <label className="field">
          <span>注释内容</span>
          <textarea
            ref={inputRef}
            name="note-lines"
            rows={6}
            value={text}
            placeholder="每行一条注释"
            aria-invalid={shownError !== null}
            onChange={(event) => {
              setText(event.target.value);
              setValidationError(null);
            }}
            onKeyDown={onInputKeyDown}
          />
        </label>
        <p className="section-hint">每行一条，Ctrl/⌘+Enter 保存，Esc 取消。</p>

        <footer className="modal-footer">
          <button type="button" className="button" disabled={saving} onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="button button-primary"
            disabled={saving}
            onClick={submit}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </footer>
      </div>
    </div>
  );
}
