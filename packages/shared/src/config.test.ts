import { describe, expect, it } from "vitest";
import { GlobalConfigSchema, TaskConfigFileSchema, toModelProviderSettings } from "./config.js";

const taskConfig = {
  version: 1,
  task: {
    name: "example.com 外部评估",
    targets: ["https://example.com"],
    model: "provider/model",
    sandbox: {
      image: "attackgraph/pentest:latest",
      extra_hosts: ["host.docker.internal:host-gateway"],
      env: { CTF_BASE_URL: "http://host.docker.internal:8080" },
    },
  },
};

describe("global config file", () => {
  it("parses the model and sandbox blocks", () => {
    const parsed = GlobalConfigSchema.parse({
      model: {
        provider: "deepseek",
        api_key: "sk-test",
        base_url: "https://api.deepseek.com/v1",
      },
      sandbox: { image: "gammer0/attackgraph-toolset:latest" },
    });

    expect(toModelProviderSettings(parsed.model)).toEqual({
      provider: "deepseek",
      apiKey: "sk-test",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(parsed.model).toBeDefined();
  });

  it("allows a model block without api_key after a reset", () => {
    const parsed = GlobalConfigSchema.parse({
      model: { provider: "deepseek", base_url: "https://api.deepseek.com/v1" },
    });
    expect(toModelProviderSettings(parsed.model)).toBeUndefined();
  });

  it("requires a base URL for openai-compatible", () => {
    const result = GlobalConfigSchema.safeParse({
      model: { provider: "openai-compatible", api_key: "sk-test" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown model providers", () => {
    const result = GlobalConfigSchema.safeParse({
      model: { provider: "anthropic", api_key: "sk-test" },
    });
    expect(result.success).toBe(false);
  });
});

describe("task config file", () => {
  it("parses the documented example", () => {
    const parsed = TaskConfigFileSchema.parse(taskConfig);
    expect("mode" in parsed.task).toBe(false);
  });

  it("rejects the removed mode field", () => {
    const result = TaskConfigFileSchema.safeParse({
      ...taskConfig,
      task: { ...taskConfig.task, mode: "single" },
    });
    expect(result.success).toBe(false);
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
