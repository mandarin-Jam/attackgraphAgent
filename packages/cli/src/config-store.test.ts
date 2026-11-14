import { readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileGlobalConfigStore } from "./config-store.js";

let dir: string;
let path: string;

beforeEach(async () => {
  dir = join(
    tmpdir(),
    `attackgraph-config-store-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  path = join(dir, "config.yaml");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("FileGlobalConfigStore", () => {
  it("returns defaults when the config file is absent", async () => {
    const store = new FileGlobalConfigStore(path);
    await expect(store.read()).resolves.toEqual({
      profiles: {},
      limits: { max_concurrent_tasks: 2, max_total_agents: 8, max_total_sandboxes: 4 },
    });
  });

  it("writes profiles atomically and preserves limits", async () => {
    const store = new FileGlobalConfigStore(path);
    const saved = await store.writeProfiles({
      fast: { budget: { max_usd: 5, max_turns: 40 } },
      deep: { concurrency: { max_agents: 2, max_sandboxes: 1 } },
    });

    expect(saved.profiles).toHaveProperty("fast");
    expect(saved.limits).toEqual({
      max_concurrent_tasks: 2,
      max_total_agents: 8,
      max_total_sandboxes: 4,
    });
    expect(await store.read()).toEqual(saved);

    const text = await readFile(path, "utf8");
    expect(text).toContain("fast:");
    expect(text).toContain("max_usd: 5");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});
