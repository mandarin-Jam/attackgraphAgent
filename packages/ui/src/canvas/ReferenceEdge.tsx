import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getStraightPath,
} from "@xyflow/react";
import type { ReferenceEdgeData } from "./model.js";

export type CanvasReferenceEdge = Edge<ReferenceEdgeData, "referenceEdge">;

/**
 * Binding lines (`binding`) connect a note to its anchor and stay solid;
 * operator-drawn references (`reference`) are dashed. Neither is ELK-routed.
 */
export function ReferenceEdge({
  data,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<CanvasReferenceEdge>) {
  const [path, labelX, labelY] = getStraightPath({ sourceX, sourceY, targetX, targetY });
  const dimmed = data?.dimmed === true;
  const binding = data?.kind === "binding";
  const draft = data?.draft === true;

  return (
    <>
      <BaseEdge
        path={path}
        interactionWidth={binding ? 0 : 16}
        style={{
          stroke: binding ? "#5a6478" : draft ? "#b9b0ff" : "#8a7bff",
          strokeWidth: binding ? 1.2 : 1.4,
          strokeDasharray: binding ? undefined : "5 4",
          opacity: dimmed ? 0.2 : 1,
        }}
      />
      <EdgeLabelRenderer>
        <div
          className={`edge-label ${
            binding ? "edge-label-binding" : "edge-label-reference"
          }${dimmed ? " edge-label-dimmed" : ""}`}
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
        >
          {binding ? "绑定" : "引用"}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}
