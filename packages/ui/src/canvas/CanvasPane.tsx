import type { LayoutResult } from "@attackgraph/layout";
import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import {
  type GraphNode,
  type GraphProjection,
  NODE_STATUSES,
  NODE_TYPES,
  type NodeStatus,
  type NodeType,
  USER_NODE_STATUSES,
  USER_NODE_TYPES,
  type UserNodeAddInput,
  type UserNodeStatus,
  type UserNodeType,
  type UserNodeUpdateInput,
} from "@attackgraph/shared";
import {
  Background,
  Controls,
  MiniMap,
  type Node,
  ReactFlow,
  type ReactFlowInstance,
} from "@xyflow/react";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GraphNodeView } from "./GraphNode.js";
import {
  buildFlowGraph,
  type CanvasFilters,
  EMPTY_FILTERS,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  filtersActive,
  type GraphNodeData,
} from "./model.js";
import { RoutedEdge } from "./RoutedEdge.js";

/** UI-4: read-only React Flow canvas with status/type filters and text search. */

export interface CanvasApi {
  graph(taskId: string, chain: string): Promise<GraphProjection>;
  layout(taskId: string, chain: string): Promise<LayoutResult>;
}

export const NODE_TYPES_MAP = { graphNode: GraphNodeView };
export const EDGE_TYPES_MAP = { routedEdge: RoutedEdge };

/** Optional operator-node mutations; omitted for read-only panes. */
export interface CanvasNodeApi {
  create(input: UserNodeAddInput): Promise<{ revision: number; node: GraphNode }>;
  update(
    nodeId: string,
    input: UserNodeUpdateInput,
  ): Promise<{ revision: number; node: GraphNode }>;
  move(nodeId: string, position: { x: number; y: number }): Promise<unknown>;
}

export interface CanvasPaneProps {
  taskId: string;
  chain: string;
  revision: number;
  client: CanvasApi;
  nodeApi?: CanvasNodeApi;
  onOpenRef?: (ref: string) => void;
  highlightNodeId?: string;
}

interface CanvasData {
  projection: GraphProjection;
  layout: LayoutResult;
}

type EditorTarget = { kind: "create" } | { kind: "edit"; nodeId: string };

interface EditorForm {
  type: UserNodeType;
  status: UserNodeStatus;
  title: string;
  lines: string;
  refs: string;
}

