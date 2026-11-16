import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskConfigFile } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  finalizeTaskConfig,
  loadGlobalConfig,
  loadTaskConfigFile,
  mergeTaskSpec,
  resolveConfigPath,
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
    expect(spec.mode).toBe("single");
    expect(spec.name).toBe("");
    expect(spec.targets).toEqual([]);
  });

  it("prefers task YAML over defaults and CLI over YAML", () => {
    const spec = mergeTaskSpec({
      file: taskFile({
        name: "from-yaml",
        targets: ["https://yaml.example"],
      }),
      overrides: { name: "from-cli", targets: ["https://cli.example"] },
    });

    expect(spec.name).toBe("from-cli");
    expect(spec.targets).toEqual(["https://cli.example"]);
  });

  it("keeps an optional sandbox block from YAML unless overridden", () => {
    const file = taskFile({ sandbox: { image: "attackgraph/pentest:latest" } });
    expect(mergeTaskSpec({ file }).sandbox).toEqual({ image: "attackgraph/pentest:latest" });
    expect(mergeTaskSpec({ file, overrides: { sandbox: { image: "custom:1" } } }).sandbox).toEqual({
      image: "custom:1",
    });
  });

  it("keeps the description from YAML unless overridden", () => {
    const file = taskFile({ description: "from-yaml" });
    expect(mergeTaskSpec({ file }).description).toBe("from-yaml");
    expect(mergeTaskSpec({ file, overrides: { description: "from-cli" } }).description).toBe(
      "from-cli",
    );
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

  it("rejects budget and concurrency blocks", async () => {
    const path = join(dir, "legacy.yaml");
    await writeFile(
      path,
      [
        "version: 1",
        "task:",
        "  name: example",
        "  targets: [https://example.com]",
        "  mode: single",
        "  model: provider/model",
        "  budget: { max_usd: 1, max_turns: 1 }",
        "  concurrency: { max_agents: 1, max_sandboxes: 1 }",
        "",
      ].join("\n"),
      "utf8",
    );
    await expect(loadTaskConfigFile(path)).rejects.toThrow(/任务配置/);
  });
});

describe("loadGlobalConfig", () => {
  it("falls back to defaults when the global config is absent", async () => {
    const config = await loadGlobalConfig(join(dir, "missing.yaml"));
    expect(config.limits.max_concurrent_tasks).toBe(2);
  });

  it("loads global limits", async () => {
    const path = join(dir, "config.yaml");
    await writeFile(
      path,
      [
        "limits:",
        "  max_concurrent_tasks: 3",
        "  max_total_agents: 8",
        "  max_total_sandboxes: 4",
        "",
      ].join("\n"),
      "utf8",
    );
    const config = await loadGlobalConfig(path);
    expect(config.limits.max_concurrent_tasks).toBe(3);
  });
});

describe("finalizeTaskConfig", () => {
  it("rejects an empty name and target list with readable paths", () => {
    expect(() => finalizeTaskConfig({ name: "", targets: [], mode: "single", model: "" })).toThrow(
      /任务配置无效/,
    );
  });

  it("validates a complete config", () => {
    const config = finalizeTaskConfig({
      name: "example",
      targets: ["https://example.com"],
      mode: "multi",
      model: "p/m",
    });
    expect(config).toMatchObject({ version: 1, task: { mode: "multi" } });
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
