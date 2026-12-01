import { describe, expect, it } from "vitest";
import { AssetService } from "./asset-service.js";
import type { GraphProjection } from "@attackgraph/shared";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_RUN_FILES } from "@attackgraph/reports";

const AT = new Date("2026-12-01T00:00:00.000Z");

function projection(chain: string, lines: string[]): GraphProjection {
  return {
    chain,
    title: chain,
    agent: "task",
    revision: 3,
    nodes: [
      {
        id: "N1",
        type: "fact",
        status: "success",
        title: "侦察结果",
        lines,
        refs: [],
        significance: null,
        archived: false,
      },
    ],
    edges: [],
  };
}

describe("AssetService", () => {
  it("derives assets and writes assets.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "attackgraph-assets-"));
    try {
      const service = new AssetService({ now: () => AT });
      const payload = await service.refresh(dir, "t1", [
        projection("t1.root.plan", ["https://api.example.com/v1/login 返回 200"]),
      ]);

      expect(payload.taskId).toBe("t1");
      expect(payload.revision).toBe(3);
      expect(payload.assets.some((asset) => asset.kind === "domain")).toBe(true);

      const onDisk = JSON.parse(
        await readFile(join(dir, TASK_RUN_FILES.assetsJson), "utf8"),
      ) as { assets: unknown[] };
      expect(onDisk.assets.length).toBe(payload.assets.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("groups assets by kind for the asset page", async () => {
    const dir = await mkdtemp(join(tmpdir(), "attackgraph-assets-"));
    try {
      const service = new AssetService({ now: () => AT });
      const grouped = await service.grouped(dir, "t1", [
        projection("t1.root.plan", ["https://a.example.com/x"]),
        projection("t1.sub1", ["https://b.example.com/y"]),
      ]);

      expect(grouped.groups.domain).toHaveLength(2);
      expect(grouped.groups.endpoint.length).toBeGreaterThanOrEqual(2);
      expect(grouped.groups.credential).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to deriving when the cache is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "attackgraph-assets-"));
    try {
      const service = new AssetService({ now: () => AT });
      const snapshot = await service.read(dir, "t1", [
        projection("t1.root.plan", ["example.com"]),
      ]);
      expect(snapshot.assets).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("summarises counts per kind", async () => {
    const dir = await mkdtemp(join(tmpdir(), "attackgraph-assets-"));
    try {
      const service = new AssetService({ now: () => AT });
      const summary = await service.summary(dir, "t1", [
        projection("t1.root.plan", ["https://only.example.com/z"]),
      ]);
      expect(summary.total).toBe(summary.byKind.domain + summary.byKind.endpoint);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
