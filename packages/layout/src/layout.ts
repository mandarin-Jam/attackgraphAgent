import type { GraphNode, GraphProjection } from "@attackgraph/shared";
import ElkConstructor, { type ELK, type ElkExtendedEdge, type ElkNode } from "elkjs";
import { measureNode } from "./measure.js";
import type {
  LayoutEdgeRoute,
  LayoutEdgeSection,
  LayoutNodeBox,
  LayoutOptions,
  LayoutPoint,
  LayoutResult,
  NodeMeasurement,
  NodeMeasurer,
} from "./types.js";

/** Pinned elkjs version; layout determinism depends on it (DESIGN F.5). */
export const ELK_VERSION = "0.12.1" as const;

/** Reference spacing from DESIGN §10.1. */
export const COLUMN_GAP = 120;
export const ROW_GAP = 40;

/**
 * Frozen layered-layout options. `MODEL_ORDER` cycle breaking and model-order
 * consideration keep results deterministic for identical input.
 */
export const DEFAULT_LAYOUT_OPTIONS: Readonly<Record<string, string>> = Object.freeze({
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.edgeRouting": "ORTHOGONAL",
  // NETWORK_SIMPLEX is quadratic on dense 200-node graphs (>20 s in LAY-6
  // benchmarks); BRANDES_KOEPF keeps the same layered result well under 1 s.
  "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
  "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
  "elk.layered.cycleBreaking.strategy": "MODEL_ORDER",
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
  "elk.layered.spacing.nodeNodeBetweenLayers": String(COLUMN_GAP),
  "elk.spacing.nodeNode": String(ROW_GAP),
  "elk.spacing.edgeNode": "20",
  "elk.spacing.edgeEdge": "10",
  "elk.randomSeed": "1",
});

