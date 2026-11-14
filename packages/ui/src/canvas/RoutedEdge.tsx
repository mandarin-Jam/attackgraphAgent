import { STATUS_COLORS } from "@attackgraph/layout/theme";
import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getStraightPath,
} from "@xyflow/react";
import { type RoutedEdgeData, truncateEdgeLabel } from "./model.js";

export type CanvasFlowEdge = Edge<RoutedEdgeData, "routedEdge">;

function routePath(
  data: RoutedEdgeData | undefined,
  sourceX: number,
  sourceY: number,
  targetX: number,
  targetY: number,
): { path: string; labelX: number; labelY: number } {
  const sections = data?.sections ?? [];
  const points = sections.flatMap((section) => [section.start, ...section.bends, section.end]);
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

export function RoutedEdge({
  data,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<CanvasFlowEdge>) {
  const kind = data?.edge.kind ?? "success";
  const { path, labelX, labelY } = routePath(data, sourceX, sourceY, targetX, targetY);
  const label = data?.edge.label ?? "";
  const dashed = data?.edge.style === "dashed";
  const dimmed = data?.dimmed === true;

  return (
    <>
      <BaseEdge
        path={path}
        style={{
          stroke: STATUS_COLORS[kind],
          strokeWidth: 1.5,
          ...(dimmed ? { opacity: 0.18 } : {}),
          ...(dashed ? { strokeDasharray: "6 4" } : {}),
        }}
      />
      {label.length > 0 && (
        <EdgeLabelRenderer>
          <div
            className={`edge-label${dimmed ? " edge-label-dimmed" : ""}`}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
          >
            {truncateEdgeLabel(label)}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
