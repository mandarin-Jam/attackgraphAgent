import { STATUS_COLORS } from "@attackgraph/layout/theme";
import { BaseEdge, type Edge, type EdgeProps, getStraightPath } from "@xyflow/react";
import type { RoutedEdgeData } from "./model.js";

export type CanvasFlowEdge = Edge<RoutedEdgeData, "routedEdge">;

function routePath(
  data: RoutedEdgeData | undefined,
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
): string {
  const sections = data?.sections ?? [];
  const points = sections.flatMap((section) => [section.start, ...section.bends, section.end]);
  if (points.length < 2) {
    const [path] = getStraightPath({ sourceX, sourceY, targetX, targetY });
    return path;
  }

  return points
    .map((point, index) => `${index === 0 ? "M" : "L"}${point.x},${point.y}`)
    .join(" ");
}

export function RoutedEdge({
  data,
  markerEnd,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<CanvasFlowEdge>) {
  const kind = data?.edge.kind ?? "success";
  const path = routePath(data, sourceX, sourceY, targetX, targetY);
  const dashed = data?.edge.style === "dashed";
  const dimmed = data?.dimmed === true;

  return (
    <BaseEdge
      path={path}
      markerEnd={markerEnd}
      style={{
        stroke: STATUS_COLORS[kind],
        strokeWidth: 1.5,
        ...(dimmed ? { opacity: 0.18 } : {}),
        ...(dashed ? { strokeDasharray: "6 4" } : {}),
      }}
    />
  );
}
