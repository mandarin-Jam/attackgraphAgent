import { z } from "zod";
import {
  MAX_LINE_LENGTH,
  MAX_LINES,
  MAX_TITLE_LENGTH,
  SIGNIFICANCE_KIND_PATTERN,
} from "./constants.js";
import { EdgeStyleSchema, NodeStatusSchema, NodeTypeSchema } from "./ontology.js";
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

/** Nodes created by a human operator instead of the Agent. */
export const NodeOriginSchema = z.literal("user");

export type NodeOrigin = z.infer<typeof NodeOriginSchema>;

/** Projected node shape (DESIGN §4.3). */
export const GraphNodeSchema = z.strictObject({
  id: NodeIdSchema,
  type: NodeTypeSchema,
  status: NodeStatusSchema,
  title: TitleSchema,
  lines: LinesSchema,
  refs: RefsSchema,
  significance: SignificanceSchema.nullable(),
  archived: z.boolean(),
  origin: NodeOriginSchema.optional(),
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

const nodeAddShape = {
  id: NodeIdSchema.optional(),
  type: NodeTypeSchema,
  status: NodeStatusSchema,
  title: TitleSchema,
  lines: LinesSchema.default([]),
  refs: RefsSchema.default([]),
  after: NodeIdSchema.optional(),
};

function refineNodeAdd(value: { refs: string[]; type: string }, ctx: z.RefinementCtx): void {
  if (value.refs.length > 0 && value.type !== "communication") {
    ctx.addIssue({
      code: "custom",
      path: ["refs"],
      message: "refs are only allowed on communication nodes",
    });
  }
}

/** `node.add` payload accepted from the Agent (DESIGN §6.2). */
export const NodeAddSchema = z.strictObject(nodeAddShape).superRefine(refineNodeAdd);

export type NodeAdd = z.infer<typeof NodeAddSchema>;

/**
 * Stored `node.add` payload. Adds the operator-only `origin` marker so replay
 * can distinguish human annotations from Agent-authored nodes; the Agent tool
 * schema deliberately omits it.
 */
export const StoredNodeAddSchema = z
  .strictObject({ ...nodeAddShape, origin: NodeOriginSchema.optional() })
  .superRefine(refineNodeAdd);

export type StoredNodeAdd = z.infer<typeof StoredNodeAddSchema>;

/** Node types an operator may annotate the graph with. */
export const USER_NODE_TYPES = ["observation", "milestone", "goal", "communication"] as const;

export type UserNodeType = (typeof USER_NODE_TYPES)[number];

/** Statuses an operator may assign to their own nodes. */
export const USER_NODE_STATUSES = ["ready", "success", "fail", "partial"] as const;

export type UserNodeStatus = (typeof USER_NODE_STATUSES)[number];

const UserNodeTypeSchema = z.enum(USER_NODE_TYPES);
const UserNodeStatusSchema = z.enum(USER_NODE_STATUSES);

export const UserNodeAddSchema = z
  .strictObject({
    type: UserNodeTypeSchema,
    status: UserNodeStatusSchema.default("ready"),
    title: TitleSchema,
    lines: LinesSchema.default([]),
    refs: RefsSchema.default([]),
  })
  .superRefine(refineNodeAdd);

export type UserNodeAdd = z.infer<typeof UserNodeAddSchema>;

export type UserNodeAddInput = z.input<typeof UserNodeAddSchema>;

export const UserNodeUpdateSchema = z
  .strictObject({
    title: TitleSchema.optional(),
    lines: LinesSchema.optional(),
    status: UserNodeStatusSchema.optional(),
    refs: RefsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.title === undefined &&
      value.lines === undefined &&
      value.status === undefined &&
      value.refs === undefined
    ) {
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
