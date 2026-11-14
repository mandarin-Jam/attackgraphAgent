import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getStraightPath,
} from "@xyflow/react";
import type { ReferenceEdgeData } from "./model.js";

export type CanvasReferenceEdge = Edge<ReferenceEdgeData, "referenceEdge">;

/** Operator-drawn reference line: dashed, local to the canvas, never routed by ELK. */
export function ReferenceEdge({
  data,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<CanvasReferenceEdge>) {
  const [path, labelX, labelY] = getStraightPath({ sourceX, sourceY, targetX, targetY });
  const dimmed = data?.dimmed === true;

  return (
    <>
      <BaseEdge
        path={path}
        interactionWidth={16}
        style={{
          stroke: data?.draft === true ? "#b9b0ff" : "#8a7bff",
          strokeWidth: 1.4,
          strokeDasharray: "5 4",
          opacity: dimmed ? 0.2 : 1,
        }}
      />
      <EdgeLabelRenderer>
        <div
          className={`edge-label edge-label-reference${dimmed ? " edge-label-dimmed" : ""}`}
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
        >
          引用
        </div>
      </EdgeLabelRenderer>
    </>
  );
}
