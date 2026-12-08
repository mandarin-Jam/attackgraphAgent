import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendLog,
  configureLogSink,
  fetchRemoteLogs,
  getLogs,
  mergeEntries,
  resetLogsForTest,
} from "./log-store.js";

beforeEach(() => {
  resetLogsForTest();
});

describe("log store", () => {
  it("forwards renderer records to the app log sink", () => {
    const appendLogSpy = vi.fn(async (_record: unknown) => ({ accepted: true }));
    configureLogSink({
      appendLog: appendLogSpy,
      listLogs: vi.fn(async () => []),
      clearLogs: vi.fn(async () => ({ cleared: true })),
    });

    appendLog("warn", "ipc", "桥接超时");

    expect(appendLogSpy).toHaveBeenCalledTimes(1);
    expect(appendLogSpy.mock.calls[0]?.[0]).toMatchObject({
      level: "warn",
      scope: "ipc",
      message: "桥接超时",
      source: "ui",
    });
    expect(getLogs()).toHaveLength(1);
  });

  it("keeps working when the sink fails", async () => {
    configureLogSink({
      appendLog: async () => {
        throw new Error("bridge down");
      },
      listLogs: async () => {
        throw new Error("bridge down");
      },
      clearLogs: async () => {
        throw new Error("bridge down");
      },
    });

    appendLog("error", "runtime", "boom");
    expect(getLogs().map((entry) => entry.message)).toEqual(["boom"]);
    await expect(fetchRemoteLogs()).resolves.toEqual([]);
  });

  it("merges local and remote entries by id and sorts them", () => {
    const merged = mergeEntries(
      [{ id: "b", at: "2026-12-06T10:00:02.000Z", level: "info", source: "ui", message: "b" }],
      [
        { id: "a", at: "2026-12-06T10:00:01.000Z", level: "warn", source: "main", message: "a" },
        // Same id as the local entry: the local copy wins instead of duplicating.
        { id: "b", at: "2026-12-06T10:00:02.000Z", level: "info", source: "ui", message: "b" },
      ],
    );

    expect(merged.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(merged.map((entry) => entry.message)).toEqual(["a", "b"]);
  });
});
