import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { type MouseEvent, useState } from "react";
import { type GraphNodeData, NODE_TYPE_LABELS } from "./model.js";
import { nodePlainText } from "./refs.js";

export type CanvasFlowNode = Node<GraphNodeData, "graphNode">;

/** One ref chip fits next to the id; the rest are counted. */
const VISIBLE_REFS = 1;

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

  /** Buttons inside a node must not start a drag or toggle selection. */
  const stop = (event: MouseEvent): void => {
    event.stopPropagation();
  };

  const highlightClass = data.highlighted === true ? " graph-node-highlighted" : "";
  const dimmedClass = data.dimmed === true && data.highlighted !== true ? " graph-node-dimmed" : "";
  // Every running node is a current semantic focus; suspended nodes stay marked
  // but do not compete for the breathing light.
  const liveRunning = node.status === "running";
  const suspended = node.status === "suspended";
  const refs = node.type === "communication" ? node.refs : [];
  const hiddenRefs = Math.max(0, refs.length - VISIBLE_REFS);
  const detailCount = node.lines.length;

  return (
    <div
      className={`graph-node graph-node-${node.status}${
        selected ? " graph-node-selected" : ""
      }${highlightClass}${dimmedClass}${liveRunning ? " graph-node-live-host" : ""}${
        suspended ? " graph-node-suspended-host" : ""
      }`}
      style={{ borderColor: selected || data.highlighted ? "#ffffff" : undefined }}
    >
      <Handle type="target" position={Position.Left} className="flow-handle-hidden" />
      <header className="graph-node-header" style={{ color }}>
        <span className="graph-node-type-icon" aria-hidden="true">
          {TYPE_ICONS[node.type]}
        </span>
        <span className="graph-node-type">{NODE_TYPE_LABELS[node.type]}</span>
        {!liveRunning && <span className="graph-node-status">{STATUS_LABELS[node.status]}</span>}
        {data.onReference !== undefined && (
          <button
            type="button"
            className="graph-node-copy nodrag"
            aria-label={`将节点 ${node.id} 引用到对话`}
            title="引用到对话"
            onClick={(event) => {
              stop(event);
              data.onReference?.();
            }}
          >
            <span aria-hidden="true">➤</span>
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
      </header>

      <div className="graph-node-body">
        <h4 className="graph-node-title" style={{ color }} title={node.title}>
          {node.title}
        </h4>
      </div>

      <footer className="graph-node-footer">
        {refs.slice(0, VISIBLE_REFS).map((ref) => (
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
        {hiddenRefs > 0 && <span className="graph-node-more">+{hiddenRefs}</span>}
        {detailCount > 0 && (
          <span className="graph-node-more" title={`${detailCount} 行详情`}>
            详情 +{detailCount}
          </span>
        )}
        <span className="graph-node-id" translate="no">
          {node.id}
        </span>
      </footer>

      {liveRunning && <span className="graph-node-live" aria-hidden="true" />}
      {suspended && <span className="graph-node-suspended-dot" aria-hidden="true" />}
      <span className="visually-hidden" role="status">
        {liveRunning ? "进行中" : suspended ? "已挂起" : copied ? "节点内容已复制到剪贴板" : ""}
      </span>
      <Handle type="source" position={Position.Right} className="flow-handle-hidden" />
    </div>
  );
}
