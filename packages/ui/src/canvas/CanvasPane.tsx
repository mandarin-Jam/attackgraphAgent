import type { LayoutResult } from "@attackgraph/layout";
import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import {
  type GraphProjection,
  NODE_STATUSES,
  NODE_TYPES,
  type NodeStatus,
  type NodeType,
} from "@attackgraph/shared";
import {
  Background,
  Controls,
  MiniMap,
  type Node,
  ReactFlow,
  type ReactFlowInstance,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GraphNodeView } from "./GraphNode.js";
import {
  buildFlowGraph,
  type CanvasFilters,
  EMPTY_FILTERS,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  filtersActive,
} from "./model.js";
import { RoutedEdge } from "./RoutedEdge.js";

/** UI-4: read-only React Flow canvas with status/type filters and text search. */

export interface CanvasApi {
  graph(taskId: string, chain: string): Promise<GraphProjection>;
  layout(taskId: string, chain: string): Promise<LayoutResult>;
}

export const NODE_TYPES_MAP = { graphNode: GraphNodeView };
export const EDGE_TYPES_MAP = { routedEdge: RoutedEdge };

export interface CanvasPaneProps {
  taskId: string;
  chain: string;
  revision: number;
  client: CanvasApi;
  onOpenRef?: (ref: string) => void;
  highlightNodeId?: string;
}

