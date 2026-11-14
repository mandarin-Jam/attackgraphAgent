import type { LayoutResult } from "@attackgraph/layout";
import { STATUS_COLORS, STATUS_LABELS, TYPE_ICONS } from "@attackgraph/layout/theme";
import {
  type GraphNode,
  type GraphProjection,
  NODE_STATUSES,
  NODE_TYPES,
  type NodeStatus,
  type NodeType,
  type UserNodeAddInput,
  type UserNodeUpdateInput,
} from "@attackgraph/shared";
import {
  Background,
  type Connection,
  Controls,
  type IsValidConnection,
  MiniMap,
  type Node,
  ReactFlow,
  type ReactFlowInstance,
} from "@xyflow/react";
import {
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { GraphNodeView } from "./GraphNode.js";
import {
  buildFlowGraph,
  type CanvasFilters,
  EMPTY_FILTERS,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  type FlowReferenceEdge,
  filtersActive,
  type GraphNodeData,
} from "./model.js";
import { ReferenceEdge } from "./ReferenceEdge.js";
import { RoutedEdge } from "./RoutedEdge.js";

/** UI-4: canvas with filters, operator annotations, and inline note editing. */

export interface CanvasApi {
  graph(taskId: string, chain: string): Promise<GraphProjection>;
  layout(taskId: string, chain: string): Promise<LayoutResult>;
}

export const NODE_TYPES_MAP = { graphNode: GraphNodeView };
export const EDGE_TYPES_MAP = { routedEdge: RoutedEdge, referenceEdge: ReferenceEdge };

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

type EditorTarget = { kind: "create"; anchorId: string } | { kind: "edit"; nodeId: string };

interface Draft {
  lines: string;
  refs: string[];
}

interface ContextMenuState {
  nodeId: string;
  x: number;
  y: number;
}

const DRAFT_ID = "__note_draft__";
const EMPTY_DRAFT: Draft = { lines: "", refs: [] };
const NOTE_CARD_WIDTH = 300;
const NOTE_CARD_HEIGHT = 220;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function splitEntries(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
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
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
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

  const focusNode = useCallback((nodeId: string) => {
    const instance = flowInstanceRef.current;
    const target = latestFlowRef.current?.nodes.find((item) => item.id === nodeId);
    if (instance === null || target === undefined) return;
    void instance.setCenter(
      target.position.x + target.width / 2,
      target.position.y + target.height / 2,
      { zoom: 1.15, duration: 350 },
    );
  }, []);

  const cancelEditor = useCallback(() => {
    setEditor(null);
    setDraft(EMPTY_DRAFT);
    setEditorError(null);
    setSaving(false);
  }, []);

  /** Place a new note just right of the node it is bound to. */
  const positionNearAnchor = useCallback((anchorId: string) => {
    const anchor = latestFlowRef.current?.nodes.find((item) => item.id === anchorId);
    if (anchor === undefined) return undefined;
    return { x: anchor.position.x + anchor.width + 64, y: anchor.position.y };
  }, []);

  const saveDraft = useCallback(() => {
    if (nodeApi === undefined || editor === null || saving) return;
    const lines = splitEntries(draft.lines);
    if (lines.length === 0) {
      setEditorError("内容不能为空");
      return;
    }
    setSaving(true);
    setEditorError(null);
    const request =
      editor.kind === "create"
        ? nodeApi
            .create({ anchor: editor.anchorId, lines, refs: draft.refs })
            .then(async (result) => {
              const position = positionNearAnchor(editor.anchorId);
              if (position !== undefined) {
                setPositionOverrides((current) => ({ ...current, [result.node.id]: position }));
                await nodeApi.move(result.node.id, position).catch(() => undefined);
              }
              return result;
            })
        : nodeApi.update(editor.nodeId, { lines, refs: draft.refs });
    void request
      .then(() => {
        setEditor(null);
        setDraft(EMPTY_DRAFT);
        setReloadKey((value) => value + 1);
      })
      .catch((reason: unknown) => setEditorError(messageOf(reason)))
      .finally(() => setSaving(false));
  }, [draft, editor, nodeApi, positionNearAnchor, saving]);

  const openCreate = useCallback(
    (anchorId: string) => {
      if (nodeApi === undefined || editor !== null) return;
      setEditor({ kind: "create", anchorId });
      setDraft(EMPTY_DRAFT);
      setEditorError(null);
      setMenu(null);
    },
    [editor, nodeApi],
  );

  const openEdit = useCallback(
    (node: GraphNode) => {
      if (nodeApi === undefined || node.type !== "note" || editor !== null) return;
      setEditor({ kind: "edit", nodeId: node.id });
      setDraft({ lines: node.lines.join("\n"), refs: [...node.refs] });
      setEditorError(null);
      setMenu(null);
    },
    [editor, nodeApi],
  );

  const editingSourceId =
    editor === null ? null : editor.kind === "edit" ? editor.nodeId : DRAFT_ID;

  const flow = useMemo(() => {
    if (data === null) return null;
    const base = buildFlowGraph(data.projection, data.layout, filters);
    const connectable = editor !== null && nodeApi !== undefined;
    const editorData =
      editor === null
        ? undefined
        : {
            lines: draft.lines,
            refs: draft.refs,
            saving,
            error: editorError,
            onChangeLines: (lines: string) => setDraft((current) => ({ ...current, lines })),
            onSave: saveDraft,
            onCancel: cancelEditor,
            onRemoveRef: (ref: string) =>
              setDraft((current) => ({
                ...current,
                refs: current.refs.filter((item) => item !== ref),
              })),
          };

    const nodes: FlowNode[] = base.nodes.map((flowNode) => {
      const highlighted = flowNode.id === highlightNodeId;
      const override = positionOverrides[flowNode.id];
      const editing = editor !== null && editor.kind === "edit" && editor.nodeId === flowNode.id;
      return {
        ...flowNode,
        position: override ?? flowNode.position,
        connectable,
        data: {
          ...flowNode.data,
          ...(onOpenRef === undefined ? {} : { onOpenRef }),
          onFocusNode: focusNode,
          ...(flowNode.data.node.type === "note"
            ? { onEdit: () => openEdit(flowNode.data.node) }
            : {}),
          highlighted,
          dimmed: flowNode.data.dimmed === true && !highlighted,
          connectable,
          ...(editing && editorData !== undefined ? { editing: editorData } : {}),
        },
      };
    });

    if (editor?.kind === "create") {
      const anchorFlow = nodes.find((item) => item.id === editor.anchorId);
      const draftNode: FlowNode = {
        id: DRAFT_ID,
        type: "graphNode",
        position: {
          x: (anchorFlow?.position.x ?? 0) + (anchorFlow?.width ?? 180) + 64,
          y: anchorFlow?.position.y ?? 0,
        },
        width: NOTE_CARD_WIDTH,
        height: NOTE_CARD_HEIGHT,
        draggable: false,
        selectable: true,
        connectable: true,
        data: {
          node: {
            id: DRAFT_ID,
            type: "note",
            status: "ready",
            title: "",
            lines: [],
            refs: [],
            anchor: editor.anchorId,
            significance: null,
            archived: false,
          },
          onFocusNode: focusNode,
          connectable: true,
          ...(editorData === undefined ? {} : { editing: editorData }),
        },
      };
      nodes.push(draftNode);
    }

    const visibleIds = new Set(nodes.map((item) => item.id));
    const dimmedById = new Map(nodes.map((item) => [item.id, item.data.dimmed === true]));
    const bindingEdges: FlowReferenceEdge[] = [];
    const referenceEdges: FlowReferenceEdge[] = [];
    const addReference = (source: string, target: string, isDraft: boolean): void => {
      if (source === target || !visibleIds.has(target)) return;
      referenceEdges.push({
        id: `reference:${source}->${target}:${isDraft ? "draft" : "saved"}`,
        type: "referenceEdge",
        source,
        target,
        selectable: true,
        data: {
          kind: "reference",
          noteId: source,
          targetId: target,
          draft: isDraft,
          dimmed: dimmedById.get(source) === true || dimmedById.get(target) === true,
        },
      });
    };

    for (const flowNode of nodes) {
      const graphNode = flowNode.data.node;
      if (graphNode.type !== "note" || graphNode.anchor === undefined) continue;
      if (!visibleIds.has(graphNode.anchor)) continue;
      bindingEdges.push({
        id: `binding:${graphNode.anchor}->${graphNode.id}`,
        type: "referenceEdge",
        source: graphNode.anchor,
        target: graphNode.id,
        selectable: false,
        data: {
          kind: "binding",
          noteId: graphNode.id,
          targetId: graphNode.anchor,
          draft: graphNode.id === DRAFT_ID,
          dimmed:
            dimmedById.get(graphNode.anchor) === true || dimmedById.get(graphNode.id) === true,
        },
      });
    }

    for (const flowNode of base.nodes) {
      const graphNode = flowNode.data.node;
      if (graphNode.type !== "note") continue;
      if (editor?.kind === "edit" && editor.nodeId === graphNode.id) continue;
      for (const ref of graphNode.refs) addReference(graphNode.id, ref, false);
    }
    if (editingSourceId !== null) {
      for (const ref of draft.refs) addReference(editingSourceId, ref, true);
    }

    const next: FlowGraph = {
      ...base,
      nodes,
      edges: [...base.edges, ...bindingEdges, ...referenceEdges],
    };
    latestFlowRef.current = next;
    return next;
  }, [
    data,
    filters,
    onOpenRef,
    highlightNodeId,
    positionOverrides,
    editor,
    draft,
    saving,
    editorError,
    saveDraft,
    cancelEditor,
    openEdit,
    focusNode,
    editingSourceId,
    nodeApi,
  ]);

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

  /** Add or remove a reference while editing by clicking a target node. */
  const toggleDraftRef = useCallback(
    (targetId: string) => {
      if (editor === null || editingSourceId === null) return;
      const source = latestFlowRef.current?.nodes.find((item) => item.id === editingSourceId);
      if (targetId === editingSourceId || targetId === DRAFT_ID) return;
      if (targetId === source?.data.node.anchor) return;
      setDraft((current) => ({
        ...current,
        refs: current.refs.includes(targetId)
          ? current.refs.filter((item) => item !== targetId)
          : [...current.refs, targetId],
      }));
    },
    [editor, editingSourceId],
  );

  const handleNodeClick = useCallback(
    (_event: ReactMouseEvent, node: Node) => {
      const graphNode = (node.data as GraphNodeData | undefined)?.node;
      if (graphNode === undefined) return;
      if (editor !== null) {
        toggleDraftRef(graphNode.id);
        return;
      }
      openEdit(graphNode);
    },
    [editor, openEdit, toggleDraftRef],
  );

  const handleNodeContextMenu = useCallback(
    (event: ReactMouseEvent, node: Node) => {
      event.preventDefault();
      if (nodeApi === undefined || editor !== null) return;
      setMenu({ nodeId: node.id, x: event.clientX, y: event.clientY });
    },
    [editor, nodeApi],
  );

  const handleNodeDragStop = useCallback(
    (_event: unknown, node: Node) => {
      if (nodeApi === undefined) return;
      const graphNode = (node.data as GraphNodeData | undefined)?.node;
      if (graphNode?.type !== "note" || graphNode.id === DRAFT_ID) return;
      const position = { x: node.position.x, y: node.position.y };
      setPositionOverrides((current) => ({ ...current, [node.id]: position }));
      void nodeApi.move(node.id, position).catch((reason: unknown) => {
        setError(`位置保存失败：${messageOf(reason)}`);
      });
    },
    [nodeApi],
  );

  const handleConnect = useCallback(
    (connection: Connection) => {
      if (editor === null || editingSourceId === null) return;
      const target = connection.target;
      if (connection.source !== editingSourceId || target === null) return;
      if (target === editingSourceId) return;
      const anchorId = latestFlowRef.current?.nodes.find((item) => item.id === editingSourceId)
        ?.data.node.anchor;
      if (target === anchorId) return;
      setDraft((current) =>
        current.refs.includes(target) ? current : { ...current, refs: [...current.refs, target] },
      );
    },
    [editingSourceId, editor],
  );

  const isValidConnection: IsValidConnection<FlowEdge> = useCallback(
    (connection) => {
      if (editor === null || editingSourceId === null) return false;
      const target = connection.target;
      if (connection.source !== editingSourceId || target === null) return false;
      if (target === editingSourceId || target === DRAFT_ID) return false;
      const nodes = latestFlowRef.current?.nodes ?? [];
      if (!nodes.some((item) => item.id === target)) return false;
      const anchorId = nodes.find((item) => item.id === editingSourceId)?.data.node.anchor;
      return target !== anchorId;
    },
    [editor, editingSourceId],
  );

  const handleEdgeClick = useCallback(
    (_event: ReactMouseEvent, edge: FlowEdge) => {
      if (editor === null || editingSourceId === null) return;
      if (edge.type !== "referenceEdge" || edge.data.kind !== "reference") return;
      if (edge.source !== editingSourceId) return;
      setDraft((current) => ({
        ...current,
        refs: current.refs.filter((item) => item !== edge.target),
      }));
    },
    [editor, editingSourceId],
  );

  const menuNode =
    menu === null
      ? null
      : (latestFlowRef.current?.nodes.find((item) => item.id === menu.nodeId)?.data.node ?? null);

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
        {nodeApi !== undefined && <span className="canvas-hint">右键节点新增用户注释</span>}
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
              onNodeClick={handleNodeClick}
              onNodeContextMenu={handleNodeContextMenu}
              onNodeDragStop={handleNodeDragStop}
              onPaneClick={() => setMenu(null)}
              onConnect={handleConnect}
              isValidConnection={isValidConnection}
              onEdgeClick={handleEdgeClick}
              nodesConnectable={editor !== null && nodeApi !== undefined}
              edgesFocusable={editor !== null}
              deleteKeyCode={null}
              fitView
              fitViewOptions={{ padding: 0.15 }}
              minZoom={0.1}
              maxZoom={2}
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

      {menu !== null && menuNode !== null && (
        <div
          className="canvas-context-menu"
          style={{ left: menu.x, top: menu.y }}
          role="menu"
          onMouseLeave={() => setMenu(null)}
        >
          <button type="button" role="menuitem" onClick={() => openCreate(menu.nodeId)}>
            新增用户节点
          </button>
          {menuNode.type === "note" && (
            <button type="button" role="menuitem" onClick={() => openEdit(menuNode)}>
              编辑注释
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              focusNode(menu.nodeId);
              setMenu(null);
            }}
          >
            聚焦节点
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void navigator.clipboard.writeText(menu.nodeId);
              setMenu(null);
            }}
          >
            复制节点 ID
          </button>
          {menuNode.type !== "note" && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setFilters((current) => ({ ...current, type: menuNode.type }));
                setMenu(null);
              }}
            >
              按此类型筛选
            </button>
          )}
        </div>
      )}
    </div>
  );
}
