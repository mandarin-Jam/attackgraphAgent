import { z } from "zod";
import {
  EVENT_SCHEMA_VERSION,
  MAX_MATCH_INPUT_LENGTH,
  MAX_TITLE_LENGTH,
  SIGNIFICANCE_KIND_PATTERN,
} from "./constants.js";
import {
  EdgeAddSchema,
  LinesSchema,
  NodeUpdateSchema,
  StoredNodeAddSchema,
  TitleSchema,
} from "./graph.js";
import { NodeStatusSchema } from "./ontology.js";
import { ChainNameSchema, NodeIdSchema } from "./refs.js";

/** The seven event operations; lane.* and other removed ops are ignored on replay. */
export const EVENT_OPS = [
  "chain.create",
  "node.add",
  "node.update",
  "node.archive",
  "edge.add",
  "milestone.add",
  "observe",
] as const;

export type EventOp = (typeof EVENT_OPS)[number];

export const ChainCreateDataSchema = z.strictObject({
  title: z.string().max(MAX_TITLE_LENGTH).optional(),
  agent: z.string().max(200).optional(),
});

export const NodeArchiveDataSchema = z.strictObject({
  id: NodeIdSchema,
  reason: z.string().max(4096).optional(),
});

export const MilestoneSignificanceSchema = z.strictObject({
  kind: z.string().regex(SIGNIFICANCE_KIND_PATTERN),
  value: z.string().min(1).max(4096),
  rule_id: z.string().regex(SIGNIFICANCE_KIND_PATTERN).optional(),
});

export const MilestoneAddDataSchema = z.strictObject({
  title: TitleSchema,
  status: NodeStatusSchema.default("success"),
  significance: MilestoneSignificanceSchema,
  evidence: z.string().max(4096).optional(),
});

export const ObserveDataSchema = z.strictObject({
  kind: z.string().min(1).max(100),
  summary: z.string().min(1).max(MAX_MATCH_INPUT_LENGTH),
});

const envelopeShape = {
  v: z.literal(EVENT_SCHEMA_VERSION),
  seq: z.number().int().min(1),
  ts: z.iso.datetime(),
  chain: ChainNameSchema,
  agent: z.string().min(1).max(200),
  client_event_id: z.string().min(1).max(200).nullable().default(null),
};

/** Discriminated event union persisted in `events.jsonl` (DESIGN §6.1–6.2). */
export const EventSchema = z.discriminatedUnion("op", [
  z.strictObject({
    ...envelopeShape,
    op: z.literal("chain.create"),
    data: ChainCreateDataSchema,
  }),
  z.strictObject({
    ...envelopeShape,
    op: z.literal("node.add"),
    data: StoredNodeAddSchema,
  }),
  z.strictObject({
    ...envelopeShape,
    op: z.literal("node.update"),
    data: NodeUpdateSchema,
  }),
  z.strictObject({
    ...envelopeShape,
    op: z.literal("node.archive"),
    data: NodeArchiveDataSchema,
  }),
  z.strictObject({
    ...envelopeShape,
    op: z.literal("edge.add"),
    data: EdgeAddSchema,
  }),
  z.strictObject({
    ...envelopeShape,
    op: z.literal("milestone.add"),
    data: MilestoneAddDataSchema,
  }),
  z.strictObject({
    ...envelopeShape,
    op: z.literal("observe"),
    data: ObserveDataSchema,
  }),
]);

export type AttackgraphEvent = z.infer<typeof EventSchema>;

/** `graph_summary` is an atomic batch, not a new event type (DESIGN §6.2). */
export const SummaryInputSchema = z.strictObject({
  title: TitleSchema,
  lines: LinesSchema.optional(),
  status: NodeStatusSchema.default("success"),
  node_ids: z.array(NodeIdSchema).optional(),
});

export type SummaryInput = z.infer<typeof SummaryInputSchema>;
