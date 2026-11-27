import type { LayoutResult } from "@attackgraph/layout";
import { STATUS_COLORS, TYPE_ICONS } from "@attackgraph/layout/theme";
import {
  type GraphNode,
  type GraphProjection,
  NODE_TYPES,
  type NodeStatus,
  type NodeType,
  type UserNodeAddInput,
} from "@attackgraph/shared";
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  type ReactFlowInstance,
  type Node as XYNode,
} from "@xyflow/react";
import {
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { NoteDiscussionApi } from "../api/client.js";
import { BindingEdge } from "./BindingEdge.js";
import { GraphNodeView } from "./GraphNode.js";
import {
  buildFlowGraph,
  type CanvasFilters,
  EMPTY_FILTERS,
  type FlowBindingEdge,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  filtersActive,
  NODE_TYPE_LABELS,
} from "./model.js";
import { NoteDiscussionModal } from "./NoteDiscussionModal.js";
import { NoteModal } from "./NoteModal.js";
import { RoutedEdge } from "./RoutedEdge.js";
import type { RefSource } from "./refs.js";

/** UI-4: read-only canvas with filters and modal-driven operator annotations. */

export interface CanvasApi {
  graph(taskId: string, chain: string): Promise<GraphProjection>;
  layout(taskId: string, chain: string): Promise<LayoutResult>;
}

export const NODE_TYPES_MAP = { graphNode: GraphNodeView };
export const EDGE_TYPES_MAP = { routedEdge: RoutedEdge, bindingEdge: BindingEdge };

/** Optional operator-node mutations; omitted for read-only panes. */
export interface CanvasNodeApi {
  create(input: UserNodeAddInput): Promise<{ revision: number; node: GraphNode }>;
}

export interface CanvasPaneProps {
  taskId: string;
  chain: string;
  /** Agent/canvas title, surfaced in the toolbar while fullscreen hides the tabs. */
  title?: string;
  revision: number;
  client: CanvasApi;
  nodeApi?: CanvasNodeApi;
  /** Auto-opened after a note is saved; omitting it keeps the canvas read-only. */
  discussionApi?: NoteDiscussionApi;
  onOpenRef?: (ref: string, source: RefSource) => void;
  highlightNodeId?: string;
}

interface CanvasData {
  projection: GraphProjection;
  layout: LayoutResult;
}

interface AnnotationTarget {
  anchorId: string;
  anchorTitle: string;
}

interface ContextMenuState {
  nodeId: string;
  x: number;
  y: number;
}

const MENU_WIDTH = 200;
const MENU_HEIGHT = 190;
const MENU_MARGIN = 8;
const NOTES_VISIBLE_KEY = "attackgraph.canvas.notesVisible";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readNotesVisible(): boolean {
  try {
    return globalThis.localStorage?.getItem(NOTES_VISIBLE_KEY) !== "0";
  } catch {
    return true;
  }
}

function writeNotesVisible(visible: boolean): void {
  try {
    globalThis.localStorage?.setItem(NOTES_VISIBLE_KEY, visible ? "1" : "0");
  } catch {
    // Private mode or disabled storage: the toggle still works for this session.
  }
}

function clampMenu(x: number, y: number): { x: number; y: number } {
  return {
    x: Math.max(MENU_MARGIN, Math.min(x, window.innerWidth - MENU_WIDTH - MENU_MARGIN)),
    y: Math.max(MENU_MARGIN, Math.min(y, window.innerHeight - MENU_HEIGHT - MENU_MARGIN)),
  };
}

export function CanvasPane({
  taskId,
  chain,
  title,
  revision,
  client,
  nodeApi,
  discussionApi,
  onOpenRef,
  highlightNodeId,
}: CanvasPaneProps) {
  const [data, setData] = useState<CanvasData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<CanvasFilters>(EMPTY_FILTERS);
  const [showNotes, setShowNotes] = useState(readNotesVisible);
  const [annotation, setAnnotation] = useState<AnnotationTarget | null>(null);
  const [annotationError, setAnnotationError] = useState<string | null>(null);
  const [annotationSaving, setAnnotationSaving] = useState(false);
  const [discussion, setDiscussion] = useState<{
    noteId: string;
    noteLines: string[];
  } | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [liveMessage, setLiveMessage] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const activeRef = useRef(true);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const flowInstanceRef = useRef<ReactFlowInstance<FlowNode, FlowEdge> | null>(null);
  const latestFlowRef = useRef<FlowGraph | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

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

  const toggleFullscreen = useCallback(() => {
    const container = containerRef.current;
    if (container === null) return;
    if (document.fullscreenElement === container) {
      void document.exitFullscreen().catch((reason: unknown) => {
        setLiveMessage(`退出全屏失败：${messageOf(reason)}`);
      });
      return;
    }
    if (container.requestFullscreen === undefined) {
      setLiveMessage("当前浏览器不支持全屏显示");
      return;
    }
    void container.requestFullscreen().catch((reason: unknown) => {
      setLiveMessage(`无法进入全屏：${messageOf(reason)}`);
    });
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const onChange = (): void => setFullscreen(document.fullscreenElement === container);
    document.addEventListener("fullscreenchange", onChange);
    onChange();
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (document.fullscreenElement === container) void document.exitFullscreen().catch(() => {});
    };
  }, []);

  // Alt+F toggles canvas fullscreen; never intercept typing in form controls.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || !event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.shiftKey || event.key.toLowerCase() !== "f") return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        if (target.isContentEditable) return;
        if (target.matches("input, textarea, select")) return;
      }
      event.preventDefault();
      toggleFullscreen();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleFullscreen]);

  const updateNotesVisible = useCallback((visible: boolean) => {
    setShowNotes(visible);
    writeNotesVisible(visible);
  }, []);

  const closeAnnotation = useCallback(() => {
    if (annotationSaving) return;
    setAnnotation(null);
    setAnnotationError(null);
  }, [annotationSaving]);

  const saveAnnotation = useCallback(
    (lines: string[]) => {
      if (nodeApi === undefined || annotation === null || annotationSaving) return;
      setAnnotationSaving(true);
      setAnnotationError(null);
      // The server stores the note; the next fetch re-runs layout, which
      // places the note in a deterministic slot around its anchor.
      void nodeApi
        .create({ anchor: annotation.anchorId, lines })
        .then(({ node }) => {
          setAnnotation(null);
          updateNotesVisible(true);
          setLiveMessage("用户注释已保存，已加入自动布局。");
          setReloadKey((value) => value + 1);
          // The popup is read-only: it never writes back to the canvas.
          if (discussionApi !== undefined) {
            setDiscussion({ noteId: node.id, noteLines: [...node.lines] });
          }
        })
        .catch((reason: unknown) => setAnnotationError(messageOf(reason)))
        .finally(() => setAnnotationSaving(false));
    },
    [annotation, annotationSaving, discussionApi, nodeApi, updateNotesVisible],
  );

  const openCreate = useCallback(
    (anchorId: string) => {
      if (nodeApi === undefined || annotation !== null) return;
      const node = data?.projection.nodes.find((item) => item.id === anchorId);
      setAnnotation({ anchorId, anchorTitle: node?.title ?? "" });
      setAnnotationError(null);
      setMenu(null);
    },
    [annotation, data, nodeApi],
  );

  const flow = useMemo(() => {
    if (data === null) return null;
    const base = buildFlowGraph(data.projection, data.layout, filters, {
      includeNotes: showNotes,
    });

    const nodes: FlowNode[] = base.nodes.map((flowNode) => {
      const highlighted = flowNode.id === highlightNodeId;
      return {
        ...flowNode,
        data: {
          ...flowNode.data,
          ...(onOpenRef === undefined
            ? {}
            : {
                onOpenRef: (ref: string) => onOpenRef(ref, { chain, nodeId: flowNode.id }),
              }),
          ...(nodeApi === undefined ? {} : { onAnnotate: openCreate }),
          onFocusNode: focusNode,
          highlighted,
          dimmed: flowNode.data.dimmed === true && !highlighted,
        },
      };
    });

    const visibleIds = new Set(nodes.map((item) => item.id));
    const dimmedById = new Map(nodes.map((item) => [item.id, item.data.dimmed === true]));
    const sectionsByEdge = new Map(
      data.layout.edges.map((route) => [`${route.from}\u0000${route.to}`, route.sections]),
    );
    const bindingEdges: FlowBindingEdge[] = [];

    for (const flowNode of nodes) {
      const graphNode = flowNode.data.node;
      if (graphNode.type !== "note" || graphNode.anchor === undefined) continue;
      if (!visibleIds.has(graphNode.anchor)) continue;
      bindingEdges.push({
        id: `binding:${graphNode.anchor}->${graphNode.id}`,
        type: "bindingEdge",
        source: graphNode.anchor,
        target: graphNode.id,
        selectable: false,
        data: {
          noteId: graphNode.id,
          anchorId: graphNode.anchor,
          sections: sectionsByEdge.get(`${graphNode.anchor}\u0000${graphNode.id}`) ?? [],
          dimmed:
            dimmedById.get(graphNode.anchor) === true || dimmedById.get(graphNode.id) === true,
        },
      });
    }

    // Edges convey direction only: an arrowhead, never a text label.
    const routedEdges = base.edges.map((edge) =>
      edge.type === "routedEdge"
        ? {
            ...edge,
            markerEnd: { type: MarkerType.ArrowClosed, color: STATUS_COLORS[edge.data.edge.kind] },
          }
        : edge,
    );
    const next: FlowGraph = {
      ...base,
      nodes,
      edges: [...routedEdges, ...bindingEdges],
    };
    latestFlowRef.current = next;
    return next;
  }, [data, filters, onOpenRef, highlightNodeId, focusNode, nodeApi, openCreate, chain, showNotes]);

  useEffect(() => {
    if (highlightNodeId === undefined || data === null) return;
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
  }, [highlightNodeId, data]);

  // Menus are keyboard operable: focus enters on open, arrows cycle, Escape closes.
  useEffect(() => {
    if (menu === null) return;
    const container = menuRef.current;
    const items = (): HTMLButtonElement[] =>
      Array.from(container?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    items()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenu(null);
        return;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        const all = items();
        (event.key === "Home" ? all[0] : all[all.length - 1])?.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const all = items();
      if (all.length === 0) return;
      const index = all.indexOf(document.activeElement as HTMLButtonElement);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      all[(index + delta + all.length) % all.length]?.focus();
    };

    const onPointerDown = (event: PointerEvent): void => {
      if (container !== null && !container.contains(event.target as Node)) setMenu(null);
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menu]);

  const filterActive = filtersActive(filters);
  const missingHighlight =
    flow !== null && highlightNodeId !== undefined
      ? !flow.nodes.some((item) => item.id === highlightNodeId)
      : false;

  const updateType = useCallback((type: NodeType | "all") => {
    setFilters((current) => ({ ...current, type }));
  }, []);

  const handleNodeContextMenu = useCallback(
    (event: ReactMouseEvent, node: XYNode) => {
      event.preventDefault();
      if (nodeApi === undefined || annotation !== null) return;
      const point = clampMenu(event.clientX, event.clientY);
      setMenu({ nodeId: node.id, ...point });
    },
    [annotation, nodeApi],
  );

  const menuNode =
    menu === null
      ? null
      : (latestFlowRef.current?.nodes.find((item) => item.id === menu.nodeId)?.data.node ?? null);

  return (
    <div className="canvas-pane-canvas" ref={containerRef}>
      <div className="canvas-toolbar">
        {fullscreen && title !== undefined && title !== "" && (
          <span className="canvas-fullscreen-title" title={title}>
            {title}
          </span>
        )}
        <label className="canvas-control">
          <span>类型</span>
          <select
            name="node-type-filter"
            value={filters.type}
            onChange={(event) =>
              updateType(event.target.value === "all" ? "all" : (event.target.value as NodeType))
            }
          >
            <option value="all">全部</option>
            {NODE_TYPES.map((type) => (
              <option value={type} key={type}>
                {TYPE_ICONS[type]} {NODE_TYPE_LABELS[type]}
              </option>
            ))}
          </select>
        </label>
        {filterActive && (
          <button
            type="button"
            className="button button-small"
            onClick={() => setFilters(EMPTY_FILTERS)}
          >
            清除筛选
          </button>
        )}
        <div className="canvas-toolbar-actions">
          <button
            type="button"
            className="button button-small"
            aria-pressed={!showNotes}
            title={showNotes ? "隐藏全部注释节点" : "显示全部注释节点"}
            onClick={() => {
              updateNotesVisible(!showNotes);
              setLiveMessage(showNotes ? "已隐藏注释节点。" : "已显示注释节点。");
            }}
          >
            <span aria-hidden="true">{showNotes ? "◉" : "○"}</span>{" "}
            {showNotes ? "隐藏注释" : "显示注释"}
          </button>
          <button
            type="button"
            className="button button-small canvas-fullscreen-toggle"
            aria-keyshortcuts="Alt+F"
            title={fullscreen ? "退出全屏（Alt+F）" : "全屏画布（Alt+F）"}
            onClick={toggleFullscreen}
          >
            <span aria-hidden="true">⛶</span> {fullscreen ? "退出全屏" : "全屏"}
          </button>
        </div>
      </div>

      <p className="visually-hidden" role="status">
        {liveMessage}
      </p>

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
              onNodeContextMenu={handleNodeContextMenu}
              onPaneClick={() => setMenu(null)}
              nodesDraggable={false}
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
                nodeColor={(node: XYNode) => {
                  const graphNode = node.data?.node as { status?: NodeStatus } | undefined;
                  return graphNode?.status === undefined
                    ? "#555566"
                    : STATUS_COLORS[graphNode.status];
                }}
              />
            </ReactFlow>
          </div>
          {nodeApi !== undefined && (
            <p className="canvas-hint">注:右键节点或使用节点上的 ✎ 按钮新增注释</p>
          )}
        </>
      )}

      {menu !== null && menuNode !== null && (
        <div
          ref={menuRef}
          className="canvas-context-menu"
          style={{ left: menu.x, top: menu.y }}
          role="menu"
          aria-label="节点操作"
        >
          <button type="button" role="menuitem" onClick={() => openCreate(menu.nodeId)}>
            <span aria-hidden="true">✎</span> 新增用户注释
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              focusNode(menu.nodeId);
              setMenu(null);
            }}
          >
            <span aria-hidden="true">⌖</span> 聚焦节点
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void navigator.clipboard
                .writeText(menu.nodeId)
                .then(() => setLiveMessage(`已复制节点 ID ${menu.nodeId}`))
                .catch(() => setLiveMessage("复制节点 ID 失败"));
              setMenu(null);
            }}
          >
            <span aria-hidden="true">⧉</span> 复制节点 ID
          </button>
          {menuNode.type !== "note" && (
            <>
              <hr className="context-menu-separator" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFilters((current) => ({ ...current, type: menuNode.type }));
                  setMenu(null);
                }}
              >
                <span aria-hidden="true">▽</span> 按此类型筛选
              </button>
            </>
          )}
        </div>
      )}

      {annotation !== null && (
        <NoteModal
          anchorId={annotation.anchorId}
          anchorTitle={annotation.anchorTitle}
          saving={annotationSaving}
          error={annotationError}
          onSave={saveAnnotation}
          onCancel={closeAnnotation}
        />
      )}

      {discussion !== null && discussionApi !== undefined && (
        <NoteDiscussionModal
          taskId={taskId}
          chain={chain}
          noteId={discussion.noteId}
          noteLines={discussion.noteLines}
          api={discussionApi}
          onClose={() => setDiscussion(null)}
        />
      )}
    </div>
  );
}
