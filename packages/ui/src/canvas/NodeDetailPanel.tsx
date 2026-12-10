import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import type { GraphNode } from "@attackgraph/shared";
import { useEffect, useRef, useState } from "react";
import { NODE_TYPE_LABELS } from "./model.js";
import { nodePlainText } from "./refs.js";

export interface NodeDetailPanelProps {
  node: GraphNode;
  onClose: () => void;
  onOpenRef?: (ref: string) => void;
  onReference?: () => void;
}

/**
 * Fixed bottom-right panel: the card only shows a summary, so full detail
 * lines, refs and actions live here.
 */
export function NodeDetailPanel({ node, onClose, onOpenRef, onReference }: NodeDetailPanelProps) {
  const [copied, setCopied] = useState(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const color = STATUS_COLORS[node.status];

  // Move focus to the panel so keyboard users land on the opened detail.
  // The panel is keyed by node id, so this runs once per opened node; the ref
  // is stable, so an empty dependency list is exactly the desired behaviour.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(nodePlainText(node));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section className="node-detail" aria-label={`节点 ${node.id} 详情`}>
      <header className="node-detail-header" style={{ color }}>
        <span aria-hidden="true">{TYPE_ICONS[node.type]}</span>
        <span className="node-detail-type">{NODE_TYPE_LABELS[node.type]}</span>
        <span className="node-detail-status">{STATUS_LABELS[node.status]}</span>
        <button
          type="button"
          className="node-detail-close"
          aria-label="关闭节点详情"
          title="关闭（Esc）"
          onClick={onClose}
        >
          ✕
        </button>
      </header>

      <div className="node-detail-body">
        <h3 className="node-detail-title" style={{ color }} tabIndex={-1} ref={headingRef}>
          {node.title}
        </h3>

        {node.lines.length > 0 ? (
          <ul className="node-detail-lines">
            {node.lines.map((line, index) => {
              // biome-ignore lint/suspicious/noArrayIndexKey: detail lines are positional text
              return <li key={`${node.id}-detail-${index}`}>{line}</li>;
            })}
          </ul>
        ) : (
          <p className="node-detail-empty">该节点没有更多详情。</p>
        )}

        {node.refs.length > 0 && (
          <div className="node-detail-refs">
            {node.refs.map((ref) => (
              <button
                type="button"
                className="ref-chip"
                key={ref}
                title={`打开引用 ${ref}`}
                onClick={() => onOpenRef?.(ref)}
              >
                ↗ {ref}
              </button>
            ))}
          </div>
        )}
      </div>

      <footer className="node-detail-footer">
        <span className="node-detail-id" translate="no">
          {node.id}
        </span>
        <button type="button" className="button button-small" onClick={() => void copy()}>
          {copied ? "已复制" : "复制全文"}
        </button>
        {onReference !== undefined && (
          <button type="button" className="button button-small" onClick={onReference}>
            引用到对话
          </button>
        )}
      </footer>

      <span className="visually-hidden" role="status">
        {copied ? "节点内容已复制到剪贴板" : ""}
      </span>
    </section>
  );
}