/** LAY-1 baseline size, kept for callers that want a uniform grid. */
export function fixedNodeMeasurement(_node: GraphNode): NodeMeasurement {
  return { width: 240, height: 96 };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function point(value: { x: number; y: number }): LayoutPoint {
  return { x: round(value.x), y: round(value.y) };
}

/**
 * Edges participating in the main attack-chain layout. Operator notes live in
 * a separate annotation layer (see `placeNotesAroundAnchors`); including them
 * here would let annotations reshape the graph they describe.
 */
export function layoutEdges(
  projection: GraphProjection,
  visible: ReadonlySet<string>,
): GraphProjection["edges"] {
  return projection.edges.filter((edge) => visible.has(edge.from) && visible.has(edge.to));
}

function visibleGraph(projection: GraphProjection): {
  nodes: GraphNode[];
  edges: GraphProjection["edges"];
} {
  const nodes = projection.nodes.filter((node) => !node.archived && node.type !== "note");
  const visible = new Set(nodes.map((node) => node.id));
  return { nodes, edges: layoutEdges(projection, visible) };
}

/**
 * Structural fingerprint (DESIGN F.5.3): only node/edge identity and type
 * changes invalidate a cached layout; status and text changes do not.
 */
export function structuralFingerprint(projection: GraphProjection): string {
  const { nodes, edges } = visibleGraph(projection);
  const nodePart = nodes.map((node) => `${node.id}:${node.type}`).join(",");
  const edgePart = edges.map((edge) => `${edge.from}>${edge.to}`).join(",");
  return `nodes=${nodePart};edges=${edgePart}`;
}

export interface ElkGraphBuildOptions {
  /** Previous coordinates used as interactive hints. */
  positions?: ReadonlyMap<string, { x: number; y: number }>;
  /** Extra layout options merged over the frozen defaults. */
  layoutOptions?: Readonly<Record<string, string>>;
}

/** Build the ELK input graph (LAY-2 keeps this pure and testable). */
export function buildElkGraph(
  projection: GraphProjection,
  measure: (node: GraphNode) => NodeMeasurement,
  options: ElkGraphBuildOptions = {},
): ElkNode {
  const { nodes, edges } = visibleGraph(projection);
  const layoutOptions = { ...DEFAULT_LAYOUT_OPTIONS, ...options.layoutOptions };

  return {
    id: "root",
    layoutOptions,
    children: nodes.map((node) => {
      const size = measure(node);
      const position = options.positions?.get(node.id);
      return {
        id: node.id,
        width: size.width,
        height: size.height,
        ...(position === undefined ? {} : { x: position.x, y: position.y }),
      };
    }),
    edges: edges.map(
      (edge, index): ElkExtendedEdge => ({
        id: `e${index + 1}`,
        sources: [edge.from],
        targets: [edge.to],
      }),
    ),
  };
}

function toResult(
  projection: GraphProjection,
  laidOut: ElkNode,
  edges: readonly ElkExtendedEdge[],
): LayoutResult {
  const nodes: LayoutNodeBox[] = (laidOut.children ?? []).map((child) => ({
    id: child.id,
    x: round(child.x ?? 0),
    y: round(child.y ?? 0),
    width: round(child.width ?? 0),
    height: round(child.height ?? 0),
  }));

  const routes: LayoutEdgeRoute[] = edges.map((edge) => {
    const sections = edge.sections ?? [];
    return {
      id: edge.id ?? "",
      from: edge.sources[0] ?? "",
      to: edge.targets[0] ?? "",
      sections: sections.map((section) => ({
        start: point(section.startPoint),
        end: point(section.endPoint),
        bends: (section.bendPoints ?? []).map(point),
      })),
    };
  });

  return {
    chain: projection.chain,
    revision: projection.revision,
    fingerprint: structuralFingerprint(projection),
    width: round(laidOut.width ?? 0),
    height: round(laidOut.height ?? 0),
    nodes,
    edges: routes,
  };
}

function emptyLayout(projection: GraphProjection): LayoutResult {
  return {
    chain: projection.chain,
    revision: projection.revision,
    fingerprint: structuralFingerprint(projection),
    width: 0,
    height: 0,
    nodes: [],
    edges: [],
  };
}

// elkjs is CommonJS: Node's default import is `module.exports` (the
// constructor), while its typings declare a default export.
const ELKNode = ElkConstructor as unknown as new () => ELK;

/** Execute a prepared ELK graph and adapt the result. */
export async function executeLayout(
  projection: GraphProjection,
  graph: ElkNode,
): Promise<LayoutResult> {
  if ((graph.children ?? []).length === 0) {
    return emptyLayout(projection);
  }

  const elk = new ELKNode();
  const laidOut = await elk.layout(graph);
  return toResult(projection, laidOut, (graph.edges ?? []) as ElkExtendedEdge[]);
}

const NOTE_SLOT_GAP = 12;
const NOTE_OFFSET = 32;
const NOTE_OFFSETS = [32, 56, 80, 112, 152, 200, 256] as const;
const NOTE_SHIFTS = [0, 24, -24, 48, -48, 72, -72, 108, -108] as const;
type NoteSide = "right" | "left" | "below" | "above";
const NOTE_SIDES: readonly NoteSide[] = ["right", "left", "below", "above"];

function overlaps(left: LayoutNodeBox, right: LayoutNodeBox, gap = NOTE_SLOT_GAP): boolean {
  return (
    left.x < right.x + right.width + gap &&
    left.x + left.width + gap > right.x &&
    left.y < right.y + right.height + gap &&
    left.y + left.height + gap > right.y
  );
}

function fitsIn(box: LayoutNodeBox, occupied: readonly LayoutNodeBox[]): boolean {
  return box.x >= 0 && box.y >= 0 && !occupied.some((other) => overlaps(box, other));
}

/** Vertical stack of one anchor's notes, aligned to `side`, before collision checks. */
function noteStack(
  anchor: LayoutNodeBox,
  notes: readonly LayoutNodeBox[],
  side: NoteSide,
  offset: number,
  shift: number,
): LayoutNodeBox[] {
  const height =
    notes.reduce((sum, note) => sum + note.height, 0) + NOTE_SLOT_GAP * (notes.length - 1);
  const stackY =
    anchor.y + (anchor.height - height) / 2 + (side === "right" || side === "left" ? shift : 0);
  const stackX =
    anchor.x +
    (anchor.width - Math.max(...notes.map((note) => note.width))) / 2 +
    (side === "below" || side === "above" ? shift : 0);

  let cursor =
    side === "below"
      ? anchor.y + anchor.height + offset
      : side === "above"
        ? anchor.y - height - offset
        : stackY;

  return notes.map((note) => {
    const x =
      side === "right"
        ? anchor.x + anchor.width + offset
        : side === "left"
          ? anchor.x - offset - note.width
          : stackX + (Math.max(...notes.map((item) => item.width)) - note.width) / 2;
    const box = { ...note, x, y: cursor };
    cursor += note.height + NOTE_SLOT_GAP;
    return box;
  });
}

/**
 * Nearest collision-free vertical stack around the anchor. Deterministic:
 * offsets and shifts are tried in a fixed order, so identical input yields
 * identical annotations.
 */
function placeNoteCluster(
  anchor: LayoutNodeBox,
  notes: readonly LayoutNodeBox[],
  occupied: readonly LayoutNodeBox[],
): LayoutNodeBox[] {
  for (const offset of NOTE_OFFSETS) {
    for (const shift of NOTE_SHIFTS) {
      for (const side of NOTE_SIDES) {
        const boxes = noteStack(anchor, notes, side, offset, shift);
        if (boxes.every((box) => fitsIn(box, occupied))) return boxes;
      }
    }
  }

  // Extremely dense graphs: park the stack in a free column right of everything.
  const right = occupied.reduce((max, box) => Math.max(max, box.x + box.width), 0) + NOTE_OFFSET;
  let cursor = 0;
  return notes.map((note) => {
    const box = { ...note, x: right, y: cursor };
    cursor += note.height + NOTE_SLOT_GAP;
    return box;
  });
}

const ROUTE_CLEARANCE = 6;

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

function pathPoints(
  start: LayoutPoint,
  bends: readonly LayoutPoint[],
  end: LayoutPoint,
): LayoutPoint[] {
  return [start, ...bends, end];
}

/** Drops duplicate and collinear points so routed leaders stay simple. */
function simplify(points: readonly LayoutPoint[]): LayoutPoint[] {
  const result: LayoutPoint[] = [];
  for (const point of points) {
    const last = result[result.length - 1];
    if (last !== undefined && last.x === point.x && last.y === point.y) continue;
    result.push(point);
  }
  let index = 1;
  while (index < result.length - 1) {
    const previous = result[index - 1];
    const current = result[index];
    const next = result[index + 1];
    if (
      previous !== undefined &&
      current !== undefined &&
      next !== undefined &&
      ((previous.x === current.x && current.x === next.x) ||
        (previous.y === current.y && current.y === next.y))
    ) {
      result.splice(index, 1);
      continue;
    }
    index += 1;
  }
  return result;
}

function within(value: number, low: number, high: number, pad: number): boolean {
  return value > low - pad && value < high + pad;
}

/** Axis-aligned segment vs. expanded box; diagonal segments are sampled. */
function segmentClear(
  from: LayoutPoint,
  to: LayoutPoint,
  obstacles: readonly LayoutNodeBox[],
): boolean {
  if (from.x !== to.x && from.y !== to.y) {
    const steps = Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 8);
    for (let step = 1; step < steps; step += 1) {
      const point = {
        x: from.x + ((to.x - from.x) * step) / steps,
        y: from.y + ((to.y - from.y) * step) / steps,
      };
      if (
        obstacles.some(
          (box) =>
            within(point.x, box.x, box.x + box.width, ROUTE_CLEARANCE) &&
            within(point.y, box.y, box.y + box.height, ROUTE_CLEARANCE),
        )
      ) {
        return false;
      }
    }
    return true;
  }

  return !obstacles.some((box) => {
    if (from.y === to.y) {
      return (
        within(from.y, box.y, box.y + box.height, ROUTE_CLEARANCE) &&
        Math.max(Math.min(from.x, to.x), box.x) <
          Math.min(Math.max(from.x, to.x), box.x + box.width) + ROUTE_CLEARANCE
      );
    }
    return (
      within(from.x, box.x, box.x + box.width, ROUTE_CLEARANCE) &&
      Math.max(Math.min(from.y, to.y), box.y) <
        Math.min(Math.max(from.y, to.y), box.y + box.height) + ROUTE_CLEARANCE
    );
  });
}

