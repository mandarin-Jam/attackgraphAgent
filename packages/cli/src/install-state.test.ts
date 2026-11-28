import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emptyInstallState, readInstallState, recordInstallPaths } from "./install-state.js";

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-install-state-"));
  path = join(dir, "install-state.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("install state", () => {
  it("treats a missing state file as empty", async () => {
    await expect(readInstallState(path)).resolves.toEqual(emptyInstallState());
  });

  it("records and deduplicates config, data, database, and run roots", async () => {
    await recordInstallPaths(
      {
        configDir: join(dir, "config"),
        dataDir: join(dir, "data"),
        dbPath: join(dir, "data", "attackgraph.db"),
        runsRoot: join(dir, "runs"),
      },
      path,
    );
    await recordInstallPaths(
      {
        configDir: join(dir, "config"),
        runsRoot: join(dir, "runs"),
      },
      path,
    );

    const state = await readInstallState(path);
    expect(state.configDirs).toHaveLength(1);
    expect(state.dataDirs).toHaveLength(1);
    expect(state.dbPaths).toHaveLength(1);
    expect(state.runRoots).toHaveLength(1);
  });

  it("reports a malformed state file", async () => {
    await writeFile(path, "{not json", "utf8");
    await expect(readInstallState(path)).rejects.toThrow(/安装状态文件/);
  });
});
