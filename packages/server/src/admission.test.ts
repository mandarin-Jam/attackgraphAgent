import type { TaskRecord, TaskState } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { activeTaskCount, assertTaskCapacity } from "./admission.js";

function task(id: string, status: TaskState): TaskRecord {
  return {
    id,
    name: id,
    targets: ["https://example.com"],
    mode: "single",
    model: "fake-model",
    status,
    createdAt: "2026-11-14T00:00:00.000Z",
    runDir: `/runs/${id}`,
    chains: ["root"],
  };
}

describe("task admission", () => {
  it("counts only running tasks and supports excluding the candidate", () => {
    const tasks = [
      task("running", "running"),
      task("pending", "pending"),
      task("paused", "paused"),
      task("done", "completed"),
    ];

    expect(activeTaskCount(tasks)).toBe(1);
    expect(activeTaskCount(tasks, "running")).toBe(0);
  });

  it("throws CONFLICT with limit details when the cap is reached", () => {
    expect(() =>
      assertTaskCapacity({
        maxConcurrentTasks: 1,
        tasks: [task("one", "running")],
      }),
    ).toThrow(
      expect.objectContaining({
        code: "CONFLICT",
        details: { limit: 1, active: 1 },
      }),
    );
  });

  it("admits tasks below the cap", () => {
    expect(() =>
      assertTaskCapacity({
        maxConcurrentTasks: 2,
        tasks: [task("one", "running")],
      }),
    ).not.toThrow();
  });
});