function routeClear(points: readonly LayoutPoint[], obstacles: readonly LayoutNodeBox[]): boolean {
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1];
    const to = points[index];
    if (from === undefined || to === undefined) return false;
    if (!segmentClear(from, to, obstacles)) return false;
  }
  return true;
}

/**
 * Leader line from anchor to note. Prefers the direct elbow, then detours
 * through the nearest free vertical or horizontal corridor so a note stacked
 * past an intervening node still reads clearly.
 */
function bindingSection(
  anchor: LayoutNodeBox,
  note: LayoutNodeBox,
  obstacles: readonly LayoutNodeBox[],
): LayoutEdgeSection {
  const anchorRight = anchor.x + anchor.width;
  const anchorBottom = anchor.y + anchor.height;
  let start: LayoutPoint;
  let end: LayoutPoint;

  if (note.x >= anchorRight) {
    start = {
      x: anchorRight,
      y: clamp(note.y + note.height / 2, anchor.y + 8, anchorBottom - 8),
    };
    end = { x: note.x, y: note.y + note.height / 2 };
  } else if (note.x + note.width <= anchor.x) {
    start = {
      x: anchor.x,
      y: clamp(note.y + note.height / 2, anchor.y + 8, anchorBottom - 8),
    };
    end = { x: note.x + note.width, y: note.y + note.height / 2 };
  } else if (note.y >= anchorBottom) {
    start = {
      x: clamp(note.x + note.width / 2, anchor.x + 8, anchorRight - 8),
      y: anchorBottom,
    };
    end = { x: note.x + note.width / 2, y: note.y };
  } else {
    start = {
      x: clamp(note.x + note.width / 2, anchor.x + 8, anchorRight - 8),
      y: anchor.y,
    };
    end = { x: note.x + note.width / 2, y: note.y + note.height };
  }

  const candidates: LayoutPoint[][] = [
    pathPoints(start, [], end),
    pathPoints(start, [{ x: end.x, y: start.y }], end),
    pathPoints(start, [{ x: start.x, y: end.y }], end),
  ];

  const xs = new Set<number>();
  const ys = new Set<number>();
  for (const box of obstacles) {
    xs.add(box.x - ROUTE_CLEARANCE);
    xs.add(box.x + box.width + ROUTE_CLEARANCE);
    ys.add(box.y - ROUTE_CLEARANCE);
    ys.add(box.y + box.height + ROUTE_CLEARANCE);
  }
  const byDistance =
    (target: number) =>
    (left: number, right: number): number =>
      Math.abs(left - target) - Math.abs(right - target);
  for (const x of [...xs].sort(byDistance(end.x))) {
    if (x >= 0) {
      candidates.push(
        pathPoints(
          start,
          [
            { x, y: start.y },
            { x, y: end.y },
          ],
          end,
        ),
      );
    }
  }
  for (const y of [...ys].sort(byDistance(end.y))) {
    if (y >= 0) {
      candidates.push(
        pathPoints(
          start,
          [
            { x: start.x, y },
            { x: end.x, y },
          ],
          end,
        ),
      );
    }
  }

  for (const points of candidates) {
    if (!routeClear(points, obstacles)) continue;
    const simplified = simplify(points);
    const first = simplified[0];
    const last = simplified[simplified.length - 1];
    if (first === undefined || last === undefined) continue;
    return {
      start: first,
      end: last,
      bends: simplified.slice(1, -1),
    };
  }

  return { start, end, bends: [] };
}

