import { describe, expect, it } from "vitest";
import {
  GlobalConfigSchema,
  GlobalConfigUpdateSchema,
  safeAttachmentName,
  TaskSpecSchema,
  toModelProviderSettings,
  uniqueAttachmentNames,
} from "./config.js";

const taskSpec = {
  name: "example.com 外部评估",
  targets: ["https://example.com"],
  model: "provider/model",
  sandbox: {
    image: "attackgraph/pentest:latest",
    extra_hosts: ["host.docker.internal:host-gateway"],
    env: { CTF_BASE_URL: "http://host.docker.internal:8080" },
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

  it("accepts stdio and network MCP servers", () => {
    const parsed = GlobalConfigSchema.parse({
      mcp: {
        servers: [
          { name: "files", command: "npx", args: ["-y", "server-filesystem"], env: { ROOT: "/w" } },
          { name: "web", url: "https://mcp.example.com/mcp" },
          { name: "legacy", url: "https://mcp.example.com/sse", transport: "sse", enabled: false },
        ],
      },
    });
    expect(parsed.mcp?.servers.map((server) => server.name)).toEqual(["files", "web", "legacy"]);
  });

  it("rejects MCP servers that mix command and url", () => {
    const result = GlobalConfigSchema.safeParse({
      mcp: { servers: [{ name: "bad", command: "npx", url: "https://x" }] },
    });
    expect(result.success).toBe(false);
  });

  it("rejects duplicate MCP server names", () => {
    const result = GlobalConfigSchema.safeParse({
      mcp: {
        servers: [
          { name: "dup", command: "a" },
          { name: "dup", command: "b" },
        ],
      },
    });
    expect(result.success).toBe(false);
  });

  it("rejects invalid MCP server names", () => {
    const result = GlobalConfigSchema.safeParse({
      mcp: { servers: [{ name: "bad name!", command: "a" }] },
    });
    expect(result.success).toBe(false);
  });

  it("validates the MCP update block with full replacement semantics", () => {
    const parsed = GlobalConfigUpdateSchema.parse({ mcp: { servers: [] } });
    expect(parsed.mcp).toEqual({ servers: [] });
    expect(GlobalConfigUpdateSchema.safeParse({ mcp: {} }).success).toBe(false);
  });
});

describe("task spec", () => {
  it("parses a GUI-created task spec", () => {
    const parsed = TaskSpecSchema.parse(taskSpec);
    expect(parsed.name).toBe("example.com 外部评估");
    expect("version" in parsed).toBe(false);
    expect("task" in parsed).toBe(false);
    expect("mode" in parsed).toBe(false);
  });

  it("rejects the removed version wrapper", () => {
    expect(TaskSpecSchema.safeParse({ version: 1, task: taskSpec }).success).toBe(false);
  });

  it("rejects the removed mode field", () => {
    expect(TaskSpecSchema.safeParse({ ...taskSpec, mode: "single" }).success).toBe(false);
  });

  it("rejects the removed sandbox.resources field", () => {
    const result = TaskSpecSchema.safeParse({
      ...taskSpec,
      sandbox: {
        image: "attackgraph/pentest:latest",
        resources: { cpu: "2", memory: "4g" },
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects the removed budget and concurrency blocks", () => {
    const result = TaskSpecSchema.safeParse({
      ...taskSpec,
      budget: { max_usd: 20, max_turns: 200 },
      concurrency: { max_agents: 4, max_sandboxes: 2 },
    });

    expect(result.success).toBe(false);
  });

  it("requires at least one target", () => {
    expect(TaskSpecSchema.safeParse({ ...taskSpec, targets: [] }).success).toBe(false);
  });

  it("requires a model", () => {
    const { model: _model, ...withoutModel } = taskSpec;
    expect(TaskSpecSchema.safeParse(withoutModel).success).toBe(false);
  });

  it("rejects malformed sandbox extra_hosts", () => {
    const result = TaskSpecSchema.safeParse({
      ...taskSpec,
      sandbox: { ...taskSpec.sandbox, extra_hosts: ["bad host"] },
    });

    expect(result.success).toBe(false);
  });

  it("accepts a list of local attachments", () => {
    const parsed = TaskSpecSchema.parse({
      ...taskSpec,
      attachments: [{ name: "payload.txt", path: "C:\\data\\payload.txt" }],
    });
    expect(parsed.attachments).toEqual([{ name: "payload.txt", path: "C:\\data\\payload.txt" }]);
    expect(
      TaskSpecSchema.safeParse({ ...taskSpec, attachments: [{ name: "", path: "x" }] }).success,
    ).toBe(false);
  });
});

describe("attachment names", () => {
  it("flattens a path to a safe single segment", () => {
    expect(safeAttachmentName("C:\\a\\b\\report.txt")).toBe("report.txt");
    expect(safeAttachmentName("../../etc/passwd")).toBe("passwd");
    expect(safeAttachmentName("a:b?c*.txt")).toBe("a_b_c_.txt");
    expect(safeAttachmentName("..")).toBeUndefined();
    expect(safeAttachmentName("   ")).toBeUndefined();
  });

  it("de-duplicates by adding a numeric suffix before the extension", () => {
    expect(uniqueAttachmentNames(["a.txt", "a.txt", "a.txt", "b.txt"])).toEqual([
      "a.txt",
      "a (1).txt",
      "a (2).txt",
      "b.txt",
    ]);
  });

  it("falls back to an indexed name when nothing usable remains", () => {
    expect(uniqueAttachmentNames([".."])).toEqual(["attachment-1"]);
  });
});
