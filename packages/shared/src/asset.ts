import { z } from "zod";
import { NodeIdSchema } from "./refs.js";

/**
 * Reconnaissance assets collected during a task. They are derived from the
 * graph rather than stored in the event log: an asset is a view over the
 * reasoning, not a step of it.
 */
export const ASSET_KINDS = [
  "domain",
  "endpoint",
  "tech_stack",
  "credential",
  "service",
  "host",
] as const;

export type AssetKind = (typeof ASSET_KINDS)[number];

export const AssetKindSchema = z.enum(ASSET_KINDS);

export const ASSET_KIND_LABELS: Readonly<Record<AssetKind, string>> = Object.freeze({
  domain: "域名",
  endpoint: "API 接口",
  tech_stack: "技术栈",
  credential: "凭据",
  service: "端口与服务",
  host: "主机",
});

export const ASSET_CONFIDENCES = ["confirmed", "inferred"] as const;

export type AssetConfidence = (typeof ASSET_CONFIDENCES)[number];

export const AssetConfidenceSchema = z.enum(ASSET_CONFIDENCES);

export const AssetSchema = z.strictObject({
  /** Stable id derived from `kind` + `canonical`, so re-derivation is idempotent. */
  id: z.string().min(1).max(128),
  kind: AssetKindSchema,
  /** Display value: a domain, a path, a technology name. */
  name: z.string().min(1).max(2000),
  /** Normalised key used for de-duplication across nodes. */
  canonical: z.string().min(1).max(2000),
  attributes: z.record(z.string(), z.string().max(2000)),
  firstSeenAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  /** Graph nodes that produced this asset, for traceability. */
  sourceNodes: z.array(NodeIdSchema).max(64).default([]),
  confidence: AssetConfidenceSchema,
});

export type Asset = z.infer<typeof AssetSchema>;

export const TaskAssetsSchema = z.strictObject({
  taskId: z.string().min(1).max(128),
  revision: z.number().int().min(0),
  assets: z.array(AssetSchema),
});

export type TaskAssets = z.infer<typeof TaskAssetsSchema>;

/** Payload the task agent sends to `register_asset`. */
export const AssetDraftSchema = z.strictObject({
  kind: AssetKindSchema,
  name: z.string().min(1).max(2000),
  attributes: z.record(z.string(), z.string().max(2000)).default({}),
});

export type AssetDraft = z.infer<typeof AssetDraftSchema>;