/**
 * Annotation layer: the main graph is laid out without notes, then each
 * anchor's notes are packed into one neat stack in the nearest free space.
 * Notes therefore never widen the attack chain, while their binding routes
 * still point at the anchor.
 */
export function placeNotesAroundAnchors(
  projection: GraphProjection,
  layout: LayoutResult,
  measure: NodeMeasurer = measureNode,
): LayoutResult {
  const noteNodes = projection.nodes.filter((node) => !node.archived && node.type === "note");
  if (noteNodes.length === 0) return layout;

  const mainIds = new Set(
    projection.nodes
      .filter((node) => !node.archived && node.type !== "note")
      .map((node) => node.id),
  );
  // Drop stale boxes/routes left in cached layouts by archived or removed nodes.
  const mainNodes = layout.nodes.filter((box) => mainIds.has(box.id)).map((box) => ({ ...box }));
  const anchors = new Map(mainNodes.map((box) => [box.id, box]));
  const occupied = mainNodes.map((box) => ({ ...box }));

  const groups = new Map<string, LayoutNodeBox[]>();
  const parked: LayoutNodeBox[] = [];
  for (const note of noteNodes) {
    const size = { id: note.id, ...measure(note) };
    const anchorId = note.anchor;
    if (anchorId === undefined || !anchors.has(anchorId)) {
      parked.push({ ...size, x: 0, y: 0 });
      continue;
    }
    const group = groups.get(anchorId) ?? [];
    group.push({ ...size, x: 0, y: 0 });
    groups.set(anchorId, group);
  }

  const placed: LayoutNodeBox[] = [];
  for (const [anchorId, notes] of groups) {
    const anchor = anchors.get(anchorId);
    if (anchor === undefined) continue;
    const boxes = placeNoteCluster(anchor, notes, occupied);
    placed.push(...boxes);
    occupied.push(...boxes);
  }

  if (parked.length > 0) {
    const right = occupied.reduce((max, box) => Math.max(max, box.x + box.width), 0) + NOTE_OFFSET;
    let cursor = 0;
    for (const note of parked) {
      const box = { ...note, x: right, y: cursor };
      cursor += note.height + NOTE_SLOT_GAP;
      placed.push(box);
      occupied.push(box);
    }
  }

  const noteAnchor = new Map<string, string>();
  for (const node of noteNodes) {
    if (node.anchor !== undefined && anchors.has(node.anchor)) {
      noteAnchor.set(node.id, node.anchor);
    }
  }
  const mainRoutes = layout.edges.filter(
    (route) => mainIds.has(route.from) && mainIds.has(route.to),
  );
  const bindingRoutes = placed.flatMap((note) => {
    const anchorId = noteAnchor.get(note.id);
    const anchor = anchorId === undefined ? undefined : anchors.get(anchorId);
    if (anchorId === undefined || anchor === undefined) return [];
    const existing = layout.edges.find((route) => route.from === anchorId && route.to === note.id);
    const obstacles = [...mainNodes, ...placed].filter(
      (box) => box.id !== note.id && box.id !== anchorId,
    );
    return [
      {
        id: existing?.id ?? `note:${note.id}`,
        from: anchorId,
        to: note.id,
        sections: [bindingSection(anchor, note, obstacles)],
      },
    ];
  });

  const nodes = [...mainNodes, ...placed];
  let width = 0;
  let height = 0;
  for (const box of nodes) {
    width = Math.max(width, box.x + box.width);
    height = Math.max(height, box.y + box.height);
  }

  return {
    ...layout,
    width: round(width),
    height: round(height),
    nodes,
    edges: [...mainRoutes, ...bindingRoutes],
  };
}

/**
 * Lay out one chain with the pinned ELK version. Pure with respect to the
 * projection: the same input revision yields byte-identical JSON.
 */
export async function layoutGraph(
  projection: GraphProjection,
  options: LayoutOptions = {},
): Promise<LayoutResult> {
  const measure = options.measure ?? measureNode;
  const graph = buildElkGraph(projection, measure, {
    ...(options.layoutOptions === undefined ? {} : { layoutOptions: options.layoutOptions }),
  });
  const laidOut = await executeLayout(projection, graph);
  return placeNotesAroundAnchors(projection, laidOut, measure);
}
