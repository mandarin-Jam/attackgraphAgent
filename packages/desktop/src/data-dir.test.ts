import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { APP_DIR_NAME, dataLayout, defaultDataDir, ensureDataLayout } from "./data-dir.js";

const created: string[] = [];

afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
  delete process.env.ATTACKGRAPH_DATA_DIR;
});

describe("defaultDataDir", () => {
  it("honours ATTACKGRAPH_DATA_DIR", () => {
    process.env.ATTACKGRAPH_DATA_DIR = "/tmp/custom-data";
    expect(defaultDataDir()).toBe("/tmp/custom-data");
  });

  it("uses an OS-specific base when no override is set", () => {
    const dir = defaultDataDir("/home/tester");
    expect(dir.endsWith(APP_DIR_NAME)).toBe(true);
    expect(dir).toContain("attackgraph");
  });
});

describe("dataLayout", () => {
  it("derives tasks, database and ui state paths from the root", () => {
    const layout = dataLayout("/tmp/data");
    expect(layout.root).toBe("/tmp/data");
    expect(layout.tasksDir).toBe(join("/tmp/data", "tasks"));
    expect(layout.dbPath).toBe(join("/tmp/data", "attackgraph.db"));
    expect(layout.uiStateDir).toBe(join("/tmp/data", "ui-state"));
  });
});

describe("ensureDataLayout", () => {
  it("creates the skeleton and is idempotent", async () => {
    const root = await mkdtemp(join(tmpdir(), "attackgraph-data-"));
    created.push(root);

    const first = await ensureDataLayout(root);
    const second = await ensureDataLayout(root);

    expect(second).toEqual(first);
    await expect(stat(first.tasksDir)).resolves.toBeTruthy();
    await expect(stat(first.uiStateDir)).resolves.toBeTruthy();
  });
});
