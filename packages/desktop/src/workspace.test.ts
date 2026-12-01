import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ensureWorkspace,
  readWorkspaceMeta,
  WORKSPACE_DIR,
  WORKSPACE_FILE,
  workspaceLayout,
} from "./workspace.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-ws-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("workspaceLayout", () => {
  it("derives every path from the root", () => {
    const layout = workspaceLayout("/tmp/ws");
    expect(layout.metaDir).toBe(join("/tmp/ws", WORKSPACE_DIR));
    expect(layout.tasksDir).toBe(join("/tmp/ws", "tasks"));
    expect(layout.dbPath).toBe(join(layout.metaDir, "attackgraph.db"));
    expect(layout.metaPath).toBe(join(layout.metaDir, WORKSPACE_FILE));
  });
});

describe("ensureWorkspace", () => {
  it("creates the skeleton on first use", async () => {
    const { layout, meta, created } = await ensureWorkspace(root, {
      now: () => new Date("2026-12-01T00:00:00.000Z"),
    });

    expect(created).toBe(true);
    expect(meta.version).toBe(1);
    expect(meta.createdAt).toBe("2026-12-01T00:00:00.000Z");
    expect(await readWorkspaceMeta(root)).toMatchObject({ version: 1 });
    expect(layout.metaPath).toContain(WORKSPACE_FILE);
  });

  it("reuses an existing workspace without overwriting metadata", async () => {
    const first = await ensureWorkspace(root, {
      now: () => new Date("2026-01-01T00:00:00.000Z"),
    });
    const second = await ensureWorkspace(root, {
      now: () => new Date("2026-12-01T00:00:00.000Z"),
    });

    expect(second.created).toBe(false);
    expect(second.meta.createdAt).toBe(first.meta.createdAt);
  });

  it("treats an unknown version as not-a-workspace", async () => {
    const layout = workspaceLayout(root);
    await ensureWorkspace(root);
    await writeFile(layout.metaPath, JSON.stringify({ version: 99 }), "utf8");
    expect(await readWorkspaceMeta(root)).toBeNull();
  });
});
