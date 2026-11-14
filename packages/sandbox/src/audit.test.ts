import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AuditEntry, AuditLog, MemoryAuditLog } from "./audit.js";

let root: string;

beforeEach(async () => {
  root = join(tmpdir(), `attackgraph-audit-${process.pid}-${Math.random().toString(16).slice(2)}`);
  await mkdir(root, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function entry(index: number, outcome: "allowed" | "denied" = "allowed"): AuditEntry {
  return {
    ts: `2026-11-14T00:00:${String(index).padStart(2, "0")}.000Z`,
    taskId: "task-1",
    action: "browser.visit",
    target: `https://example.com/${index}`,
    outcome,
  };
}

describe("AuditLog", () => {
  it("appends JSONL entries in call order and reads them back", async () => {
    const log = new AuditLog({ path: join(root, "nested", "audit.jsonl") });

    await Promise.all(Array.from({ length: 20 }, (_, index) => log.record(entry(index))));
    await log.flush();

    const entries = await log.read();
    expect(entries).toHaveLength(20);
    expect(entries.map((item) => item.target)).toEqual(
      Array.from({ length: 20 }, (_, index) => `https://example.com/${index}`),
    );

    const raw = await readFile(log.path, "utf8");
    expect(raw.trim().split("\n")).toHaveLength(20);
    expect(raw.endsWith("\n")).toBe(true);
  });

  it("creates the file with owner-only permissions", async () => {
    const log = new AuditLog({ path: join(root, "audit.jsonl") });
    await log.record(entry(1, "denied"));
    const info = await stat(log.path);
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("returns an empty list when the log does not exist", async () => {
    const log = new AuditLog({ path: join(root, "missing.jsonl") });
    await expect(log.read()).resolves.toEqual([]);
  });

  it("reports malformed lines instead of silently dropping them", async () => {
    const path = join(root, "audit.jsonl");
    await writeFile(path, '{"ok":true}\nnot-json\n', "utf8");
    const log = new AuditLog({ path });
    await expect(log.read()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("keeps accepting writes after a failed one", async () => {
    // The parent is a file, so mkdir fails for the first path; later writes
    // use a valid path only if the same log instance can recover.
    const blocker = join(root, "blocker");
    await writeFile(blocker, "x", "utf8");
    const log = new AuditLog({ path: join(blocker, "audit.jsonl") });
    await expect(log.record(entry(1))).rejects.toBeDefined();
    await expect(log.record(entry(2))).rejects.toBeDefined();
  });
});

describe("MemoryAuditLog", () => {
  it("keeps entries in memory", () => {
    const log = new MemoryAuditLog();
    log.record(entry(1));
    log.record(entry(2, "denied"));
    expect(log.entries).toHaveLength(2);
    expect(log.entries[1]?.outcome).toBe("denied");
  });
});
