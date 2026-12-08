import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LayoutResult } from "./types.js";
import {
  applyPositionOverrides,
  FileUserPositionStore,
  parseUserPositionsJson,
  serializeUserPositions,
} from "./user-positions.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-positions-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const layout: LayoutResult = {
  chain: "composer",
  revision: 3,
  fingerprint: "fp",
  width: 900,
  height: 400,
  nodes: [
    { id: "N1", x: 10, y: 20, width: 200, height: 100 },
    { id: "U1", x: 300, y: 20, width: 200, height: 100 },
  ],
  edges: [],
};

describe("applyPositionOverrides", () => {
  it("moves only overridden nodes and keeps layout dimensions", () => {
    const moved = applyPositionOverrides(layout, {
      U1: { x: 420, y: 260 },
      missing: { x: 1, y: 2 },
    });

    expect(moved.nodes[0]).toEqual(layout.nodes[0]);
    expect(moved.nodes[1]).toMatchObject({ id: "U1", x: 420, y: 260, width: 200, height: 100 });
    expect(moved.width).toBe(900);
    expect(moved.height).toBe(400);
  });

  it("returns the input layout when nothing changes", () => {
    expect(applyPositionOverrides(layout, {})).toBe(layout);
    expect(applyPositionOverrides(layout, { U1: { x: 300, y: 20 } })).toBe(layout);
  });
});

describe("user positions file", () => {
  it("round-trips and ignores foreign or corrupt files", async () => {
    const store = new FileUserPositionStore(root);
    const positions = await store.set("composer", "U1", { x: 42, y: 84 });
    expect(positions).toEqual({ U1: { x: 42, y: 84 } });
    expect(await store.read("composer")).toEqual({ U1: { x: 42, y: 84 } });

    const text = await readFile(join(root, "composer.user.json"), "utf8");
    expect(text).toBe(serializeUserPositions("composer", { U1: { x: 42, y: 84 } }));
    expect(parseUserPositionsJson(text, "other")).toEqual({});

    await writeFile(join(root, "broken.user.json"), "{", "utf8");
    expect(await store.read("broken")).toEqual({});
  });

  it("serializes concurrent position writes", async () => {
    const store = new FileUserPositionStore(root);
    await Promise.all([
      store.set("composer", "U1", { x: 10, y: 20 }),
      store.set("composer", "U2", { x: 30, y: 40 }),
    ]);

    expect(await store.read("composer")).toEqual({
      U1: { x: 10, y: 20 },
      U2: { x: 30, y: 40 },
    });
  });

  it("rejects non-finite and out-of-range coordinates", async () => {
    const store = new FileUserPositionStore(root);
    await expect(store.set("composer", "U1", { x: Number.NaN, y: 0 })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    await expect(store.set("composer", "U1", { x: 0, y: 2_000_000 })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
});
