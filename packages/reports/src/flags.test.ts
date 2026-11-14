import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FlagBook, loadFlagBook, writeFlags } from "./flags.js";

/** RPT-7: flags are deduplicated, persisted, and reloadable. */

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-flags-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("FlagBook", () => {
  it("captures a flag once and returns the existing record on retry", () => {
    const book = new FlagBook([], { now: () => new Date("2026-11-14T00:00:00.000Z") });

    const first = book.capture({
      flag: "POCTF{sql_injection}",
      source: "http://lab/login",
      evidence: "admin' OR 1=1 --",
      node_id: "N4",
    });
    expect(first.duplicate).toBe(false);
    expect(first.flag).toEqual({
      value: "POCTF{sql_injection}",
      source: "http://lab/login",
      evidence: "admin' OR 1=1 --",
      node_id: "N4",
      captured_at: "2026-11-14T00:00:00.000Z",
    });

    const retry = book.capture({ flag: "POCTF{sql_injection}", source: "other" });
    expect(retry.duplicate).toBe(true);
    expect(retry.flag).toBe(first.flag);
    expect(book.size).toBe(1);
  });

  it("rejects whitespace and control characters", () => {
    const book = new FlagBook();
    expect(() => book.capture({ flag: "POCTF{a b}", source: "x" })).toThrow(/空白/);
    expect(() => book.capture({ flag: "POCTF{a\nb}", source: "x" })).toThrow();
  });

  it("round-trips flags.json and tolerates a missing file", async () => {
    const empty = await loadFlagBook(root);
    expect(empty.size).toBe(0);

    const book = new FlagBook();
    book.capture({ flag: "POCTF{one}", source: "http://lab/1" });
    await writeFlags(root, book.all(), {
      taskId: "task-1",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });

    const loaded = await loadFlagBook(root);
    expect(loaded.all()).toEqual(book.all());
  });

  it("rejects duplicate values loaded from disk", async () => {
    const record = {
      value: "POCTF{dup}",
      source: "x",
      captured_at: "2026-11-14T00:00:00.000Z",
    };
    await writeFlags(root, [record], {
      taskId: "task-1",
      generatedAt: "2026-11-14T00:00:00.000Z",
    });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      join(root, "flags.json"),
      JSON.stringify({
        task_id: "task-1",
        generated_at: "2026-11-14T00:00:00.000Z",
        flags: [record, record],
      }),
    );
    await expect(loadFlagBook(root)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
