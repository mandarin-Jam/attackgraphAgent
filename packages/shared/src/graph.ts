import { z } from "zod";
import {
  MAX_LINE_LENGTH,
  MAX_LINES,
  MAX_TITLE_LENGTH,
  SIGNIFICANCE_KIND_PATTERN,
} from "./constants.js";
import {
  CommunicationKindSchema,
  EdgeStyleSchema,
  NodeStatusSchema,
  NodeTypeSchema,
  nodeAllowsRefs,
} from "./ontology.js";
import { ChainNameSchema, NodeIdSchema, RefsSchema } from "./refs.js";

export const LinesSchema = z.array(z.string().max(MAX_LINE_LENGTH)).max(MAX_LINES);

export const TitleSchema = z.string().min(1).max(MAX_TITLE_LENGTH);

/** Rule-provided significance, only valid on `milestone` nodes (DESIGN §4.3). */
export const SignificanceSchema = z.strictObject({
  kind: z.string().regex(SIGNIFICANCE_KIND_PATTERN),
  value: z.string().min(1).max(4096),
  rule_id: z.string().regex(SIGNIFICANCE_KIND_PATTERN).optional(),
});

export type Significance = z.infer<typeof SignificanceSchema>;

/**
 * The conversation message a node was produced in. Stamped by the server, never
 * supplied by the model: it is what lets the canvas jump back to the chat turn.
 */
export const NodeContextSchema = z.strictObject({
  messageId: z.string().min(1).max(128),
});

export type NodeContext = z.infer<typeof NodeContextSchema>;

/** Projected node shape. */
export const GraphNodeSchema = z.strictObject({
  id: NodeIdSchema,
  type: NodeTypeSchema,
  status: NodeStatusSchema,
  title: TitleSchema,
  lines: LinesSchema,
  refs: RefsSchema,
  significance: SignificanceSchema.nullable(),
  archived: z.boolean(),
  /** Only on `communication` nodes: which mailbox kind produced it. */
  communicationKind: CommunicationKindSchema.optional(),
  /** Chat message that produced the node, when it came from a live agent turn. */
  context: NodeContextSchema.optional(),
});

export type GraphNode = z.infer<typeof GraphNodeSchema>;

/** Projected edge shape (DESIGN §4.4); direction is conveyed by the arrow. */
export const GraphEdgeSchema = z.strictObject({
  from: NodeIdSchema,
  to: NodeIdSchema,
  kind: NodeStatusSchema,
  style: EdgeStyleSchema,
});

export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

/** Full projection of one task canvas (DESIGN §7.1). */
export const GraphProjectionSchema = z.strictObject({
  chain: ChainNameSchema,
  title: z.string().max(MAX_TITLE_LENGTH),
  agent: z.string().max(200),
  nodes: z.array(GraphNodeSchema),
  edges: z.array(GraphEdgeSchema),
  revision: z.number().int().min(0),
});

export type GraphProjection = z.infer<typeof GraphProjectionSchema>;

function nodeAddShape<T extends z.ZodTypeAny>(type: T) {
  return {
    id: NodeIdSchema.optional(),
    type,
    status: NodeStatusSchema,
    title: TitleSchema,
    lines: LinesSchema.default([]),
    refs: RefsSchema.default([]),
    communicationKind: CommunicationKindSchema.optional(),
    after: NodeIdSchema.optional(),
    context: NodeContextSchema.optional(),
  };
}

function refineNodeAdd(
  value: { refs: string[]; type: string; communicationKind?: string },
  ctx: z.RefinementCtx,
): void {
  if (value.refs.length > 0 && !nodeAllowsRefs(value.type)) {
    ctx.addIssue({
      code: "custom",
      path: ["refs"],
      message: "refs are only allowed on communication nodes",
    });
  }
  if (value.communicationKind !== undefined && value.type !== "communication") {
    ctx.addIssue({
      code: "custom",
      path: ["communicationKind"],
      message: "communicationKind is only allowed on communication nodes",
    });
  }
}

/** `node.add` payload accepted from the Agent. */
export const NodeAddSchema = z
  .strictObject(nodeAddShape(NodeTypeSchema))
  .superRefine(refineNodeAdd);

/**
 * Agent-facing `node.add` without `id` or `context`: ids are assigned by the
 * server as `<type-prefix><count>`, so the model never invents or guesses them,
 * and the message binding is stamped from the live turn.
 */
export const NodeAddInputSchema = z
  .strictObject((({ id: _id, context: _context, ...shape }) => shape)(nodeAddShape(NodeTypeSchema)))
  .superRefine(refineNodeAdd);

/** Stored `node.add` payload; replay reads the same shape. */
export const StoredNodeAddSchema = NodeAddSchema;

/**
 * `node.update` payload. Only `status` is mutable; `type`, `title`, `lines`
 * and `refs` are creation-time facts of the node, so semantic changes require
 * creating a new node.
 */
export const NodeUpdateSchema = z.strictObject({
  id: NodeIdSchema,
  status: NodeStatusSchema,
});

/** `edge.add` payload (DESIGN §6.2). */
export const EdgeAddSchema = z.strictObject({
  from: NodeIdSchema,
  to: NodeIdSchema,
  kind: NodeStatusSchema.default("success"),
  style: EdgeStyleSchema.default(""),
});