interface CanvasData {
  projection: GraphProjection;
  layout: LayoutResult;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function CanvasPane({
  taskId,
  chain,
  revision,
  client,
  onOpenRef,
  highlightNodeId,
}: CanvasPaneProps) {
  const [data, setData] = useState<CanvasData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<CanvasFilters>(EMPTY_FILTERS);
  const [reloadKey, setReloadKey] = useState(0);
  const activeRef = useRef(true);
  const flowInstanceRef = useRef<ReactFlowInstance<FlowNode, FlowEdge> | null>(null);
  const latestFlowRef = useRef<FlowGraph | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision and reloadKey intentionally retrigger the fetch
  useEffect(() => {
    activeRef.current = true;
    setLoading(true);
    void Promise.all([client.graph(taskId, chain), client.layout(taskId, chain)])
      .then(([projection, layout]) => {
        if (!activeRef.current) return;
        setData({ projection, layout });
        setError(null);
      })
      .catch((reason: unknown) => {
        if (activeRef.current) setError(messageOf(reason));
      })
      .finally(() => {
        if (activeRef.current) setLoading(false);
      });
    return () => {
      activeRef.current = false;
    };
  }, [client, taskId, chain, revision, reloadKey]);

  const flow = useMemo(() => {
    if (data === null) return null;
    const base = buildFlowGraph(data.projection, data.layout, filters);
    const next: FlowGraph = {
      ...base,
      nodes: base.nodes.map((flowNode) => {
        const highlighted = flowNode.id === highlightNodeId;
        return {
          ...flowNode,
          data: {
            ...flowNode.data,
            ...(onOpenRef === undefined ? {} : { onOpenRef }),
            highlighted,
            dimmed: flowNode.data.dimmed === true && !highlighted,
          },
        };
      }),
    };
    latestFlowRef.current = next;
    return next;
  }, [data, filters, onOpenRef, highlightNodeId]);

  useEffect(() => {
    if (highlightNodeId === undefined) return;
    const instance = flowInstanceRef.current;
    const target = latestFlowRef.current?.nodes.find((item) => item.id === highlightNodeId);
    if (instance === null || target === undefined) return;
    const timer = window.setTimeout(() => {
      void instance.setCenter(
        target.position.x + target.width / 2,
        target.position.y + target.height / 2,
        { zoom: 1.15, duration: 350 },
      );
    }, 30);
    return () => window.clearTimeout(timer);
  }, [highlightNodeId]);

  const filterActive = filtersActive(filters);
  const missingHighlight =
    flow !== null && highlightNodeId !== undefined
      ? !flow.nodes.some((item) => item.id === highlightNodeId)
      : false;

  const updateSearch = useCallback((search: string) => {
    setFilters((current) => ({ ...current, search }));
  }, []);

  const updateStatus = useCallback((status: NodeStatus | "all") => {
    setFilters((current) => ({ ...current, status }));
  }, []);

  const updateType = useCallback((type: NodeType | "all") => {
    setFilters((current) => ({ ...current, type }));
  }, []);

  return (
    <div className="canvas-pane-canvas">
      <div className="canvas-toolbar">
        <label className="canvas-control">
          <span>搜索</span>
          <input
            type="search"
            value={filters.search}
            placeholder="标题 / 明细 / ID"
            onChange={(event) => updateSearch(event.target.value)}
          />
        </label>
        <label className="canvas-control">
          <span>状态</span>
          <select
            value={filters.status}
            onChange={(event) =>
              updateStatus(
                event.target.value === "all" ? "all" : (event.target.value as NodeStatus),
              )
            }
          >
            <option value="all">全部</option>
            {NODE_STATUSES.map((status) => (
              <option value={status} key={status}>
                {STATUS_LABELS[status]}
              </option>
            ))}
          </select>
        </label>
        <label className="canvas-control">
          <span>类型</span>
          <select
            value={filters.type}
            onChange={(event) =>
              updateType(event.target.value === "all" ? "all" : (event.target.value as NodeType))
            }
          >
            <option value="all">全部</option>
            {NODE_TYPES.map((type) => (
              <option value={type} key={type}>
                {TYPE_ICONS[type]} {type.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
        {flow !== null && (
          <span className="canvas-count" role="status">
            {filterActive
              ? `高亮 ${flow.matchedNodes} / ${flow.totalNodes} 节点`
              : `${flow.totalNodes} 节点`}{" "}
            · {flow.edges.length} 条边
          </span>
        )}
        {(filters.search !== "" || filters.status !== "all" || filters.type !== "all") && (
          <button
            type="button"
            className="button button-small"
            onClick={() => setFilters(EMPTY_FILTERS)}
          >
            清除筛选
          </button>
        )}
      </div>

      {loading && data === null ? (
        <p className="empty-hint canvas-message" role="status">
          正在加载画布…
        </p>
      ) : error !== null ? (
        <div className="alert alert-error canvas-message" role="alert">
          {error}
          <button
            type="button"
            className="button button-small"
            onClick={() => setReloadKey((value) => value + 1)}
          >
            重试
          </button>
        </div>
      ) : flow === null ? null : (
        <>
          {missingHighlight && (
            <p className="empty-hint canvas-message" role="status">
              未找到引用节点 {highlightNodeId}（可能已归档）。
            </p>
          )}
          {filterActive && flow.matchedNodes === 0 && (
            <p className="empty-hint canvas-message" role="status">
              没有节点匹配当前筛选条件，全部节点已淡化显示。
            </p>
          )}
          {flow.totalNodes === 0 && (
            <p className="empty-hint canvas-message" role="status">
              该画布暂无可见节点。
            </p>
          )}
          <div className="canvas-flow">
            <ReactFlow
              nodes={flow.nodes}
              edges={flow.edges}
              nodeTypes={NODE_TYPES_MAP}
              edgeTypes={EDGE_TYPES_MAP}
              onInit={(instance) => {
                flowInstanceRef.current = instance;
              }}
              fitView
              fitViewOptions={{ padding: 0.15 }}
              minZoom={0.1}
              maxZoom={2}
              nodesDraggable={false}
              nodesConnectable={false}
              edgesFocusable={false}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={24} color="#222b36" />
              <Controls showInteractive={false} />
              <MiniMap
                pannable
                zoomable
                nodeColor={(node: Node) => {
                  const graphNode = node.data?.node as { status?: NodeStatus } | undefined;
                  return graphNode?.status === undefined
                    ? "#555566"
                    : STATUS_COLORS[graphNode.status];
                }}
              />
            </ReactFlow>
          </div>
        </>
      )}
    </div>
  );
}
