import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TaskConfigFile } from "@attackgraph/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  finalizeTaskConfig,
  loadGlobalConfig,
  loadTaskConfigFile,
  mergeTaskSpec,
  resetGlobalApiKey,
  resolveConfigPath,
  writeGlobalConfig,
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
      model: "provider/model",
      ...overrides,
    },
  };
}

describe("mergeTaskSpec", () => {
  it("applies defaults when nothing else is configured", () => {
    const spec = mergeTaskSpec();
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

describe("global config", () => {
  it("treats a missing config file as an empty config", async () => {
    await expect(loadGlobalConfig(join(dir, "missing.yaml"))).resolves.toEqual({});
  });

  it("reads and writes sandbox.image", async () => {
    const path = join(dir, "config.yaml");
    await writeGlobalConfig(path, { sandbox: { image: "example/toolset:latest" } });
    await expect(loadGlobalConfig(path)).resolves.toEqual({
      sandbox: { image: "example/toolset:latest" },
    });
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  it("reads and writes the model connection", async () => {
    const path = join(dir, "config.yaml");
    await writeGlobalConfig(path, {
      model: {
        provider: "deepseek",
        api_key: "sk-test",
        base_url: "https://api.deepseek.com/v1",
      },
      sandbox: { image: "example/toolset:latest" },
    });

    await expect(loadGlobalConfig(path)).resolves.toEqual({
      model: {
        provider: "deepseek",
        api_key: "sk-test",
        base_url: "https://api.deepseek.com/v1",
      },
      sandbox: { image: "example/toolset:latest" },
    });
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  it("resets only the model API key and preserves other settings", async () => {
    const path = join(dir, "config.yaml");
    await writeGlobalConfig(path, {
      model: {
        provider: "deepseek",
        api_key: "sk-secret",
        base_url: "https://api.deepseek.com/v1",
      },
      sandbox: { image: "example/toolset:latest" },
    });

    await expect(resetGlobalApiKey(path)).resolves.toBe(true);
    await expect(loadGlobalConfig(path)).resolves.toEqual({
      model: {
        provider: "deepseek",
        base_url: "https://api.deepseek.com/v1",
      },
      sandbox: { image: "example/toolset:latest" },
    });
    await expect(resetGlobalApiKey(path)).resolves.toBe(false);
  });

  it("requires base_url for openai-compatible", async () => {
    const path = join(dir, "config.yaml");
    await expect(
      writeGlobalConfig(path, {
        model: { provider: "openai-compatible", api_key: "sk-test" },
      }),
    ).rejects.toThrow(/base_url/);
  });

  it("rejects unknown fields", async () => {
    const path = join(dir, "config.yaml");
    await writeFile(path, "sandbox:\n  image: img:1\nextra: true\n", "utf8");
    await expect(loadGlobalConfig(path)).rejects.toThrow(/全局配置/);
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
        "  model: provider/model",
        "",
      ].join("\n"),
      "utf8",
    );
    expect(await loadTaskConfigFile(path)).toMatchObject({
      version: 1,
      task: { name: "example" },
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
        "  model: provider/model",
        "",
      ].join("\n"),
      "utf8",
    );
    await expect(loadTaskConfigFile(path)).rejects.toThrow(/task\.targets/);
  });

  it("rejects budget and concurrency blocks", async () => {
    const path = join(dir, "unsupported.yaml");
    await writeFile(
      path,
      [
        "version: 1",
        "task:",
        "  name: example",
        "  targets: [https://example.com]",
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

describe("finalizeTaskConfig", () => {
  it("rejects an empty name and target list with readable paths", () => {
    expect(() => finalizeTaskConfig({ name: "", targets: [], model: "" })).toThrow(
      /任务配置无效/,
    );
  });

  it("validates a complete config", () => {
    const config = finalizeTaskConfig({
      name: "example",
      targets: ["https://example.com"],
      model: "p/m",
    });
    expect(config).toMatchObject({ version: 1, task: { name: "example" } });
  });
});

describe("resolveConfigPath", () => {
  it("defaults to the working-directory task file", () => {
    expect(resolveConfigPath("/tmp/work")).toBe(
      resolve("/tmp/work", "attackgraph-task.yaml"),
    );
  });

  it("resolves explicit relative paths", () => {
    expect(resolveConfigPath("/tmp/work", "conf/task.yaml")).toBe(
      resolve("/tmp/work", "conf/task.yaml"),
    );
  });
});
