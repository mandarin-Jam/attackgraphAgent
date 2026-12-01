import { createHash } from "node:crypto";
import type {
  Asset,
  AssetConfidence,
  AssetDraft,
  AssetKind,
  GraphNode,
  GraphProjection,
} from "@attackgraph/shared";

/**
 * Assets are a derived view over a graph rather than event-log entries: a
 * domain or an endpoint is a fact about the target, not a reasoning step.
 * Rebuilding from the projection keeps `assets.json` disposable.
 */

/** Canonical form used for de-duplication: lowercase, no scheme, no trailing slash. */
export function canonicalizeAssetName(kind: AssetKind, name: string): string {
  let value = name.trim().toLowerCase();
  if (kind === "domain" || kind === "host") {
    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    value = value.split("/")[0] ?? value;
    value = value.replace(/:\d+$/, "");
  }
  if (kind === "endpoint") {
    value = value.replace(/\s+/g, " ");
  }
  return value.replace(/\/+$/, "");
}

export function assetId(kind: AssetKind, canonical: string): string {
  return createHash("sha256").update(`${kind}\u0000${canonical}`).digest("hex").slice(0, 32);
}

const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>)\]]+/gi;
const DOMAIN_PATTERN = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b/gi;

/** Merge a draft into the current asset map, keeping first/last seen times. */
export function upsertAsset(
  map: Map<string, Asset>,
  draft: AssetDraft,
  options: {
    sourceNode?: string;
    confidence?: AssetConfidence;
    at: string;
  },
): Asset {
  const canonical = canonicalizeAssetName(draft.kind, draft.name);
  const id = assetId(draft.kind, canonical);
  const existing = map.get(id);
  if (existing !== undefined) {
    existing.lastSeenAt = options.at;
    existing.name = draft.name;
    existing.attributes = { ...existing.attributes, ...draft.attributes };
    if (
      options.sourceNode !== undefined &&
      !existing.sourceNodes.includes(options.sourceNode) &&
      existing.sourceNodes.length < 64
    ) {
      existing.sourceNodes.push(options.sourceNode);
    }
    if (options.confidence === "confirmed") existing.confidence = "confirmed";
    return existing;
  }

  const asset: Asset = {
    id,
    kind: draft.kind,
    name: draft.name,
    canonical,
    attributes: { ...draft.attributes },
    firstSeenAt: options.at,
    lastSeenAt: options.at,
    sourceNodes:
      options.sourceNode === undefined || options.sourceNode === "" ? [] : [options.sourceNode],
    confidence: options.confidence ?? "inferred",
  };
  map.set(id, asset);
  return asset;
}

/**
 * Pull domains and URLs out of the text an agent wrote into a node. Only
 * `fact` and successful `verification` nodes qualify, because those carry
 * confirmed observations rather than hypotheses.
 */
export function extractAssetDrafts(node: GraphNode): AssetDraft[] {
  const qualifies =
    node.type === "fact" || (node.type === "verification" && node.status === "success");
  if (!qualifies) return [];

  const text = [node.title, ...node.lines].join("\n");
  const drafts: AssetDraft[] = [];
  const seen = new Set<string>();

  const push = (kind: AssetKind, name: string, attributes: Record<string, string>): void => {
    const canonical = canonicalizeAssetName(kind, name);
    const key = `${kind}:${canonical}`;
    if (canonical === "" || seen.has(key)) return;
    seen.add(key);
    drafts.push({ kind, name: name.trim(), attributes });
  };

  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(/[.,;:]+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    push("domain", parsed.hostname, { url: raw });
    const path = parsed.pathname === "" ? "/" : parsed.pathname;
    push("endpoint", `${parsed.hostname}${path}`, {
      host: parsed.hostname,
      path,
      url: raw,
    });
  }

  for (const match of text.matchAll(DOMAIN_PATTERN)) {
    const name = match[0];
    // Skip fragments that are really file names or version strings.
    if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,24}$/i.test(name)) continue;
    push("domain", name, {});
  }

  return drafts;
}

/** Derive the whole asset set for one canvas. */
export function deriveCanvasAssets(
  projection: GraphProjection,
  options: { at: string },
): Asset[] {
  const map = new Map<string, Asset>();
  // `timeline` is the projection order, so first/last seen stay meaningful.
  const order = new Map<string, number>();
  projection.nodes.forEach((node, index) => {
    order.set(node.id, index);
  });

  const nodes = [...projection.nodes].sort((left, right) => {
    if (left.archived !== right.archived) return left.archived ? 1 : -1;
    return (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0);
  });

  for (const node of nodes) {
    if (node.archived) continue;
    for (const draft of extractAssetDrafts(node)) {
      upsertAsset(map, draft, {
        sourceNode: node.id,
        confidence: node.type === "verification" ? "confirmed" : "inferred",
        at: options.at,
      });
    }
  }

  return [...map.values()].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind.localeCompare(right.kind);
    return left.canonical.localeCompare(right.canonical);
  });
}

/** Derive assets across every canvas of one task. */
export function deriveTaskAssets(
  projections: readonly GraphProjection[],
  options: { at: string },
): Asset[] {
  const map = new Map<string, Asset>();
  for (const projection of projections) {
    for (const asset of deriveCanvasAssets(projection, options)) {
      const existing = map.get(asset.id);
      if (existing === undefined) {
        map.set(asset.id, asset);
        continue;
      }
      existing.firstSeenAt =
        existing.firstSeenAt < asset.firstSeenAt ? existing.firstSeenAt : asset.firstSeenAt;
      existing.lastSeenAt =
        existing.lastSeenAt > asset.lastSeenAt ? existing.lastSeenAt : asset.lastSeenAt;
      existing.attributes = { ...existing.attributes, ...asset.attributes };
      for (const node of asset.sourceNodes) {
        if (!existing.sourceNodes.includes(node) && existing.sourceNodes.length < 64) {
          existing.sourceNodes.push(node);
        }
      }
      if (asset.confidence === "confirmed") existing.confidence = "confirmed";
    }
  }
  return [...map.values()].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind.localeCompare(right.kind);
    return left.canonical.localeCompare(right.canonical);
  });
}

/** Group assets by kind for the task asset page. */
export function groupAssetsByKind(assets: readonly Asset[]): Record<AssetKind, Asset[]> {
  const grouped: Record<AssetKind, Asset[]> = {
    domain: [],
    endpoint: [],
    tech_stack: [],
    credential: [],
    service: [],
    host: [],
  };
  for (const asset of assets) grouped[asset.kind].push(asset);
  return grouped;
}
