import { describe, expect, it } from "vitest";
import { QuotaManager } from "./quota.js";

function manager(overrides: Partial<Record<string, number>> = {}) {
  return new QuotaManager({
    max_concurrent_tasks: 2,
    max_total_agents: 3,
    max_total_sandboxes: 2,
    ...overrides,
  });
}

describe("QuotaManager tasks", () => {
  it("enforces the global task limit and releases leases", () => {
    const quota = manager();
    const first = quota.acquireTask("t1");
    quota.acquireTask("t2");

    expect(() => quota.acquireTask("t3")).toThrow(/任务并发/);
    expect(() => quota.acquireTask("t1")).toThrow(/已在运行/);

    first.release();
    expect(quota.activeTasks()).toBe(1);
    expect(() => quota.acquireTask("t3")).not.toThrow();
  });

  it("releases idempotently", () => {
    const quota = manager();
    const lease = quota.acquireTask("t1");
    lease.release();
    lease.release();
    expect(lease.released).toBe(true);
    expect(quota.activeTasks()).toBe(0);
  });
});

describe("QuotaManager agents", () => {
  it("enforces the per-task agent limit", () => {
    const quota = manager();
    const first = quota.acquireAgent("t1", "a1", { taskMaxAgents: 2 });
    quota.acquireAgent("t1", "a2", { taskMaxAgents: 2 });

    expect(() => quota.acquireAgent("t1", "a3", { taskMaxAgents: 2 })).toThrow(/agent并发/);
    expect(quota.activeAgents("t1")).toBe(2);

    first.release();
    expect(() => quota.acquireAgent("t1", "a3", { taskMaxAgents: 2 })).not.toThrow();
  });

  it("enforces the global agent limit across tasks", () => {
    const quota = manager({ max_total_agents: 2 });
    quota.acquireAgent("t1", "a1", { taskMaxAgents: 9 });
    quota.acquireAgent("t2", "a2", { taskMaxAgents: 9 });

    expect(() => quota.acquireAgent("t3", "a3", { taskMaxAgents: 9 })).toThrow(/agent并发/);
    expect(quota.activeAgents()).toBe(2);
  });

  it("rejects a duplicate running agent", () => {
    const quota = manager();
    quota.acquireAgent("t1", "a1", { taskMaxAgents: 5 });
    expect(() => quota.acquireAgent("t1", "a1", { taskMaxAgents: 5 })).toThrow(/已在运行/);
  });
});

describe("QuotaManager sandboxes", () => {
  it("enforces per-task and global sandbox limits", () => {
    const quota = manager();
    quota.acquireSandbox("t1", { taskMaxSandboxes: 1 });
    expect(() => quota.acquireSandbox("t1", { taskMaxSandboxes: 1 })).toThrow(/沙箱并发/);

    quota.acquireSandbox("t2", { taskMaxSandboxes: 1 });
    expect(() => quota.acquireSandbox("t3", { taskMaxSandboxes: 1 })).toThrow(/沙箱并发/);
    expect(quota.activeSandboxes()).toBe(2);
  });

  it("reports per-task counts in snapshots", () => {
    const quota = manager();
    const sandbox = quota.acquireSandbox("t1", { taskMaxSandboxes: 2, agentId: "a1" });
    quota.acquireAgent("t1", "a1", { taskMaxAgents: 2 });

    expect(quota.snapshot("t1")).toEqual({
      tasks: 0,
      agents: 1,
      sandboxes: 1,
      perTask: [{ taskId: "t1", agents: 1, sandboxes: 1 }],
    });

    sandbox.release();
    expect(quota.activeSandboxes("t1")).toBe(0);
  });
});

describe("QuotaManager validation", () => {
  it("rejects invalid limits and identifiers", () => {
    expect(
      () =>
        new QuotaManager({
          max_concurrent_tasks: 0,
          max_total_agents: 1,
          max_total_sandboxes: 1,
        }),
    ).toThrow(/max_concurrent_tasks/);
    const quota = manager();
    expect(() => quota.acquireTask(" ")).toThrow(/taskId/);
    expect(() => quota.acquireAgent("t1", " ", { taskMaxAgents: 1 })).toThrow(/agentId/);
    expect(() => quota.acquireSandbox("t1", { taskMaxSandboxes: 0 })).toThrow(/taskMaxSandboxes/);
  });
});
