import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { type KeyboardEvent, type MouseEvent, useState } from "react";
import type { GraphNodeData } from "./model.js";
import { nodePlainText } from "./refs.js";

export type CanvasFlowNode = Node<GraphNodeData, "graphNode">;

export function GraphNodeView({ data, selected }: NodeProps<CanvasFlowNode>) {
  const { node } = data;
  const color = STATUS_COLORS[node.status];
  const [copied, setCopied] = useState(false);
  const editing = data.editing;
  const isNote = node.type === "note";

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(nodePlainText(node));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  /** Buttons inside a node must not toggle the node's reference state. */
  const stop = (event: MouseEvent): void => event.stopPropagation();

  const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      editing?.onSave();
    }
  };

  const highlightClass = data.highlighted === true ? " graph-node-highlighted" : "";
  const dimmedClass = data.dimmed === true && data.highlighted !== true ? " graph-node-dimmed" : "";

  return (
    <div
      className={`graph-node graph-node-${node.status}${
        isNote ? " graph-node-note" : ""
      }${editing !== undefined ? " graph-node-editing" : ""}${
        selected ? " graph-node-selected" : ""
      }${highlightClass}${dimmedClass}`}
      style={{ borderColor: selected || data.highlighted ? "#ffffff" : "#2a3140" }}
    >
      <Handle
        type="target"
        position={Position.Left}
        className={data.connectable === true ? "flow-handle-connectable" : "flow-handle-hidden"}
      />
      <header className="graph-node-header" style={{ color }}>
        <span className="graph-node-type-icon" aria-hidden="true">
          {TYPE_ICONS[node.type]}
        </span>
        <span className="graph-node-type">{node.type.toUpperCase()}</span>
        {isNote && <span className="graph-node-origin">用户</span>}
        {!isNote && <span className="graph-node-status">{STATUS_LABELS[node.status]}</span>}
        {isNote && editing === undefined && data.onEdit !== undefined && (
          <button
            type="button"
            className="graph-node-copy nodrag"
            aria-label="编辑注释"
            onClick={(event) => {
              stop(event);
              data.onEdit?.();
            }}
          >
            编辑
          </button>
        )}
        {editing === undefined && (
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
        )}
      </header>

      <div className="graph-node-body">
        {editing !== undefined ? (
          <div className="note-editor">
            <textarea
              className="note-editor-input nodrag nowheel nopan"
              rows={4}
              value={editing.lines}
              placeholder="输入注释内容；Ctrl/⌘+Enter 保存"
              onChange={(event) => editing.onChangeLines(event.target.value)}
              onKeyDown={onEditorKeyDown}
            />
            <div className="note-editor-refs">
              {editing.refs.length === 0 ? (
                <span className="note-editor-hint">
                  点击目标节点，或从右侧圆点拖线，添加/移除引用
                </span>
              ) : (
                editing.refs.map((ref) => (
                  <button
                    type="button"
                    className="ref-chip nodrag nopan"
                    key={ref}
                    title={`移除引用 ${ref}`}
                    onClick={(event) => {
                      stop(event);
                      editing.onRemoveRef(ref);
                    }}
                  >
                    × {ref}
                  </button>
                ))
              )}
            </div>
            {editing.error !== null && <p className="note-editor-error">{editing.error}</p>}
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
            {!isNote && (
              <h4 className="graph-node-title" style={{ color }}>
                {node.title}
              </h4>
            )}
            {node.lines.length > 0 && (
              <ul className="graph-node-lines">
                {node.lines.map((line, index) => {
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
                    title={isNote ? `定位引用节点 ${ref}` : `打开引用 ${ref}`}
                    onClick={(event) => {
                      stop(event);
                      if (isNote) data.onFocusNode?.(ref);
                      else data.onOpenRef?.(ref);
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

      <span className="graph-node-id">{node.id}</span>
      <Handle
        type="source"
        position={Position.Right}
        className={
          isNote && data.connectable === true ? "flow-handle-connectable" : "flow-handle-hidden"
        }
      />
    </div>
  );
}
