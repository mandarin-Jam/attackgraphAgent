import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { type KeyboardEvent, type MouseEvent, useId, useState } from "react";
import { type GraphNodeData, NODE_TYPE_LABELS } from "./model.js";
import { nodePlainText } from "./refs.js";

export type CanvasFlowNode = Node<GraphNodeData, "graphNode">;

export function GraphNodeView({ data, selected }: NodeProps<CanvasFlowNode>) {
  const { node } = data;
  const color = STATUS_COLORS[node.status];
  const [copied, setCopied] = useState(false);
  const editing = data.editing;
  const isNote = node.type === "note";
  const editorId = useId();
  const hintId = useId();
  const errorId = useId();

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(nodePlainText(node));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  /** Buttons inside a node must not start a drag or toggle selection. */
  const stop = (event: MouseEvent): void => {
    event.stopPropagation();
  };

  const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      editing?.onSave();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      editing?.onCancel();
    }
  };

  const highlightClass = data.highlighted === true ? " graph-node-highlighted" : "";
  const dimmedClass = data.dimmed === true && data.highlighted !== true ? " graph-node-dimmed" : "";
  const noteTitle = isNote ? (node.lines[0] ?? node.title) : node.title;
  const bodyLines = isNote ? node.lines.slice(1) : node.lines;

  return (
    <div
      className={`graph-node graph-node-${node.status}${isNote ? " graph-node-note" : ""}${
        editing !== undefined ? " graph-node-editing" : ""
      }${selected ? " graph-node-selected" : ""}${highlightClass}${dimmedClass}`}
      style={{ borderColor: selected || data.highlighted ? "#ffffff" : undefined }}
    >
      <Handle type="target" position={Position.Left} className="flow-handle-hidden" />
      <header className="graph-node-header" style={{ color }}>
        <span className="graph-node-type-icon" aria-hidden="true">
          {TYPE_ICONS[node.type]}
        </span>
        <span className="graph-node-type">{NODE_TYPE_LABELS[node.type]}</span>
        {isNote && <span className="graph-node-origin">用户</span>}
        {!isNote && <span className="graph-node-status">{STATUS_LABELS[node.status]}</span>}
        {editing === undefined && (
          <>
            {data.onAnnotate !== undefined && (
              <button
                type="button"
                className="graph-node-copy nodrag"
                aria-label={`为节点 ${node.id} 新增用户注释`}
                title="新增用户注释"
                onClick={(event) => {
                  stop(event);
                  data.onAnnotate?.(node.id);
                }}
              >
                <span aria-hidden="true">✎</span>
              </button>
            )}
            <button
              type="button"
              className="graph-node-copy nodrag"
              aria-label="复制节点内容"
              title="复制节点内容"
              onClick={(event) => {
                stop(event);
                void copy();
              }}
            >
              {copied ? "已复制" : "复制"}
            </button>
          </>
        )}
      </header>

      <div className="graph-node-body">
        {editing !== undefined ? (
          <div className="note-editor">
            <label className="note-editor-label" htmlFor={editorId}>
              注释内容
            </label>
            <textarea
              id={editorId}
              className="note-editor-input nodrag nowheel nopan"
              rows={4}
              value={editing.lines}
              placeholder="输入注释内容；Ctrl/⌘+Enter 保存"
              aria-invalid={editing.error !== null}
              aria-describedby={editing.error !== null ? `${hintId} ${errorId}` : hintId}
              onChange={(event) => editing.onChangeLines(event.target.value)}
              onKeyDown={onEditorKeyDown}
            />
            <p className="note-editor-hint" id={hintId}>
              Ctrl/⌘+Enter 保存 · Esc 取消
            </p>
            {editing.error !== null && (
              <p className="note-editor-error" id={errorId} role="alert">
                {editing.error}
              </p>
            )}
            <div className="note-editor-actions">
              <button
                type="button"
                className="button button-small nodrag"
                disabled={editing.saving}
                onClick={(event) => {
                  stop(event);
                  editing.onSave();
                }}
              >
                {editing.saving ? "保存中…" : "保存"}
              </button>
              <button
                type="button"
                className="button button-small nodrag"
                disabled={editing.saving}
                onClick={(event) => {
                  stop(event);
                  editing.onCancel();
                }}
              >
                取消
              </button>
            </div>
          </div>
        ) : (
          <>
            {noteTitle !== "" && (
              <h4 className="graph-node-title" style={{ color: isNote ? undefined : color }}>
                {noteTitle}
              </h4>
            )}
            {bodyLines.length > 0 && (
              <ul className="graph-node-lines">
                {bodyLines.map((line, index) => {
                  // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional text without stable ids
                  return <li key={`${node.id}-line-${index}`}>{line}</li>;
                })}
              </ul>
            )}
            {isNote && node.anchor !== undefined && (
              <div className="graph-node-refs">
                <button
                  type="button"
                  className="ref-chip nodrag nopan"
                  title={`定位绑定节点 ${node.anchor}`}
                  onClick={(event) => {
                    stop(event);
                    data.onFocusNode?.(node.anchor ?? "");
                  }}
                >
                  ⌖ 绑定 {node.anchor}
                </button>
              </div>
            )}
            {node.refs.length > 0 && (
              <div className="graph-node-refs">
                {node.refs.map((ref) => (
                  <button
                    type="button"
                    className="ref-chip nodrag nopan"
                    key={ref}
                    title={`打开引用 ${ref}`}
                    onClick={(event) => {
                      stop(event);
                      data.onOpenRef?.(ref);
                    }}
                  >
                    ↗ {ref}
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      <span className="graph-node-id" translate="no">
        {node.id}
      </span>
      <span className="visually-hidden" role="status">
        {copied ? "节点内容已复制到剪贴板" : ""}
      </span>
      <Handle type="source" position={Position.Right} className="flow-handle-hidden" />
    </div>
  );
}
