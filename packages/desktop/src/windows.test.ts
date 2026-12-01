import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_WINDOW_BOUNDS,
  MAIN_WINDOW_KEY,
  WINDOW_STATE_FILE,
  WindowStateStore,
} from "./windows.js";

describe("WindowStateStore", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "attackgraph-win-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns the default bounds when nothing is stored", async () => {
    const store = new WindowStateStore(dir);
    expect(await store.boundsFor(MAIN_WINDOW_KEY)).toEqual(DEFAULT_WINDOW_BOUNDS);
  });

  it("remembers bounds per key", async () => {
    const store = new WindowStateStore(dir);
    await store.remember("t1", { width: 800, height: 600, x: 10, y: 20 });

    const reloaded = new WindowStateStore(dir);
    expect(await reloaded.boundsFor("t1")).toEqual({ width: 800, height: 600, x: 10, y: 20 });
    expect(await reloaded.boundsFor("t2")).toEqual(DEFAULT_WINDOW_BOUNDS);
  });

  it("persists to window-state.json in the meta directory", async () => {
    const store = new WindowStateStore(dir);
    await store.remember(MAIN_WINDOW_KEY, { width: 1024, height: 768 });

    const text = await readFile(join(dir, WINDOW_STATE_FILE), "utf8");
    expect(JSON.parse(text)).toMatchObject({ [MAIN_WINDOW_KEY]: { width: 1024, height: 768 } });
  });
});
