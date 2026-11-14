import { describe, expect, it } from "vitest";
import {
  canTransitionTask,
  isTerminalTaskState,
  TASK_TRANSITIONS,
  TaskRecordSchema,
} from "./task.js";

const record = {
  id: "task-1",
  name: "example.com 外部评估",
  targets: ["https://example.com"],
  mode: "single",
  model: "provider/model",
  status: "pending",
  createdAt: "2026-11-13T02:00:00Z",
  runDir: "runs/task-1",
  chains: ["example-com"],
};

describe("task record", () => {
  it("parses a minimal pending task", () => {
    expect(TaskRecordSchema.parse(record).status).toBe("pending");
  });

  it("rejects unknown fields", () => {
    expect(TaskRecordSchema.safeParse({ ...record, owner: "root" }).success).toBe(false);
  });

  it("rejects unsupported states", () => {
    expect(TaskRecordSchema.safeParse({ ...record, status: "interrupted" }).success).toBe(false);
  });
});

describe("task transitions", () => {
  it("follows the frozen state machine", () => {
    expect(canTransitionTask("pending", "running")).toBe(true);
    expect(canTransitionTask("running", "paused")).toBe(true);
    expect(canTransitionTask("paused", "running")).toBe(true);
    expect(canTransitionTask("running", "completed")).toBe(true);
    expect(canTransitionTask("completed", "running")).toBe(false);
    expect(canTransitionTask("cancelled", "running")).toBe(false);
  });

  it("treats completed and cancelled as terminal", () => {
    expect(isTerminalTaskState("completed")).toBe(true);
    expect(isTerminalTaskState("cancelled")).toBe(true);
    expect(isTerminalTaskState("paused")).toBe(false);
  });

  it("never lists a state outside the enum", () => {
    for (const targets of Object.values(TASK_TRANSITIONS)) {
      for (const target of targets) {
        expect(TASK_TRANSITIONS[target]).toBeDefined();
      }
    }
  });
});
