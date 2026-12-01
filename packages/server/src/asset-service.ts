import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { deriveTaskAssets, groupAssetsByKind } from "@attackgraph/core";
import { writeJsonAtomic, TASK_RUN_FILES } from "@attackgraph/reports";
import type { Asset, AssetKind, GraphProjection, TaskAssets } from "@attackgraph/shared";

/**
 * Assets are recomputed from the canvases on demand and cached on disk for the
 * asset page. The projection is the source of truth, so `assets.json` can be
 * deleted at any time without losing information.
 */

export interface AssetServiceOptions {
  now?: () => Date;
}

export interface AssetSummary {
  taskId: string;
  revision: number;
  total: number;
  byKind: Record<AssetKind, number>;
}

export class AssetService {
  private readonly now: () => Date;

  constructor(options: AssetServiceOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Recompute and persist `assets.json` for one task. */
  async refresh(runDir: string, taskId: string, projections: readonly GraphProjection[]): Promise<TaskAssets> {
    const assets = deriveTaskAssets(projections, { at: this.now().toISOString() });
    const revision = projections.reduce(
      (max, projection) => Math.max(max, projection.revision),
      0,
    );
    const payload: TaskAssets = { taskId, revision, assets };
    await writeJsonAtomic(join(runDir, TASK_RUN_FILES.assetsJson), payload);
    return payload;
  }

  /** Read the cached snapshot; falls back to deriving from the projections. */
  async read(
    runDir: string,
    taskId: string,
    projections: readonly GraphProjection[],
  ): Promise<TaskAssets> {
    try {
      const text = await readFile(join(runDir, TASK_RUN_FILES.assetsJson), "utf8");
      const parsed = JSON.parse(text) as TaskAssets;
      if (Array.isArray(parsed.assets)) return parsed;
    } catch {
      // Missing or unreadable cache: recompute below.
    }
    return this.refresh(runDir, taskId, projections);
  }

  /** Grouped view for the task asset page. */
  async grouped(
    runDir: string,
    taskId: string,
    projections: readonly GraphProjection[],
  ): Promise<{ taskId: string; revision: number; groups: Record<AssetKind, Asset[]> }> {
    const snapshot = await this.read(runDir, taskId, projections);
    return {
      taskId: snapshot.taskId,
      revision: snapshot.revision,
      groups: groupAssetsByKind(snapshot.assets),
    };
  }

  async summary(
    runDir: string,
    taskId: string,
    projections: readonly GraphProjection[],
  ): Promise<AssetSummary> {
    const snapshot = await this.read(runDir, taskId, projections);
    const grouped = groupAssetsByKind(snapshot.assets);
    const byKind = Object.fromEntries(
      Object.entries(grouped).map(([kind, list]) => [kind, list.length]),
    ) as Record<AssetKind, number>;
    return {
      taskId: snapshot.taskId,
      revision: snapshot.revision,
      total: snapshot.assets.length,
      byKind,
    };
  }
}
