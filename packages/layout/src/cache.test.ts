import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttackgraphError, type GraphNode, type GraphProjection } from "@attackgraph/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileLayoutCache,
  isLayoutFresh,
  LAYOUT_SCHEMA_VERSION,
  LayoutCache,
  parseLayoutJson,
  serializeLayout,
} from "./cache.js";
import { layoutGraph } from "./layout.js";
import type { LayoutResult } from "./types.js";

function node(id: string, overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    type: "fact",
    status: "success",
    title: `node ${id}`,
    lines: [],
    refs: [],
    significance: null,
    archived: false,
    ...overrides,
  };
}

function projection(nodes: GraphNode[], revision = 1): GraphProjection {
  return {
    chain: "task",
    title: "task",
    agent: "claude",
    nodes,
    edges: [],
    revision,
  };
}

async function sampleLayout(): Promise<LayoutResult> {
  return layoutGraph(projection([node("N1"), node("N2")]));
}

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "attackgraph-layout-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("serializeLayout / parseLayoutJson", () => {
  it("round-trips a layout", async () => {
    const layout = await sampleLayout();
    expect(parseLayoutJson(serializeLayout(layout))).toEqual(layout);
  });

  it("is byte-stable", async () => {
    const layout = await sampleLayout();
    expect(serializeLayout(parseLayoutJson(serializeLayout(layout)))).toBe(serializeLayout(layout));
  });

  it("writes a schema version", async () => {
    const text = serializeLayout(await sampleLayout());
    expect(JSON.parse(text).v).toBe(LAYOUT_SCHEMA_VERSION);
  });

  it("rejects corrupt JSON", () => {
    expect(() => parseLayoutJson("{")).toThrowError(AttackgraphError);
  });

  it("rejects unsupported versions and extra fields", async () => {
    const value = JSON.parse(serializeLayout(await sampleLayout()));
    value.v = LAYOUT_SCHEMA_VERSION + 1;
    expect(() => parseLayoutJson(JSON.stringify(value))).toThrowError(/invalid layout cache/);

    value.v = LAYOUT_SCHEMA_VERSION;
    value.extra = true;
    expect(() => parseLayoutJson(JSON.stringify(value))).toThrowError(/invalid layout cache/);
  });
});

describe("isLayoutFresh", () => {
  it("ignores text and status changes", async () => {
    const layout = await sampleLayout();
    const changed = projection([
      node("N1", { title: "renamed", status: "fail", lines: ["more"] }),
      node("N2"),
    ]);
    expect(isLayoutFresh(layout, changed)).toBe(true);
  });

  it("detects structural changes", async () => {
    const layout = await sampleLayout();
    expect(isLayoutFresh(layout, projection([node("N1"), node("N2"), node("N3")]))).toBe(false);
  });
});

describe("LayoutCache", () => {
  it("stores, reads, and invalidates by fingerprint", async () => {
    const layout = await sampleLayout();
    const cache = new LayoutCache();

    cache.set(layout);
    expect(cache.get("task")).toEqual(layout);
    expect(cache.get("task", layout.fingerprint)).toEqual(layout);
    expect(cache.get("task", "other")).toBeUndefined();
    expect(cache.get("missing")).toBeUndefined();
    expect(cache.size).toBe(1);

    expect(cache.delete("task")).toBe(true);
    expect(cache.get("task")).toBeUndefined();
    expect(cache.delete("task")).toBe(false);
  });

  it("clears all entries", async () => {
    const cache = new LayoutCache();
    cache.set(await sampleLayout());
    cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe("FileLayoutCache", () => {
  it("writes and reads layout JSON under the run directory", async () => {
    const root = await tempDir();
    const cache = new FileLayoutCache(join(root, "layout"));
    const layout = await sampleLayout();

    expect(await cache.read("task")).toBeNull();

    const path = await cache.write(layout);
    expect(path).toBe(join(root, "layout", "task.json"));
    expect(await readFile(path, "utf8")).toBe(serializeLayout(layout));
    expect(await cache.read("task")).toEqual(layout);

    await cache.remove("task");
    expect(await cache.read("task")).toBeNull();
  });

  it("overwrites the same file atomically", async () => {
    const root = await tempDir();
    const cache = new FileLayoutCache(root);
    const first = await sampleLayout();
    const second = { ...first, revision: 9 };

    await cache.write(first);
    await cache.write(second);

    expect(await cache.read("task")).toEqual(second);
  });

  it("serializes concurrent writes to the same chain", async () => {
    const root = await tempDir();
    const cache = new FileLayoutCache(root);
    const first = await sampleLayout();
    const layouts = Array.from({ length: 8 }, (_, index) => ({
      ...first,
      revision: index + 1,
    }));

    await Promise.all(layouts.map((layout) => cache.write(layout)));

    expect(await cache.read("task")).toEqual(layouts.at(-1));
  });

  it("treats a corrupt cache file as a miss", async () => {
    const root = await tempDir();
    const cache = new FileLayoutCache(root);
    await writeFile(join(root, "task.json"), "{not json", "utf8");

    expect(await cache.read("task")).toBeNull();
  });

  it("rejects chain names that could escape the cache directory", () => {
    const cache = new FileLayoutCache("/tmp/layout");
    expect(() => cache.pathFor("../escape")).toThrowError(AttackgraphError);
    expect(() => cache.pathFor("bad/name")).toThrowError(AttackgraphError);
  });
});
