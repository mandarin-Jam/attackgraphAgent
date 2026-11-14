import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AttackgraphError, ChainNameSchema, formatZodError } from "@attackgraph/shared";
import { z } from "zod";
import type { LayoutResult } from "./types.js";

/** Persisted operator drag positions, keyed by node id. */

export const USER_POSITIONS_SCHEMA_VERSION = 1 as const;
const MAX_COORDINATE = 1_000_000;

export const NodePositionSchema = z.strictObject({
  x: z.number().finite().min(-MAX_COORDINATE).max(MAX_COORDINATE),
  y: z.number().finite().min(-MAX_COORDINATE).max(MAX_COORDINATE),
});

export type NodePosition = z.infer<typeof NodePositionSchema>;

export const UserPositionsSchema = z.record(z.string().min(1).max(128), NodePositionSchema);

export type UserPositions = z.infer<typeof UserPositionsSchema>;

const StoredUserPositionsSchema = z.strictObject({
  v: z.literal(USER_POSITIONS_SCHEMA_VERSION),
  chain: ChainNameSchema,
  positions: UserPositionsSchema,
});

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new AttackgraphError("VALIDATION_ERROR", message, details);
}

export function parseUserPositionsJson(text: string, chain: string): UserPositions {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  const parsed = StoredUserPositionsSchema.safeParse(value);
  if (!parsed.success || parsed.data.chain !== chain) return {};
  return parsed.data.positions;
}

export function serializeUserPositions(chain: string, positions: UserPositions): string {
  return `${JSON.stringify({
    v: USER_POSITIONS_SCHEMA_VERSION,
    chain,
    positions,
  })}\n`;
}

/** Overlay operator positions onto a computed layout; unknown ids are ignored. */
export function applyPositionOverrides(
  layout: LayoutResult,
  positions: UserPositions,
): LayoutResult {
  if (Object.keys(positions).length === 0) return layout;
  let changed = false;
  const nodes = layout.nodes.map((node) => {
    const override = positions[node.id];
    if (override === undefined) return node;
    if (override.x === node.x && override.y === node.y) return node;
    changed = true;
    return { ...node, x: override.x, y: override.y };
  });
  return changed ? { ...layout, nodes } : layout;
}

/**
 * `layout/<chain>.user.json` under one run directory. Reads are tolerant (a
 * missing or corrupt file means "no overrides"); writes are serialized and
 * atomic so rapid drags cannot interleave.
 */
export class FileUserPositionStore {
  private tail: Promise<void> = Promise.resolve();

  constructor(readonly root: string) {}

  pathFor(chain: string): string {
    const parsed = ChainNameSchema.safeParse(chain);
    if (!parsed.success) invalid("invalid chain name for user positions", { chain });
    return join(this.root, `${parsed.data}.user.json`);
  }

  async read(chain: string): Promise<UserPositions> {
    const path = this.pathFor(chain);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    return parseUserPositionsJson(text, chain);
  }

  async set(chain: string, nodeId: string, position: NodePosition): Promise<UserPositions> {
    const parsedPosition = NodePositionSchema.safeParse(position);
    if (!parsedPosition.success) {
      invalid(`invalid node position: ${formatZodError(parsedPosition.error)}`, {
        issues: parsedPosition.error.issues,
      });
    }
    const run = async (): Promise<UserPositions> => {
      const current = await this.read(chain);
      const next = { ...current, [nodeId]: parsedPosition.data };
      await this.write(chain, next);
      return next;
    };
    const operation = this.tail.then(run, run);
    this.tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async write(chain: string, positions: UserPositions): Promise<void> {
    const path = this.pathFor(chain);
    await mkdir(this.root, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, serializeUserPositions(chain, positions), "utf8");
    await rename(tmp, path);
  }
}
