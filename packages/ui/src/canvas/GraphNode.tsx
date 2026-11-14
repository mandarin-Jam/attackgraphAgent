import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { useState } from "react";
import type { GraphNodeData } from "./model.js";
import { nodePlainText } from "./refs.js";

export type CanvasFlowNode = Node<GraphNodeData, "graphNode">;

export function GraphNodeView({ data, selected }: NodeProps<CanvasFlowNode>) {
  const { node } = data;
  const color = STATUS_COLORS[node.status];
  const [copied, setCopied] = useState(false);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(nodePlainText(node));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const highlightClass = data.highlighted === true ? " graph-node-highlighted" : "";
  const dimmedClass = data.dimmed === true && data.highlighted !== true ? " graph-node-dimmed" : "";

  return (
    <div
      className={`graph-node graph-node-${node.status}${
        node.origin === "user" ? " graph-node-user" : ""
      }${selected ? " graph-node-selected" : ""}${highlightClass}${dimmedClass}`}
      style={{ borderColor: selected || data.highlighted ? "#ffffff" : "#2a3140" }}
    >
      <Handle type="target" position={Position.Left} className="flow-handle-hidden" />
      <header className="graph-node-header" style={{ color }}>
        <span className="graph-node-type-icon" aria-hidden="true">
          {TYPE_ICONS[node.type]}
        </span>
        <span className="graph-node-type">{node.type.toUpperCase()}</span>
        {node.origin === "user" && <span className="graph-node-origin">用户</span>}
        <span className="graph-node-status">{STATUS_LABELS[node.status]}</span>
        <button
          type="button"
          className="graph-node-copy nodrag"
          aria-label="复制节点内容"
          title="复制节点内容"
          onClick={() => {
            void copy();
          }}
        >
          {copied ? "已复制" : "复制"}
        </button>
      </header>

      <div className="graph-node-body">
        <h4 className="graph-node-title" style={{ color }}>
          {node.title}
        </h4>
        {node.lines.length > 0 && (
          <ul className="graph-node-lines">
            {node.lines.map((line, index) => {
              // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional text without stable ids
              return <li key={`${node.id}-line-${index}`}>{line}</li>;
            })}
          </ul>
        )}
        {node.refs.length > 0 && (
          <div className="graph-node-refs">
            {node.refs.map((ref) => (
              <button
                type="button"
                className="ref-chip nodrag nopan"
                key={ref}
                title={`打开引用 ${ref}`}
                onClick={() => data.onOpenRef?.(ref)}
              >
                ↗ {ref}
              </button>
            ))}
          </div>
        )}
      </div>

      <span className="graph-node-id">{node.id}</span>
      <Handle type="source" position={Position.Right} className="flow-handle-hidden" />
    </div>
  );
}
