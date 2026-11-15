import { describe, expect, it } from "vitest";
import { GlobalConfigSchema, TaskConfigFileSchema } from "./config.js";

const taskConfig = {
  version: 1,
  profile: "web-external",
  task: {
    name: "example.com 外部评估",
    targets: ["https://example.com"],
    mode: "single",
    model: "provider/model",
    budget: { max_usd: 20, max_turns: 200 },
    concurrency: { max_agents: 4, max_sandboxes: 2 },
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
    expect(parsed.profile).toBe("web-external");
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

  it("rejects inline profiles", () => {
    const result = TaskConfigFileSchema.safeParse({
      ...taskConfig,
      profiles: { "web-external": { budget: { max_usd: 1, max_turns: 1 } } },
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

  it("rejects non-positive budgets", () => {
    const result = TaskConfigFileSchema.safeParse({
      ...taskConfig,
      task: { ...taskConfig.task, budget: { max_usd: 0, max_turns: 200 } },
    });

    expect(result.success).toBe(false);
  });
});

describe("global config", () => {
  it("parses profiles and limits", () => {
    const parsed = GlobalConfigSchema.parse({
      profiles: {
        "web-external": {
          budget: { max_usd: 20, max_turns: 200 },
          concurrency: { max_agents: 4, max_sandboxes: 2 },
        },
      },
      limits: {
        max_concurrent_tasks: 2,
        max_total_agents: 8,
        max_total_sandboxes: 4,
      },
    });

    expect(Object.keys(parsed.profiles)).toEqual(["web-external"]);
  });

  it("defaults profiles to an empty record", () => {
    const parsed = GlobalConfigSchema.parse({
      limits: {
        max_concurrent_tasks: 2,
        max_total_agents: 8,
        max_total_sandboxes: 4,
      },
    });

    expect(parsed.profiles).toEqual({});
  });
});
