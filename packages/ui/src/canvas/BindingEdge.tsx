import {
  BaseEdge,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getStraightPath,
} from "@xyflow/react";
import type { BindingEdgeData } from "./model.js";

export type CanvasBindingEdge = Edge<BindingEdgeData, "bindingEdge">;

/** Solid line linking a note to the node it was created on; never ELK-routed. */
export function BindingEdge({
  data,
  sourceX,
  sourceY,
  targetX,
  targetY,
}: EdgeProps<CanvasBindingEdge>) {
  const [path, labelX, labelY] = getStraightPath({ sourceX, sourceY, targetX, targetY });
  const dimmed = data?.dimmed === true;

  return (
    <>
      <BaseEdge
        path={path}
        interactionWidth={0}
        style={{
          stroke: data?.draft === true ? "#8f9bb3" : "#5a6478",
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
