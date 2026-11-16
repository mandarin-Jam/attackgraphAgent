import { describe, expect, it } from "vitest";
import { GlobalConfigSchema, TaskConfigFileSchema } from "./config.js";

const taskConfig = {
  version: 1,
  task: {
    name: "example.com 外部评估",
    targets: ["https://example.com"],
    mode: "single",
    model: "provider/model",
    sandbox: {
      image: "attackgraph/pentest:latest",
      extra_hosts: ["host.docker.internal:host-gateway"],
      env: { CTF_BASE_URL: "http://host.docker.internal:8080" },
    },
  },
};

describe("task config file", () => {
  it("parses the documented example", () => {
    const parsed = TaskConfigFileSchema.parse(taskConfig);
    expect(parsed.task.mode).toBe("single");
  });

  it("rejects the removed sandbox.resources field", () => {
    const result = TaskConfigFileSchema.safeParse({
      ...taskConfig,
      task: {
        ...taskConfig.task,
        sandbox: {
          image: "attackgraph/pentest:latest",
          resources: { cpu: "2", memory: "4g" },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects the removed budget and concurrency blocks", () => {
    const result = TaskConfigFileSchema.safeParse({
      ...taskConfig,
      task: {
        ...taskConfig.task,
        budget: { max_usd: 20, max_turns: 200 },
        concurrency: { max_agents: 4, max_sandboxes: 2 },
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects inline profiles", () => {
    const result = TaskConfigFileSchema.safeParse({
      ...taskConfig,
      profiles: { "web-external": {} },
    });

    expect(result.success).toBe(false);
  });

  it("rejects unsupported versions", () => {
    expect(TaskConfigFileSchema.safeParse({ ...taskConfig, version: 2 }).success).toBe(false);
  });

  it("requires at least one target", () => {
    const result = TaskConfigFileSchema.safeParse({
      ...taskConfig,
      task: { ...taskConfig.task, targets: [] },
    });

    expect(result.success).toBe(false);
  });

  it("rejects malformed sandbox extra_hosts", () => {
    const result = TaskConfigFileSchema.safeParse({
      ...taskConfig,
      task: {
        ...taskConfig.task,
        sandbox: { ...taskConfig.task.sandbox, extra_hosts: ["bad host"] },
      },
    });

    expect(result.success).toBe(false);
  });
});

describe("global config", () => {
  it("parses limits", () => {
    const parsed = GlobalConfigSchema.parse({
      limits: {
        max_concurrent_tasks: 2,
        max_total_agents: 8,
        max_total_sandboxes: 4,
      },
    });

    expect(parsed.limits.max_concurrent_tasks).toBe(2);
  });

  it("rejects removed profile definitions", () => {
    const result = GlobalConfigSchema.safeParse({
      profiles: { "web-external": {} },
      limits: {
        max_concurrent_tasks: 2,
        max_total_agents: 8,
        max_total_sandboxes: 4,
      },
    });

    expect(result.success).toBe(false);
  });
});
