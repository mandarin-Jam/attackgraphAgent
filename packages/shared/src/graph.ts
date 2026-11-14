import { z } from "zod";
import {
  MAX_LINE_LENGTH,
  MAX_LINES,
  MAX_REFS,
  MAX_TITLE_LENGTH,
  SIGNIFICANCE_KIND_PATTERN,
} from "./constants.js";
import {
  AgentNodeTypeSchema,
  EdgeStyleSchema,
  NodeStatusSchema,
  NodeTypeSchema,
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

/** Projected node shape (DESIGN §4.3). */
export const GraphNodeSchema = z.strictObject({
  id: NodeIdSchema,
  type: NodeTypeSchema,
  status: NodeStatusSchema,
  title: TitleSchema,
  lines: LinesSchema,
  refs: RefsSchema,
  /** Operator annotation binding; only meaningful on `note` nodes. */
  anchor: NodeIdSchema.optional(),
  significance: SignificanceSchema.nullable(),
  archived: z.boolean(),
});

export type GraphNode = z.infer<typeof GraphNodeSchema>;

/** Projected edge shape (DESIGN §4.4). */
export const GraphEdgeSchema = z.strictObject({
  from: NodeIdSchema,
  to: NodeIdSchema,
  kind: NodeStatusSchema,
  label: z.string().max(256),
  style: EdgeStyleSchema,
});

export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

/** Chain metadata (DESIGN §4.2). */
export const ChainMetadataSchema = z.strictObject({
  chain: ChainNameSchema,
  title: z.string().max(MAX_TITLE_LENGTH),
  agent: z.string().max(200),
  revision: z.number().int().min(0),
});

export type ChainMetadata = z.infer<typeof ChainMetadataSchema>;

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
    anchor: NodeIdSchema.optional(),
    after: NodeIdSchema.optional(),
  };
}

function refineNodeAdd(
  value: { refs: string[]; type: string; anchor?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.type === "note") {
    // Operator notes carry same-chain bindings and references.
    return;
  }
  if (value.refs.length > 0 && value.type !== "communication") {
    ctx.addIssue({
      code: "custom",
      path: ["refs"],
      message: "refs are only allowed on communication nodes",
    });
  }
  if (value.anchor !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["anchor"],
      message: "anchor is only allowed on note nodes",
    });
  }
}

/**
 * `node.add` payload accepted from the Agent (DESIGN §6.2). `note` is omitted:
 * operator annotations use a separate endpoint and id space.
 */
export const NodeAddSchema = z
  .strictObject(nodeAddShape(AgentNodeTypeSchema))
  .superRefine(refineNodeAdd);

export type NodeAdd = z.infer<typeof NodeAddSchema>;

/** Stored `node.add` payload; replay accepts every node type including `note`. */
export const StoredNodeAddSchema = z
  .strictObject(nodeAddShape(NodeTypeSchema))
  .superRefine(refineNodeAdd);

export type StoredNodeAdd = z.infer<typeof StoredNodeAddSchema>;

/** Same-chain references drawn by the operator; `anchor` is the creation target. */
export const UserNodeRefsSchema = z.array(NodeIdSchema).max(MAX_REFS);

/** Operator annotations always become `note` nodes bound to one existing node. */
export const UserNodeAddSchema = z.strictObject({
  anchor: NodeIdSchema,
  lines: LinesSchema.default([]),
  refs: UserNodeRefsSchema.default([]),
});

export type UserNodeAdd = z.infer<typeof UserNodeAddSchema>;

export type UserNodeAddInput = z.input<typeof UserNodeAddSchema>;

export const UserNodeUpdateSchema = z
  .strictObject({
    lines: LinesSchema.optional(),
    refs: UserNodeRefsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.lines === undefined && value.refs === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "user node update requires at least one field to change",
      });
    }
  });

export type UserNodeUpdate = z.infer<typeof UserNodeUpdateSchema>;

export type UserNodeUpdateInput = z.input<typeof UserNodeUpdateSchema>;

/** `node.update` payload; at least one mutable field is required (DESIGN §6.2). */
export const NodeUpdateSchema = z
  .strictObject({
    id: NodeIdSchema,
    status: NodeStatusSchema.optional(),
    type: NodeTypeSchema.optional(),
    title: TitleSchema.optional(),
    lines: LinesSchema.optional(),
    refs: RefsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const hasChange =
      value.status !== undefined ||
      value.type !== undefined ||
      value.title !== undefined ||
      value.lines !== undefined ||
      value.refs !== undefined;

    if (!hasChange) {
      ctx.addIssue({
        code: "custom",
        message: "node.update requires at least one field to change",
      });
    }

    if (value.refs !== undefined && value.refs.length > 0 && value.type !== undefined) {
      if (value.type !== "communication") {
        ctx.addIssue({
          code: "custom",
          path: ["refs"],
          message: "refs are only allowed on communication nodes",
        });
      }
    }
  });

export type NodeUpdate = z.infer<typeof NodeUpdateSchema>;

/** `edge.add` payload (DESIGN §6.2). */
export const EdgeAddSchema = z.strictObject({
  from: NodeIdSchema,
  to: NodeIdSchema,
  kind: NodeStatusSchema.default("success"),
  label: z.string().max(256).default(""),
  style: EdgeStyleSchema.default(""),
});

export type EdgeAdd = z.infer<typeof EdgeAddSchema>;
