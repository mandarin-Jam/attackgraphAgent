import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createTaskWindowRegistry,
  DEFAULT_WINDOW_BOUNDS,
  decideTaskWindow,
  MAIN_WINDOW_KEY,
  WINDOW_STATE_FILE,
  WindowStateStore,
} from "./windows.js";

function fakeWindow(): { focus: () => void; isDestroyed: () => boolean; focused: () => boolean } {
  let focused = false;
  return {
    focus: () => {
      focused = true;
    },
    isDestroyed: () => false,
    focused: () => focused,
  };
}

describe("decideTaskWindow", () => {
  it("creates a window the first time a task opens", () => {
    const registry = createTaskWindowRegistry();
    expect(decideTaskWindow(registry, "t1")).toEqual({ action: "create", taskId: "t1" });
  });

  it("focuses an existing window instead of opening a second one", () => {
    const registry = createTaskWindowRegistry();
    const window = fakeWindow();
    registry.register("t1", window);

    expect(decideTaskWindow(registry, "t1").action).toBe("focus");
    window.focus();
    expect(window.focused()).toBe(true);
  });

  it("recreates after the window was closed", () => {
    const registry = createTaskWindowRegistry();
    registry.register("t1", fakeWindow());
    registry.unregister("t1");
    expect(decideTaskWindow(registry, "t1").action).toBe("create");
  });

  it("treats a destroyed window as absent", () => {
    const registry = createTaskWindowRegistry();
    registry.register("t1", { focus: () => {}, isDestroyed: () => true });
    expect(decideTaskWindow(registry, "t1").action).toBe("create");
  });
});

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
