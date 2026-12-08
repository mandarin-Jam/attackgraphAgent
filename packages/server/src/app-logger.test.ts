import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppLogger,
  describeError,
  installProcessLogHandlers,
  isIgnoredProcessWarning,
  normalizeLogMessage,
} from "./app-logger.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-log-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("normalizeLogMessage", () => {
  it("keeps one line and caps the length", () => {
    expect(normalizeLogMessage("line1\nline2")).toBe("line1 ⏎ line2");
    expect(normalizeLogMessage("   ")).toBe("(empty)");
    expect(normalizeLogMessage("x".repeat(9000)).length).toBeLessThanOrEqual(8000);
  });
});

describe("describeError", () => {
  it("includes the error code when present", () => {
    const error = Object.assign(new Error("boom"), { code: "SANDBOX_ERROR" });
    expect(describeError(error)).toBe("boom [SANDBOX_ERROR]");
    expect(describeError("plain")).toBe("plain");
  });
});

describe("AppLogger", () => {
  it("persists records and filters by level and scope", async () => {
    const logger = new AppLogger({ dir });
    logger.info("task", "创建任务 A");
    logger.warn("sandbox", "容器已停止");
    logger.error("task", "任务失败", "main");

    const all = logger.list();
    expect(all.map((record) => record.level)).toEqual(["info", "warn", "error"]);

    expect(logger.list({ level: "warn" }).map((record) => record.message)).toEqual([
      "容器已停止",
      "任务失败",
    ]);
    expect(logger.list({ scope: "task" }).map((record) => record.message)).toEqual([
      "创建任务 A",
      "任务失败",
    ]);
    expect(logger.list({ afterId: all[0]?.id }).map((record) => record.message)).toEqual([
      "容器已停止",
      "任务失败",
    ]);

    const text = await readFile(logger.filePath, "utf8");
    expect(text.trim().split("\n")).toHaveLength(3);
    expect(text).toContain('"source":"main"');
  });

  it("ingests renderer records with their own ids and rejects malformed input", () => {
    const logger = new AppLogger({ dir });
    const accepted = logger.ingest({
      id: "ui-1",
      at: "2026-12-06T10:00:00.000Z",
      level: "warn",
      scope: "ipc",
      message: "桥接超时",
      source: "ui",
    });
    expect(accepted).toBeDefined();
    expect(logger.ingest({ id: "", at: "nope" })).toBeUndefined();
    expect(logger.list().map((record) => record.id)).toEqual(["ui-1"]);
    expect(logger.list()[0]?.source).toBe("ui");
  });

  it("reloads persisted history and clears it", async () => {
    const first = new AppLogger({ dir, maxEntries: 10 });
    first.info("app", "第一次启动");
    first.error("app", "启动失败");

    const restored = new AppLogger({ dir, maxEntries: 10 });
    expect(restored.loadFromFile()).toBe(2);
    expect(restored.list().map((record) => record.message)).toEqual(["第一次启动", "启动失败"]);

    restored.clear();
    expect(restored.list()).toEqual([]);
    expect((await readFile(restored.filePath, "utf8")).trim()).toBe("");
  });

  it("caps the in-memory ring buffer", () => {
    const logger = new AppLogger({ maxEntries: 3 });
    for (let index = 0; index < 5; index += 1) logger.info("app", `记录 ${index}`);
    expect(logger.list().map((record) => record.message)).toEqual(["记录 2", "记录 3", "记录 4"]);
  });

  it("drops the known Electron deprecation but keeps other warnings", async () => {
    expect(isIgnoredProcessWarning("fs.Stats constructor is deprecated.")).toBe(true);
    expect(isIgnoredProcessWarning("ExperimentalWarning: SQLite is an experimental feature")).toBe(
      false,
    );

    const logger = new AppLogger();
    const uninstall = installProcessLogHandlers(logger, {});
    try {
      process.emitWarning("fs.Stats constructor is deprecated.", { type: "DeprecationWarning" });
      process.emitWarning("a real problem", { type: "Warning" });
      await new Promise((resolve) => setImmediate(resolve));
      const warnings = logger.list({ level: "warn", scope: "process" });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toBe("warning: a real problem");
    } finally {
      uninstall();
    }
  });

  it("forwards process failures and restores console handlers", () => {
    const logger = new AppLogger();
    const originalError = console.error;
    const uninstall = installProcessLogHandlers(logger, {});
    try {
      console.error("dependency failed");
      expect(logger.list({ level: "error" }).map((record) => record.message)).toContain(
        "dependency failed",
      );
      expect(logger.list({ scope: "console" })).toHaveLength(1);
    } finally {
      uninstall();
    }
    expect(console.error).toBe(originalError);
  });
});
