import { BaseEdge, type Edge, type EdgeProps, getStraightPath } from "@xyflow/react";
import type { BindingEdgeData } from "./model.js";

export type CanvasBindingEdge = Edge<BindingEdgeData, "bindingEdge">;

function leaderPath(
  data: BindingEdgeData | undefined,
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
): string {
  const points = (data?.sections ?? []).flatMap((section) => [
    section.start,
    ...section.bends,
    section.end,
  ]);
  if (points.length < 2) {
    const [path] = getStraightPath({ sourceX, sourceY, targetX, targetY });
    return path;
  }
  return points
    .map((point, index) => `${index === 0 ? "M" : "L"}${point.x},${point.y}`)
    .join(" ");
}

/** Solid leader linking a note to the node it annotates, routed by layout. */
export function BindingEdge({
  data,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<CanvasBindingEdge>) {
  const path = leaderPath(data, sourceX, sourceY, targetX, targetY);
  const dimmed = data?.dimmed === true;

  return (
    <BaseEdge
      path={path}
      interactionWidth={0}
      style={{
        stroke: "#5a6478",
        strokeWidth: 1.2,
        opacity: dimmed ? 0.2 : 1,
      }}
    />
  );
}
