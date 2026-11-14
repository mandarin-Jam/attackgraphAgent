import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskConfigFile } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_BUDGET,
  DEFAULT_CONCURRENCY,
  finalizeTaskConfig,
  loadGlobalConfig,
  loadTaskConfigFile,
  mergeTaskSpec,
  resolveConfigPath,
  resolveProfile,
} from "./config.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-cli-config-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function taskFile(overrides: Partial<TaskConfigFile["task"]> = {}): TaskConfigFile {
  return {
    version: 1,
    task: {
      name: "example",
      targets: ["https://example.com"],
      mode: "single",
      model: "provider/model",
      ...overrides,
    },
  };
}

describe("mergeTaskSpec", () => {
  it("applies defaults when nothing else is configured", () => {
    const spec = mergeTaskSpec();
    expect(spec.budget).toEqual(DEFAULT_BUDGET);
    expect(spec.concurrency).toEqual(DEFAULT_CONCURRENCY);
    expect(spec.mode).toBe("single");
  });

  it("merges budget and concurrency field by field in priority order", () => {
    const spec = mergeTaskSpec({
      profile: {
        budget: { max_usd: 10, max_turns: 300 },
        concurrency: { max_agents: 3, max_sandboxes: 1 },
      },
      file: taskFile({ budget: { max_usd: 12, max_turns: 150 } }),
      overrides: { budget: { max_usd: 15 } },
    });

    expect(spec.budget).toEqual({ max_usd: 15, max_turns: 150 });
    expect(spec.concurrency).toEqual({ max_agents: 3, max_sandboxes: 1 });
  });

  it("prefers task YAML over the profile and CLI over both", () => {
    const spec = mergeTaskSpec({
      profile: { concurrency: { max_agents: 2, max_sandboxes: 2 } },
      file: taskFile({
        name: "from-yaml",
        targets: ["https://yaml.example"],
        concurrency: { max_agents: 5, max_sandboxes: 2 },
      }),
      overrides: { name: "from-cli", targets: ["https://cli.example"] },
    });

    expect(spec.name).toBe("from-cli");
    expect(spec.targets).toEqual(["https://cli.example"]);
    expect(spec.concurrency).toEqual({ max_agents: 5, max_sandboxes: 2 });
  });

  it("keeps an optional sandbox block from YAML unless overridden", () => {
    const file = taskFile({ sandbox: { image: "attackgraph/pentest:latest" } });
    expect(mergeTaskSpec({ file }).sandbox).toEqual({ image: "attackgraph/pentest:latest" });
    expect(mergeTaskSpec({ file, overrides: { sandbox: { image: "custom:1" } } }).sandbox).toEqual({
      image: "custom:1",
    });
  });
});

describe("loadTaskConfigFile", () => {
  it("returns null for a missing default file", async () => {
    expect(await loadTaskConfigFile(join(dir, "missing.yaml"))).toBeNull();
  });

  it("rejects a missing explicitly requested file", async () => {
    await expect(loadTaskConfigFile(join(dir, "missing.yaml"), { required: true })).rejects.toThrow(
      /任务配置文件不存在/,
    );
  });

  it("parses valid YAML", async () => {
    const path = join(dir, "attackgraph-task.yaml");
    await writeFile(
      path,
      [
        "version: 1",
        "profile: web-external",
        "task:",
        "  name: example",
        "  targets: [https://example.com]",
        "  mode: single",
        "  model: provider/model",
        "",
      ].join("\n"),
      "utf8",
    );
    expect(await loadTaskConfigFile(path)).toMatchObject({
      version: 1,
      profile: "web-external",
      task: { name: "example", mode: "single" },
    });
  });

  it("surfaces YAML syntax errors with the file name", async () => {
    const path = join(dir, "broken.yaml");
    await writeFile(path, "task: [unterminated\n", "utf8");
    await expect(loadTaskConfigFile(path)).rejects.toThrow(/无法解析 YAML 配置/);
  });

  it("surfaces schema errors with a field path", async () => {
    const path = join(dir, "invalid.yaml");
    await writeFile(
      path,
      [
        "version: 1",
        "task:",
        "  name: example",
        "  targets: []",
        "  mode: single",
        "  model: provider/model",
        "",
      ].join("\n"),
      "utf8",
    );
    await expect(loadTaskConfigFile(path)).rejects.toThrow(/task\.targets/);
  });

  it("rejects an inline profile definition", async () => {
    const path = join(dir, "inline.yaml");
    await writeFile(
      path,
      [
        "version: 1",
        "profile:",
        "  budget: { max_usd: 1, max_turns: 1 }",
        "task:",
        "  name: example",
        "  targets: [https://example.com]",
        "  mode: single",
        "  model: provider/model",
        "",
      ].join("\n"),
      "utf8",
    );
    await expect(loadTaskConfigFile(path)).rejects.toThrow(/profile/);
  });
});

describe("loadGlobalConfig / resolveProfile", () => {
  it("falls back to defaults when the global config is absent", async () => {
    const config = await loadGlobalConfig(join(dir, "missing.yaml"));
    expect(config.profiles).toEqual({});
    expect(config.limits.max_concurrent_tasks).toBe(2);
  });

  it("loads profiles and resolves a known one", async () => {
    const path = join(dir, "config.yaml");
    await writeFile(
      path,
      [
        "profiles:",
        "  web-external:",
        "    budget: { max_usd: 30, max_turns: 400 }",
        "limits:",
        "  max_concurrent_tasks: 2",
        "  max_total_agents: 8",
        "  max_total_sandboxes: 4",
        "",
      ].join("\n"),
      "utf8",
    );
    const config = await loadGlobalConfig(path);
    expect(resolveProfile(config, "web-external")).toEqual({
      budget: { max_usd: 30, max_turns: 400 },
    });
  });

  it("reports unknown profiles with the available names", async () => {
    const config = await loadGlobalConfig(join(dir, "missing.yaml"));
    expect(() => resolveProfile(config, "nope")).toThrow(/未知 profile/);
  });
});

describe("finalizeTaskConfig", () => {
  it("rejects an empty name and target list with readable paths", () => {
    expect(() => finalizeTaskConfig({ name: "", targets: [], mode: "single", model: "" })).toThrow(
      /任务配置无效/,
    );
  });

  it("validates a complete config", () => {
    const config = finalizeTaskConfig(
      { name: "example", targets: ["https://example.com"], mode: "multi", model: "p/m" },
      "web-external",
    );
    expect(config).toMatchObject({ version: 1, profile: "web-external" });
  });
});

describe("resolveConfigPath", () => {
  it("defaults to the working-directory task file", () => {
    expect(resolveConfigPath("/tmp/work")).toBe("/tmp/work/attackgraph-task.yaml");
  });

  it("resolves explicit relative paths", () => {
    expect(resolveConfigPath("/tmp/work", "conf/task.yaml")).toBe("/tmp/work/conf/task.yaml");
  });
});
