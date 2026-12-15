import type { LayoutResult } from "@attackgraph/layout";
import { STATUS_COLORS, TYPE_ICONS } from "@attackgraph/layout/theme";
import {
  type GraphProjection,
  NODE_TYPES,
  type NodeStatus,
  type NodeType,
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
import { GraphNodeView } from "./GraphNode.js";
import {
  buildFlowGraph,
  type CanvasFilters,
  EMPTY_FILTERS,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  filtersActive,
  NODE_TYPE_LABELS,
} from "./model.js";
import { RoutedEdge } from "./RoutedEdge.js";
import type { RefSource } from "./refs.js";

/** UI-4: read-only canvas with filters and cross-chain ref navigation. */

export interface CanvasApi {
  graph(taskId: string, chain: string): Promise<GraphProjection>;
  layout(taskId: string, chain: string): Promise<LayoutResult>;
}

export const NODE_TYPES_MAP = { graphNode: GraphNodeView };
export const EDGE_TYPES_MAP = { routedEdge: RoutedEdge };

export interface CanvasPaneProps {
  taskId: string;
  chain: string;
  /** Agent/canvas title, surfaced in the toolbar while fullscreen hides the tabs. */
  title?: string;
  revision: number;
  client: CanvasApi;
  onOpenRef?: (ref: string, source: RefSource) => void;
  highlightNodeId?: string;
  /** Jump to the chat message a node was produced in (node context binding). */
  onOpenMessage?: (messageId: string) => void;
}

interface CanvasData {
  projection: GraphProjection;
  layout: LayoutResult;
}

interface ContextMenuState {
  nodeId: string;
  x: number;
  y: number;
}

/** Menu height without the optional "jump to message" item. */
const MENU_HEIGHT = 150;
const MENU_ITEM_HEIGHT = 28;
const MENU_WIDTH = 200;
const MENU_MARGIN = 8;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampMenu(x: number, y: number, height = MENU_HEIGHT): { x: number; y: number } {
  return {
    x: Math.max(MENU_MARGIN, Math.min(x, window.innerWidth - MENU_WIDTH - MENU_MARGIN)),
    y: Math.max(MENU_MARGIN, Math.min(y, window.innerHeight - height - MENU_MARGIN)),
  };
}

/** 合并同一批图事件：一帧内只取一次图与布局。 */
const CANVAS_REFRESH_DEBOUNCE_MS = 60;

export function CanvasPane({
  taskId,
  chain,
  title,
  revision,
  client,
  onOpenRef,
  highlightNodeId,
  onOpenMessage,
}: CanvasPaneProps) {
  const [data, setData] = useState<CanvasData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<CanvasFilters>(EMPTY_FILTERS);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [liveMessage, setLiveMessage] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const activeRef = useRef(true);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const flowInstanceRef = useRef<ReactFlowInstance<FlowNode, FlowEdge> | null>(null);
  const latestFlowRef = useRef<FlowGraph | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  /** Node-set signature of the last fitted layout; revision-only changes keep the viewport. */
  const fittedSignatureRef = useRef<string | null>(null);
  /** 只对首次加载/手动重载显示 loading；事件驱动的刷新静默进行。 */
  const loadedRef = useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision and reloadKey intentionally retrigger the fetch
  useEffect(() => {
    activeRef.current = true;
    if (!loadedRef.current) setLoading(true);
    // 事件密集时（每个 graph 事件都会推高 revision）合并成一帧再请求：
    // 布局计算与两次 IPC 往返只做最后一次，节点产出不会排队延迟。
    let cancelled = false;
    const load = async (): Promise<void> => {
      // graph 与 layout 是两次独立调用：若期间又追加了事件，两者会来自不同
      // revision，边会因为端点缺少布局框而时隐时现。这里校验 revision 一致，
      // 不一致就用新的投影再取一次布局。
      let projection = await client.graph(taskId, chain);
      let layout = await client.layout(taskId, chain);
      if (layout.revision < projection.revision) {
        projection = await client.graph(taskId, chain);
        layout = await client.layout(taskId, chain);
      }
      if (cancelled || !activeRef.current) return;
      setData({ projection, layout });
      setError(null);
      loadedRef.current = true;
    };
    const timer = setTimeout(() => {
      void load()
        .catch((reason: unknown) => {
          if (!cancelled && activeRef.current) setError(messageOf(reason));
        })
        .finally(() => {
          if (!cancelled && activeRef.current) setLoading(false);
        });
    }, CANVAS_REFRESH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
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

  const flow = useMemo(() => {
    if (data === null) return null;
    const base = buildFlowGraph(data.projection, data.layout, filters);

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
          onFocusNode: focusNode,
          highlighted,
          dimmed: flowNode.data.dimmed === true && !highlighted,
        },
      };
    });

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
      edges: routedEdges,
    };
    latestFlowRef.current = next;
    return next;
  }, [data, filters, onOpenRef, highlightNodeId, focusNode, chain]);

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

  /** The chat message a node was produced in, when the server stamped one. */
  const contextMessageOf = useCallback(
    (nodeId: string): string | undefined =>
      latestFlowRef.current?.nodes.find((item) => item.id === nodeId)?.data.node.context?.messageId,
    [],
  );

  const handleNodeContextMenu = useCallback(
    (event: ReactMouseEvent, node: XYNode) => {
      event.preventDefault();
      const hasMessage = contextMessageOf(node.id) !== undefined && onOpenMessage !== undefined;
      const point = clampMenu(
        event.clientX,
        event.clientY,
        MENU_HEIGHT + (hasMessage ? MENU_ITEM_HEIGHT : 0),
      );
      setMenu({ nodeId: node.id, ...point });
    },
    [contextMessageOf, onOpenMessage],
  );

  const handleNodeClick = useCallback(
    (_event: ReactMouseEvent, node: XYNode) => {
      const messageId = contextMessageOf(node.id);
      if (messageId !== undefined && onOpenMessage !== undefined) {
        onOpenMessage(messageId);
      }
    },
    [contextMessageOf, onOpenMessage],
  );

  // A geometry change (new nodes or a re-layout) refits the view; a revision
  // that only rewrites text keeps the operator's current viewport.
  const geometrySignature = useMemo(() => {
    if (flow === null) return "";
    return flow.nodes
      .map((item) => `${item.id}:${Math.round(item.position.x)}:${Math.round(item.position.y)}`)
      .join("|");
  }, [flow]);

  useEffect(() => {
    if (geometrySignature === "") return;
    if (fittedSignatureRef.current === geometrySignature) return;
    const instance = flowInstanceRef.current;
    if (instance === null) return;
    fittedSignatureRef.current = geometrySignature;
    void instance.fitView({ padding: 0.12, duration: 260 });
  }, [geometrySignature]);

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
          <select
            name="node-type-filter"
            aria-label="按节点类型筛选"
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
              onNodeClick={handleNodeClick}
              onPaneClick={() => setMenu(null)}
              nodesDraggable={false}
              deleteKeyCode={null}
              fitView
              fitViewOptions={{ padding: 0.15 }}
              minZoom={0.005}
              maxZoom={4}
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={24} color="#222b36" />
              <Controls showInteractive={false} />
              <MiniMap
                pannable
                zoomable
                className="canvas-minimap"
                nodeColor={(node: XYNode) => {
                  const graphNode = node.data?.node as { status?: NodeStatus } | undefined;
                  return graphNode?.status === undefined
                    ? "#555566"
                    : STATUS_COLORS[graphNode.status];
                }}
              />
            </ReactFlow>
          </div>
          <p className="canvas-hint">
            右键节点可聚焦；左键定位产生该节点的对话
          </p>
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
          {onOpenMessage !== undefined && contextMessageOf(menu.nodeId) !== undefined && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const messageId = contextMessageOf(menu.nodeId);
                setMenu(null);
                if (messageId !== undefined) onOpenMessage(messageId);
              }}
            >
              <span aria-hidden="true">💬</span> 定位到对话
            </button>
          )}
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
        </div>
      )}
    </div>
  );
}
