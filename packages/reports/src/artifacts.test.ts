import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttackgraphError, type TaskRecord } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ensureTaskRunDir,
  listTaskArtifacts,
  readTaskRecord,
  TASK_RUN_DIRS,
  TASK_RUN_FILES,
  taskRunPaths,
  writeJsonAtomic,
  writeTaskRecord,
  writeTextAtomic,
} from "./artifacts.js";

let runDir: string;

function record(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    name: "example.com",
    targets: ["https://example.com"],
    mode: "single",
    model: "provider/model",
    status: "pending",
    createdAt: "2026-11-14T00:00:00.000Z",
    runDir,
    chains: ["root"],
    ...overrides,
  };
}

beforeEach(() => {
  runDir = join(tmpdir(), `attackgraph-rpt1-${process.pid}-${Math.random().toString(16).slice(2)}`);
});

afterEach(async () => {
  await rm(runDir, { recursive: true, force: true });
});

describe("taskRunPaths / ensureTaskRunDir", () => {
  it("derives every frozen path from the run directory", () => {
    const paths = taskRunPaths(runDir);
    expect(paths.runJson).toBe(join(runDir, TASK_RUN_FILES.run));
    expect(paths.events).toBe(join(runDir, TASK_RUN_FILES.events));
    expect(paths.layoutDir).toBe(join(runDir, TASK_RUN_DIRS.layout));
    expect(paths.workspaceDir).toBe(join(runDir, TASK_RUN_DIRS.workspace));
  });

  it("creates the standard directory skeleton", async () => {
    await ensureTaskRunDir(runDir);
    const entries = (await readdir(runDir)).sort();
    expect(entries).toEqual(["layout", "render", "vulnerabilities", "workspace"]);
  });
});

describe("atomic writes", () => {
  it("writes text without leaving temp files", async () => {
    const path = join(runDir, "notes", "summary.md");
    await writeTextAtomic(path, "# Summary\n");
    expect(await readdir(join(runDir, "notes"))).toEqual(["summary.md"]);
  });

  it("writes JSON with stable formatting and a trailing newline", async () => {
    const path = join(runDir, "coverage.json");
    await writeJsonAtomic(path, { covered: 3 });
    const text = await readFileText(path);
    expect(text).toBe('{\n  "covered": 3\n}\n');
  });

  it("replaces existing files atomically", async () => {
    const path = join(runDir, "report.sarif");
    await writeTextAtomic(path, "old");
    await writeTextAtomic(path, "new");
    expect(await readFileText(path)).toBe("new");
    expect(await readdir(runDir)).toEqual(["report.sarif"]);
  });
});

describe("run.json", () => {
  it("round-trips a valid task record", async () => {
    await ensureTaskRunDir(runDir);
    await writeTaskRecord(runDir, record());

    expect(await readTaskRecord(runDir)).toEqual(record());
  });

  it("reports a missing run.json", async () => {
    await expect(readTaskRecord(runDir)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects corrupt JSON and invalid records", async () => {
    await ensureTaskRunDir(runDir);
    await writeFile(join(runDir, TASK_RUN_FILES.run), "{", "utf8");
    await expect(readTaskRecord(runDir)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

    await writeFile(
      join(runDir, TASK_RUN_FILES.run),
      JSON.stringify({ ...record(), status: "failed" }),
      "utf8",
    );
    const error = await readTaskRecord(runDir).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AttackgraphError);
    expect((error as AttackgraphError).code).toBe("INTERNAL_ERROR");
  });
});

describe("listTaskArtifacts", () => {
  it("indexes present files and skips missing ones", async () => {
    await ensureTaskRunDir(runDir);
    await writeTextAtomic(join(runDir, TASK_RUN_FILES.taskSummary), "# Summary\n");
    await writeJsonAtomic(join(runDir, TASK_RUN_FILES.vulnerabilitiesJson), []);
    await writeTextAtomic(join(runDir, "vulnerabilities", "VULN-1.md"), "# Finding\n");

    const artifacts = await listTaskArtifacts(runDir);
    expect(artifacts.map((artifact) => artifact.kind).sort()).toEqual([
      "summary",
      "vulnerabilities",
      "vulnerability",
    ]);
    expect(artifacts.find((artifact) => artifact.kind === "summary")).toMatchObject({
      name: TASK_RUN_FILES.taskSummary,
    });
  });

  it("returns an empty index for an empty run directory", async () => {
    await ensureTaskRunDir(runDir);
    expect(await listTaskArtifacts(runDir)).toEqual([]);
  });
});

function readFileText(path: string): Promise<string> {
  return readFile(path, "utf8");
}
