import { describe, expect, it } from "vitest";
import {
  assertCanvasWritable,
  rootChainName,
  scheduleRootCanvases,
  subAgentChainName,
} from "./root-canvases.js";

describe("rootChainName", () => {
  it("uses the documented suffixes", () => {
    expect(rootChainName("t1", "plan")).toBe("t1.root.plan");
    expect(rootChainName("t1", "feedback")).toBe("t1.root.feedback");
  });

  it("keeps the name within the 64 character limit", () => {
    const long = "a".repeat(80);
    for (const canvas of ["plan", "feedback"] as const) {
      expect(rootChainName(long, canvas).length).toBeLessThanOrEqual(64);
    }
  });
});

describe("subAgentChainName", () => {
  it("prefixes with the task id", () => {
    expect(subAgentChainName("t1", "sub-1")).toBe("t1.sub-1");
  });

  it("replaces illegal characters", () => {
    expect(subAgentChainName("t1", "a b/c")).toBe("t1.a-b-c");
  });
});

describe("scheduleRootCanvases", () => {
  it("opens the plan at task start but not the feedback", () => {
    const schedule = scheduleRootCanvases("t1", { started: true, subAgentStates: new Map() });
    expect(schedule.plan.ready).toBe(true);
    expect(schedule.feedback.ready).toBe(false);
    expect(schedule.feedback.blockedReason).toBe("还没有派发子 agent");
  });

  it("blocks everything before the task starts", () => {
    const schedule = scheduleRootCanvases("t1", { started: false, subAgentStates: new Map() });
    expect(schedule.plan.ready).toBe(false);
    expect(schedule.feedback.ready).toBe(false);
  });

  it("keeps the feedback closed while sub-agents run", () => {
    const schedule = scheduleRootCanvases("t1", {
      started: true,
      subAgentStates: new Map([
        ["sub-1", true],
        ["sub-2", false],
      ]),
    });
    expect(schedule.feedback.ready).toBe(false);
    expect(schedule.feedback.blockedReason).toContain("1/2");
  });

  it("opens the feedback once every sub-agent finished", () => {
    const schedule = scheduleRootCanvases("t1", {
      started: true,
      subAgentStates: new Map([
        ["sub-1", true],
        ["sub-2", true],
      ]),
    });
    expect(schedule.feedback.ready).toBe(true);
    expect(schedule.feedback.blockedReason).toBeUndefined();
  });
});

describe("assertCanvasWritable", () => {
  it("rejects writes before the canvas opens", () => {
    const schedule = scheduleRootCanvases("t1", { started: true, subAgentStates: new Map() });
    expect(() => assertCanvasWritable(schedule, "feedback")).toThrow(/尚不可写/);
  });

  it("allows writes once the canvas opens", () => {
    const schedule = scheduleRootCanvases("t1", {
      started: true,
      subAgentStates: new Map([["sub-1", true]]),
    });
    expect(() => assertCanvasWritable(schedule, "feedback")).not.toThrow();
    expect(() => assertCanvasWritable(schedule, "plan")).not.toThrow();
  });
});
