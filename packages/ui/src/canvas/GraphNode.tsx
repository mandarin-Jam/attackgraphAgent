import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import type { GraphNodeData } from "./model.js";

export type CanvasFlowNode = Node<GraphNodeData, "graphNode">;

export function GraphNodeView({ data, selected }: NodeProps<CanvasFlowNode>) {
  const { node } = data;
  const color = STATUS_COLORS[node.status];

  return (
    <div
      className={`graph-node graph-node-${node.status}${selected ? " graph-node-selected" : ""}`}
      style={{ borderColor: selected ? "#ffffff" : "#2a3140" }}
    >
      <Handle type="target" position={Position.Left} className="flow-handle-hidden" />
      <header className="graph-node-header" style={{ color }}>
        <span className="graph-node-type-icon" aria-hidden="true">
          {TYPE_ICONS[node.type]}
        </span>
        <span className="graph-node-type">{node.type.toUpperCase()}</span>
        <span className="graph-node-status">{STATUS_LABELS[node.status]}</span>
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
              <span className="ref-chip" key={ref}>
                ↗ {ref}
              </span>
            ))}
          </div>
        )}
      </div>

      <span className="graph-node-id">{node.id}</span>
      <Handle type="source" position={Position.Right} className="flow-handle-hidden" />
    </div>
  );
}
