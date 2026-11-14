import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getStraightPath,
} from "@xyflow/react";
import type { BindingEdgeData } from "./model.js";

export type CanvasBindingEdge = Edge<BindingEdgeData, "bindingEdge">;

function leaderPath(
  data: BindingEdgeData | undefined,
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
): { path: string; labelX: number; labelY: number } {
  const points = (data?.sections ?? []).flatMap((section) => [
    section.start,
    ...section.bends,
    section.end,
  ]);
  if (points.length < 2) {
    const [path] = getStraightPath({ sourceX, sourceY, targetX, targetY });
    return { path, labelX: (sourceX + targetX) / 2, labelY: (sourceY + targetY) / 2 };
  }
  const path = points
    .map((point, index) => `${index === 0 ? "M" : "L"}${point.x},${point.y}`)
    .join(" ");
  const first = points[0];
  const last = points[points.length - 1];
  if (first === undefined || last === undefined) {
    return { path, labelX: sourceX, labelY: sourceY };
  }
  return { path, labelX: (first.x + last.x) / 2, labelY: (first.y + last.y) / 2 };
}

/** Solid leader linking a note to the node it annotates, routed by layout. */
export function BindingEdge({
  data,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<CanvasBindingEdge>) {
  const { path, labelX, labelY } = leaderPath(data, sourceX, sourceY, targetX, targetY);
  const dimmed = data?.dimmed === true;

  return (
    <>
      <BaseEdge
        path={path}
        interactionWidth={0}
        style={{
          stroke: "#5a6478",
          strokeWidth: 1.2,
          opacity: dimmed ? 0.2 : 1,
        }}
      />
      <EdgeLabelRenderer>
        <div
          className={`edge-label edge-label-binding${dimmed ? " edge-label-dimmed" : ""}`}
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
        >
          绑定
        </div>
      </EdgeLabelRenderer>
    </>
  );
}