const EMPTY_FORM: EditorForm = {
  type: "observation",
  status: "ready",
  title: "",
  lines: "",
  refs: "",
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function splitEntries(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function formFromNode(node: GraphNode): EditorForm {
  return {
    type: node.type as UserNodeType,
    status: node.status as UserNodeStatus,
    title: node.title,
    lines: node.lines.join("\n"),
    refs: node.refs.join("\n"),
  };
}

export function CanvasPane({
  taskId,
  chain,
  revision,
  client,
  nodeApi,
  onOpenRef,
  highlightNodeId,
}: CanvasPaneProps) {
  const [data, setData] = useState<CanvasData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<CanvasFilters>(EMPTY_FILTERS);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [form, setForm] = useState<EditorForm>(EMPTY_FORM);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [positionOverrides, setPositionOverrides] = useState<
    Record<string, { x: number; y: number }>
  >({});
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
        const override = positionOverrides[flowNode.id];
        return {
          ...flowNode,
          position: override ?? flowNode.position,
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
  }, [data, filters, onOpenRef, highlightNodeId, positionOverrides]);

  const editedNode =
    editor?.kind === "edit"
      ? (flow?.nodes.find((item) => item.id === editor.nodeId)?.data.node ?? null)
      : null;
  const editorType = editor?.kind === "create" ? form.type : editedNode?.type;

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

  const openCreate = useCallback(() => {
    setEditor({ kind: "create" });
    setForm(EMPTY_FORM);
    setEditorError(null);
  }, []);

  const openEdit = useCallback((node: GraphNode) => {
    if (node.origin !== "user") return;
    setEditor({ kind: "edit", nodeId: node.id });
    setForm(formFromNode(node));
    setEditorError(null);
  }, []);

  const submitEditor = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (nodeApi === undefined || editor === null) return;
      const title = form.title.trim();
      if (title.length === 0) {
        setEditorError("标题不能为空");
        return;
      }
      const lines = splitEntries(form.lines);
      setSaving(true);
      setEditorError(null);
      try {
        if (editor.kind === "create") {
          const input: UserNodeAddInput = {
            type: form.type,
            status: form.status,
            title,
            lines,
            ...(form.type === "communication" ? { refs: splitEntries(form.refs) } : {}),
          };
          await nodeApi.create(input);
        } else {
          if (editedNode === null) {
            throw new Error(`节点 ${editor.nodeId} 已不存在`);
          }
          const input: UserNodeUpdateInput = {
            title,
            status: form.status,
            lines,
            ...(editedNode.type === "communication" ? { refs: splitEntries(form.refs) } : {}),
          };
          await nodeApi.update(editor.nodeId, input);
        }
        setEditor(null);
        setReloadKey((value) => value + 1);
      } catch (reason) {
        setEditorError(messageOf(reason));
      } finally {
        setSaving(false);
      }
    },
    [editor, editedNode, form, nodeApi],
  );

  const handleNodeClick = useCallback(
    (_event: unknown, node: Node) => {
      const graphNode = (node.data as GraphNodeData | undefined)?.node;
      if (graphNode !== undefined) openEdit(graphNode);
    },
    [openEdit],
  );

  const handleNodeDragStop = useCallback(
    (_event: unknown, node: Node) => {
      if (nodeApi === undefined) return;
      const graphNode = (node.data as GraphNodeData | undefined)?.node;
      if (graphNode?.origin !== "user") return;
      const position = { x: node.position.x, y: node.position.y };
      setPositionOverrides((current) => ({ ...current, [node.id]: position }));
      void nodeApi.move(node.id, position).catch((reason: unknown) => {
        setEditorError(`位置保存失败：${messageOf(reason)}`);
      });
    },
    [nodeApi],
  );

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
        {nodeApi !== undefined && (
          <button type="button" className="button button-small" onClick={openCreate}>
            + 添加注释
          </button>
        )}
      </div>

      {editor !== null && nodeApi !== undefined && (
        <form className="canvas-editor" onSubmit={(event) => void submitEditor(event)}>
          <div className="canvas-editor-heading">
            <strong>{editor.kind === "create" ? "添加注释节点" : `编辑 ${editor.nodeId}`}</strong>
            <button type="button" className="button button-small" onClick={() => setEditor(null)}>
              取消
            </button>
          </div>
          <div className="canvas-editor-fields">
            {editor.kind === "create" ? (
              <label className="canvas-control">
                <span>类型</span>
                <select
                  value={form.type}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      type: event.target.value as UserNodeType,
                    }))
                  }
                >
                  {USER_NODE_TYPES.map((type) => (
                    <option value={type} key={type}>
                      {TYPE_ICONS[type]} {type.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="canvas-editor-static">
                类型 {editedNode?.type.toUpperCase() ?? "UNKNOWN"}
              </span>
            )}
            <label className="canvas-control">
              <span>状态</span>
              <select
                value={form.status}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    status: event.target.value as UserNodeStatus,
                  }))
                }
              >
                {USER_NODE_STATUSES.map((status) => (
                  <option value={status} key={status}>
                    {STATUS_LABELS[status]}
                  </option>
                ))}
              </select>
            </label>
            <label className="canvas-control canvas-editor-title">
              <span>标题</span>
              <input
                type="text"
                value={form.title}
                maxLength={256}
                onChange={(event) =>
                  setForm((current) => ({ ...current, title: event.target.value }))
                }
              />
            </label>
          </div>
          <label className="canvas-control">
            <span>明细（每行一条）</span>
            <textarea
              rows={4}
              value={form.lines}
              onChange={(event) =>
                setForm((current) => ({ ...current, lines: event.target.value }))
              }
            />
          </label>
          {editorType === "communication" && (
            <label className="canvas-control">
              <span>引用（每行一个 `chain` 或 `chain/node`）</span>
              <textarea
                rows={2}
                value={form.refs}
                onChange={(event) =>
                  setForm((current) => ({ ...current, refs: event.target.value }))
                }
              />
            </label>
          )}
          {editorError !== null && (
            <p className="alert alert-error canvas-editor-error" role="alert">
              {editorError}
            </p>
          )}
          <div className="canvas-editor-actions">
            <button type="submit" className="button button-small" disabled={saving}>
              {saving ? "保存中…" : "保存"}
            </button>
          </div>
        </form>
      )}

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
              onNodeClick={handleNodeClick}
              onNodeDragStop={handleNodeDragStop}
              fitView
              fitViewOptions={{ padding: 0.15 }}
              minZoom={0.1}
              maxZoom={2}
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
