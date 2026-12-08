import {
  AttackgraphError,
  formatZodError,
  type GraphEdge,
  type GraphNode,
  type GraphProjection,
  LinesSchema,
  TitleSchema,
} from "@attackgraph/shared";
import { z } from "zod";
import type { NewEventInput } from "./event-log.js";
import { nextNodeId } from "./ids.js";

/** Statuses allowed on a `milestone` summary node (DESIGN §8.1). */
export const SUMMARY_STATUSES = ["success", "partial", "fail", "abandoned"] as const;

export type SummaryStatus = (typeof SUMMARY_STATUSES)[number];

export const SummaryStatusSchema = z.enum(SUMMARY_STATUSES);

export interface SummaryInput {
  projection: GraphProjection;
  title: string;
  lines?: readonly string[];
  status?: SummaryStatus;
  /**
   * Explicit subset of nodes to connect. When omitted, the task frontier
   * (visible nodes without successors) is connected.
   */
  nodeIds?: readonly string[];
}

export interface SummaryPlan {
  /** Id the `node.add` event will assign to the summary milestone node. */
  summaryId: string;
  /** Nodes that receive an edge to the summary, in event order. */
  targetNodeIds: string[];
  /** `node.add` followed by one `edge.add` per target; one atomic batch. */
  events: NewEventInput[];
}

/**
 * Task frontier: visible (non-archived) nodes that have no outgoing edge to
 * another visible node (DESIGN §8.1, §6.2).
 */
export function frontierNodeIds(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
): string[] {
  const visible = new Set(nodes.filter((node) => !node.archived).map((node) => node.id));
  const hasSuccessor = new Set<string>();

  for (const edge of edges) {
    if (visible.has(edge.from) && visible.has(edge.to)) {
      hasSuccessor.add(edge.from);
    }
  }

  return nodes
    .filter((node) => visible.has(node.id) && !hasSuccessor.has(node.id))
    .map((node) => node.id);
}

function summaryError(message: string, details?: Record<string, unknown>): AttackgraphError {
  return new AttackgraphError("VALIDATION_ERROR", message, details);
}

/**
 * Compose the atomic `graph_summary` batch: one `milestone` node plus edges
 * from the requested targets to it. Does not touch the projection.
 */
export function planSummary(input: SummaryInput): SummaryPlan {
  const title = TitleSchema.safeParse(input.title);
  if (!title.success) {
    throw summaryError(formatZodError(title.error), { issues: title.error.issues });
  }

  const lines = LinesSchema.safeParse([...(input.lines ?? [])]);
  if (!lines.success) {
    throw summaryError(formatZodError(lines.error), { issues: lines.error.issues });
  }

  const status = SummaryStatusSchema.safeParse(input.status ?? "success");
  if (!status.success) {
    throw summaryError(formatZodError(status.error), { issues: status.error.issues });
  }

  const nodeById = new Map(input.projection.nodes.map((node) => [node.id, node]));
  let targetNodeIds: string[];

  if (input.nodeIds === undefined || input.nodeIds.length === 0) {
    // 里程碑只挂接最新的推理节点：其余前沿节点各自独立，不与总结相连。
    targetNodeIds = frontierNodeIds(input.projection.nodes, input.projection.edges).slice(-1);
  } else {
    targetNodeIds = [];
    for (const id of input.nodeIds) {
      if (!nodeById.has(id)) {
        throw summaryError(`summary references unknown node: ${id}`, { id });
      }
      if (!targetNodeIds.includes(id)) targetNodeIds.push(id);
    }
    // 即使显式指定多个节点，里程碑也只保留一条入边（最新那个），
    // 避免收尾时把整张图的所有分支都汇到总结上。
    if (targetNodeIds.length > 1) targetNodeIds = targetNodeIds.slice(-1);
  }

  const summaryId = nextNodeId(new Set(nodeById.keys()), "milestone");
  const events: NewEventInput[] = [
    {
      op: "node.add",
      data: {
        id: summaryId,
        type: "milestone",
        status: status.data,
        title: title.data,
        lines: lines.data,
      },
    },
  ];

  for (const target of targetNodeIds) {
    events.push({
      op: "edge.add",
      data: { from: target, to: summaryId, kind: "success" },
    });
  }

  return { summaryId, targetNodeIds, events };
}
