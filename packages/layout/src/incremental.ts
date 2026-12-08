import type { GraphProjection } from "@attackgraph/shared";
import {
  buildElkGraph,
  COLUMN_GAP,
  executeLayout,
  layoutEdges,
  layoutForest,
  layoutGraph,
  structuralFingerprint,
} from "./layout.js";
import { measureNode } from "./measure.js";
import type {
  IncrementalLayoutResult,
  LayoutOptions,
  LayoutResult,
  NodeMeasurer,
} from "./types.js";

/**
 * Semi-interactive ELK hints (DESIGN F.5.3): keep known coordinates, relax
 * connected-component separation, and let ELK place genuinely new nodes.
 */
export const INTERACTIVE_HINT_OPTIONS: Readonly<Record<string, string>> = Object.freeze({
  "elk.layered.cycleBreaking.strategy": "INTERACTIVE",
  "elk.layered.layering.strategy": "INTERACTIVE",
  "elk.layered.crossingMinimization.semiInteractive": "true",
  "elk.separateConnectedComponents": "false",
});

/** Above this share of changed elements a full re-layout is cheaper/cleaner. */
export const FULL_RELAYOUT_RATIO = 0.4;
export const FULL_RELAYOUT_MIN_CHANGES = 5;

function visibleNodeIds(projection: GraphProjection): Set<string> {
  return new Set(projection.nodes.filter((node) => !node.archived).map((node) => node.id));
}

function edgeKeys(projection: GraphProjection, visible: ReadonlySet<string>): Set<string> {
  return new Set(layoutEdges(projection, visible).map((edge) => `${edge.from}>${edge.to}`));
}

/**
 * True when the change is large enough to prefer a clean full layout over
 * preserving old coordinates (DESIGN F.5.3 rule 6).
 */
export function isLargeStructuralChange(
  previous: LayoutResult,
  projection: GraphProjection,
): boolean {
  const previousNodes = new Set(previous.nodes.map((node) => node.id));
  const previousEdges = new Set(previous.edges.map((edge) => `${edge.from}>${edge.to}`));
  const nodes = visibleNodeIds(projection);
  const edges = edgeKeys(projection, nodes);

  let changed = 0;
  for (const id of nodes) if (!previousNodes.has(id)) changed += 1;
  for (const id of previousNodes) if (!nodes.has(id)) changed += 1;
  for (const key of edges) if (!previousEdges.has(key)) changed += 1;
  for (const key of previousEdges) if (!edges.has(key)) changed += 1;

  const previousTotal = previousNodes.size + previousEdges.size;
  return (
    changed > Math.max(FULL_RELAYOUT_MIN_CHANGES, Math.ceil(previousTotal * FULL_RELAYOUT_RATIO))
  );
}

/**
 * Seed old-relative coordinates for nodes that did not exist in the previous
 * layout: next to a known predecessor, else next to a known successor.
 */
export function seedNodePositions(
  projection: GraphProjection,
  previous: LayoutResult,
  measure: NodeMeasurer = measureNode,
): Map<string, { x: number; y: number }> {
  const boxes = new Map(previous.nodes.map((box) => [box.id, box]));
  const positions = new Map<string, { x: number; y: number }>();
  const visible = visibleNodeIds(projection);
  const edges = layoutEdges(projection, visible);

  for (const node of projection.nodes) {
    if (node.archived || boxes.has(node.id)) continue;

    const predecessor = edges.find((edge) => edge.to === node.id && boxes.has(edge.from));
    if (predecessor !== undefined) {
      const box = boxes.get(predecessor.from);
      if (box !== undefined) {
        positions.set(node.id, {
          x: box.x + box.width + COLUMN_GAP,
          y: box.y,
        });
        continue;
      }
    }

    const successor = edges.find((edge) => edge.from === node.id && boxes.has(edge.to));
    if (successor !== undefined) {
      const box = boxes.get(successor.to);
      if (box !== undefined) {
        const size = measure(node);
        positions.set(node.id, {
          x: Math.max(0, box.x - COLUMN_GAP - size.width),
          y: box.y,
        });
      }
    }
  }

  return positions;
}

/**
 * Re-layout after a revision. Unchanged structure reuses the previous
 * coordinates; small changes use interactive hints; large changes, a missing
 * previous layout, or an ELK failure fall back to a full layout.
 */
export async function layoutIncremental(
  projection: GraphProjection,
  previous: LayoutResult | null,
  options: LayoutOptions = {},
): Promise<IncrementalLayoutResult> {
  const measure = options.measure ?? measureNode;

  if (previous !== null && previous.fingerprint === structuralFingerprint(projection)) {
    return {
      layout: { ...previous, revision: projection.revision },
      strategy: "cached",
    };
  }

  if (previous === null || isLargeStructuralChange(previous, projection)) {
    return { layout: await layoutGraph(projection, options), strategy: "full" };
  }

  const positions = seedNodePositions(projection, previous, measure);

  if (options.forest !== false) {
    // The forest packer owns component placement, so hints are rebased per
    // component inside `layoutForest` instead of being fed to one flat ELK run.
    try {
      const layout = await layoutForest(projection, measure, {
        positions,
        layoutOptions: {
          ...INTERACTIVE_HINT_OPTIONS,
          ...options.layoutOptions,
        },
      });
      return { layout, strategy: "incremental" };
    } catch {
      return { layout: await layoutGraph(projection, options), strategy: "full" };
    }
  }

  try {
    const graph = buildElkGraph(projection, measure, {
      positions,
      layoutOptions: {
        ...INTERACTIVE_HINT_OPTIONS,
        ...options.layoutOptions,
      },
    });
    const laidOut = await executeLayout(projection, graph);
    return { layout: laidOut, strategy: "incremental" };
  } catch {
    return { layout: await layoutGraph(projection, options), strategy: "full" };
  }
}
