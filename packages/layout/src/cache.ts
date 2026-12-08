import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AttackgraphError,
  ChainNameSchema,
  formatZodError,
  type GraphProjection,
} from "@attackgraph/shared";
import { z } from "zod";
import { structuralFingerprint } from "./layout.js";
import type { LayoutResult } from "./types.js";

export const LAYOUT_SCHEMA_VERSION = 2 as const;

const LayoutPointSchema = z.strictObject({ x: z.number(), y: z.number() });

export const LayoutResultSchema = z.strictObject({
  chain: ChainNameSchema,
  revision: z.number().int().min(0),
  fingerprint: z.string(),
  width: z.number().min(0),
  height: z.number().min(0),
  nodes: z.array(
    z.strictObject({
      id: z.string().min(1),
      x: z.number(),
      y: z.number(),
      width: z.number().min(0),
      height: z.number().min(0),
    }),
  ),
  edges: z.array(
    z.strictObject({
      id: z.string(),
      from: z.string().min(1),
      to: z.string().min(1),
      sections: z.array(
        z.strictObject({
          start: LayoutPointSchema,
          end: LayoutPointSchema,
          bends: z.array(LayoutPointSchema),
        }),
      ),
    }),
  ),
});

const StoredLayoutSchema = z.strictObject({
  v: z.literal(LAYOUT_SCHEMA_VERSION),
  ...LayoutResultSchema.shape,
});

function fail(message: string, details?: Record<string, unknown>): never {
  throw new AttackgraphError("VALIDATION_ERROR", message, details);
}

/**
 * Stable on-disk JSON. Object key order is fixed so identical layouts produce
 * byte-identical `layout/<chain>.json` files.
 */
export function serializeLayout(layout: LayoutResult): string {
  return `${JSON.stringify({
    v: LAYOUT_SCHEMA_VERSION,
    chain: layout.chain,
    revision: layout.revision,
    fingerprint: layout.fingerprint,
    width: layout.width,
    height: layout.height,
    nodes: layout.nodes.map((node) => ({
      id: node.id,
      x: node.x,
      y: node.y,
      width: node.width,
      height: node.height,
    })),
    edges: layout.edges.map((edge) => ({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      sections: edge.sections.map((section) => ({
        start: { x: section.start.x, y: section.start.y },
        end: { x: section.end.x, y: section.end.y },
        bends: section.bends.map((bend) => ({ x: bend.x, y: bend.y })),
      })),
    })),
  })}\n`;
}

export function parseLayoutJson(text: string): LayoutResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    fail("layout cache is not valid JSON");
  }

  const result = StoredLayoutSchema.safeParse(value);
  if (!result.success) {
    fail(`invalid layout cache: ${formatZodError(result.error)}`, {
      issues: result.error.issues,
    });
  }

  const stored: Record<string, unknown> = { ...result.data };
  delete stored.v;
  return LayoutResultSchema.parse(stored);
}

/**
 * A cached layout is reusable while the structural fingerprint matches;
 * text/status changes keep coordinates but advance the revision.
 */
export function isLayoutFresh(layout: LayoutResult, projection: GraphProjection): boolean {
  return layout.fingerprint === structuralFingerprint(projection);
}

/** In-memory cache for one process; keys are chain names. */
export class LayoutCache {
  private readonly entries = new Map<string, LayoutResult>();

  get(chain: string, fingerprint?: string): LayoutResult | undefined {
    const layout = this.entries.get(chain);
    if (layout === undefined) return undefined;
    if (fingerprint !== undefined && layout.fingerprint !== fingerprint) {
      return undefined;
    }
    return layout;
  }

  set(layout: LayoutResult): void {
    this.entries.set(layout.chain, layout);
  }

  delete(chain: string): boolean {
    return this.entries.delete(chain);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * `layout/<chain>.json` cache under one run directory. Reads treat missing or
 * corrupt files as cache misses; writes are atomic (tmp file + rename).
 */
export class FileLayoutCache {
  constructor(readonly root: string) {}

  pathFor(chain: string): string {
    const parsed = ChainNameSchema.safeParse(chain);
    if (!parsed.success) {
      fail("invalid chain name for layout cache", { chain });
    }
    return join(this.root, `${parsed.data}.json`);
  }

  async read(chain: string): Promise<LayoutResult | null> {
    const path = this.pathFor(chain);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }

    try {
      return parseLayoutJson(text);
    } catch (error) {
      if (error instanceof AttackgraphError) return null;
      throw error;
    }
  }

  async write(layout: LayoutResult): Promise<string> {
    const path = this.pathFor(layout.chain);
    await mkdir(this.root, { recursive: true });

    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, serializeLayout(layout), "utf8");
    await rename(tmp, path);
    return path;
  }

  async remove(chain: string): Promise<void> {
    await rm(this.pathFor(chain), { force: true });
  }
}
