import { AttackgraphError, type TaskRecord } from "@attackgraph/shared";
import { describe, expect, it } from "vitest";
import { recoverTaskAfterRestart, transitionTask } from "./task-state.js";

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    name: "example.com",
    targets: ["https://example.com"],
    model: "provider/model",
    status: "pending",
    createdAt: "2026-11-14T00:00:00.000Z",
    runDir: "runs/task-1",
    chains: ["composer"],
    ...overrides,
  };
}

const NOW = "2026-11-14T01:00:00.000Z";

describe("transitionTask", () => {
  it("starts a pending task", () => {
    const next = transitionTask(task(), "running", { now: NOW });
    expect(next.status).toBe("running");
    expect(next.endedAt).toBeUndefined();
  });

  it("clears stale lifecycle fields when resuming", () => {
    const paused = task({ status: "paused", pauseReason: "restart" });
    const next = transitionTask(paused, "running", { now: NOW });
    expect(next.status).toBe("running");
    expect(next.pauseReason).toBeUndefined();
    expect(next.outcome).toBeUndefined();
    expect(next.errorSummary).toBeUndefined();
    expect(next.endedAt).toBeUndefined();
  });

  it("pauses for the user by default", () => {
    const next = transitionTask(task({ status: "running" }), "paused", { now: NOW });
    expect(next).toMatchObject({ status: "paused", pauseReason: "user" });
    expect(next.endedAt).toBeUndefined();
  });

  it("records the restart pause reason", () => {
    const next = transitionTask(task({ status: "running" }), "paused", {
      pauseReason: "restart",
      now: NOW,
    });
    expect(next.pauseReason).toBe("restart");
  });

  it("completes with a default success outcome and end time", () => {
    const next = transitionTask(task({ status: "running" }), "completed", { now: NOW });
    expect(next).toMatchObject({
      status: "completed",
      outcome: "success",
      endedAt: NOW,
    });
  });

  it("records the outcome and error summary for failed runs", () => {
    const next = transitionTask(task({ status: "running" }), "completed", {
      outcome: "error",
      errorSummary: "model unavailable",
      now: NOW,
    });
    expect(next.outcome).toBe("error");
    expect(next.errorSummary).toBe("model unavailable");
  });

  it("ends a cancelled task at the transition time", () => {
    const next = transitionTask(task({ status: "running" }), "cancelled", { now: NOW });
    expect(next).toMatchObject({ status: "cancelled", endedAt: NOW });
  });

  it("archives from any live state and records the end time", () => {
    // cancelled is already terminal (the task is discarded), so it cannot archive.
    for (const status of ["pending", "running", "paused", "completed"] as const) {
      const next = transitionTask(task({ status }), "archived", { now: NOW });
      expect(next).toMatchObject({ status: "archived", endedAt: NOW });
    }
  });

  it("allows resuming a completed task but not an archived one", () => {
    expect(transitionTask(task({ status: "completed" }), "running", { now: NOW }).status).toBe(
      "running",
    );
    expect(() => transitionTask(task({ status: "archived" }), "running", { now: NOW })).toThrow(
      /cannot transition/,
    );
  });

  it("treats cancelled and archived as terminal", () => {
    for (const terminal of ["cancelled", "archived"] as const) {
      for (const to of ["running", "paused", "completed", "archived"] as const) {
        if (terminal === to) continue;
        expect(() => transitionTask(task({ status: terminal }), to, { now: NOW })).toThrow(
          AttackgraphError,
        );
      }
    }
  });

  it("rejects transitions outside the frozen state machine", () => {
    expect(() => transitionTask(task(), "completed", { now: NOW })).toThrow(AttackgraphError);
    expect(() => transitionTask(task({ status: "cancelled" }), "running", { now: NOW })).toThrow(
      AttackgraphError,
    );
    expect(() => transitionTask(task({ status: "archived" }), "archived", { now: NOW })).toThrow(
      AttackgraphError,
    );
  });

  it("exposes INVALID_STATE on rejected transitions", () => {
    try {
      transitionTask(task({ status: "archived" }), "running", { now: NOW });
      throw new Error("expected transition to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(AttackgraphError);
      expect((error as AttackgraphError).code).toBe("INVALID_STATE");
    }
  });
});

describe("recoverTaskAfterRestart", () => {
  it("pauses running tasks with the restart reason", () => {
    const next = recoverTaskAfterRestart(task({ status: "running" }), { now: NOW });
    expect(next).toMatchObject({ status: "paused", pauseReason: "restart" });
  });

  it("leaves non-running tasks untouched", () => {
    for (const status of ["pending", "paused", "completed", "cancelled", "archived"] as const) {
      const record = task({ status });
      expect(recoverTaskAfterRestart(record, { now: NOW })).toBe(record);
    }
  });
});
