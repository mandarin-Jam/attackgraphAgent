import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BootstrapResult,
  bootstrap,
  DEFAULT_TOOLSET_IMAGE,
  hasModelConfig,
} from "./bootstrap.js";
import { loadGlobalConfig } from "./config.js";
import type { Prompter } from "./prompt.js";

let dir: string;
let configDir: string;
let saved: Record<string, string | undefined>;

const MANAGED_ENV = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ATTACKGRAPH_MODEL_BASE_URL",
  "OPENAI_BASE_URL",
  "ATTACKGRAPH_TOOLSET_IMAGE",
];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-bootstrap-"));
  configDir = join(dir, "config");
  saved = Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
  for (const key of MANAGED_ENV) delete process.env[key];
});

afterEach(async () => {
  for (const key of MANAGED_ENV) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(dir, { recursive: true, force: true });
});

function prompter(
  options: { provider?: string; apiKey?: string; baseUrl?: string; image?: string } = {},
): { prompter: Prompter; secretLabels: string[] } {
  const secretLabels: string[] = [];
  return {
    secretLabels,
    prompter: {
      text: async (label, defaultValue) => {
        if (label.includes("Base URL")) return options.baseUrl ?? defaultValue ?? "";
        if (label.startsWith("沙箱镜像")) return options.image ?? defaultValue ?? "";
        return defaultValue ?? "";
      },
      secret: async (label) => {
        secretLabels.push(label);
        return options.apiKey ?? "sk-test";
      },
      list: async (_label, defaults) => defaults,
      choice: async <T extends string>(
        _label: string,
        choices: readonly T[],
        fallback: T,
      ): Promise<T> => {
        const wanted = options.provider;
        return wanted !== undefined && choices.includes(wanted as T) ? (wanted as T) : fallback;
      },
      confirm: async (_label, fallback) => fallback,
    },
  };
}

async function writeConfig(contents: string): Promise<void> {
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "config.yaml"), contents, "utf8");
}

async function run(
  overrides: Partial<Parameters<typeof bootstrap>[0]> = {},
): Promise<BootstrapResult> {
  return bootstrap({
    configDir,
    interactive: false,
    out: () => undefined,
    err: () => undefined,
    ...overrides,
  });
}

describe("bootstrap", () => {
  it("creates the config and skills directories without seeding content", async () => {
    const result = await run();

    expect(result.configDir).toBe(configDir);
    expect(result.skillsDir).toBe(join(configDir, "skills"));
    expect((await stat(result.skillsDir)).isDirectory()).toBe(true);
    await expect(stat(join(result.skillsDir, "toolset"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(configDir, "tools.json"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("keeps user-managed skills untouched", async () => {
    await mkdir(join(configDir, "skills", "web-recon"), { recursive: true });
    await writeFile(join(configDir, "skills", "web-recon", "SKILL.md"), "# edited\n");

    const result = await run();

    await expect(
      readFile(join(result.skillsDir, "web-recon", "SKILL.md"), "utf8"),
    ).resolves.toBe("# edited\n");
  });

  it("configures the model and image in config.yaml interactively", async () => {
    const pulled: string[] = [];
    const fake = prompter({ apiKey: "sk-test", image: "example/toolset:latest" });
    const result = await run({
      interactive: true,
      prompter: fake.prompter,
      imagePuller: async (image) => {
        pulled.push(image);
      },
    });

    const config = await readFile(result.globalConfigFile, "utf8");
    expect(config).toContain("provider: deepseek");
    expect(config).toContain("api_key: sk-test");
    expect(config).toContain("base_url: https://api.deepseek.com/v1");
    expect(config).toContain("image: example/toolset:latest");
    expect(config).not.toContain("DEEPSEEK_API_KEY");
    expect(pulled).toEqual(["example/toolset:latest"]);
    expect(result.model).toEqual({
      provider: "deepseek",
      apiKey: "sk-test",
      baseUrl: "https://api.deepseek.com/v1",
    });
    expect(result.toolsetImage).toBe("example/toolset:latest");
    expect(fake.secretLabels).toEqual(["deepseek API Key（必填，输入不回显）"]);
    if (process.platform !== "win32") {
      expect((await stat(result.globalConfigFile)).mode & 0o777).toBe(0o600);
    }
    await expect(readFile(join(configDir, ".env"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(hasModelConfig(await loadGlobalConfig(result.globalConfigFile))).toBe(true);
  });

  it("requires a base URL for an openai-compatible endpoint", async () => {
    const fake = prompter({
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      image: "",
    });
    const result = await run({
      interactive: true,
      prompter: fake.prompter,
      imagePuller: async () => undefined,
    });

    expect(result.model).toEqual({
      provider: "openai-compatible",
      apiKey: "sk-test",
      baseUrl: "http://127.0.0.1:11434/v1",
    });
    expect(result.toolsetImage).toBeUndefined();
    const config = await readFile(result.globalConfigFile, "utf8");
    expect(config).not.toContain("sandbox:");
  });

  it("treats a model block without api_key as unconfigured", async () => {
    await writeConfig(
      ["model:", "  provider: deepseek", "  base_url: https://api.deepseek.com/v1", ""].join(
        "\n",
      ),
    );

    const result = await run();

    expect(result.model).toBeUndefined();
    expect(hasModelConfig(await loadGlobalConfig(result.globalConfigFile))).toBe(false);
  });

  it("reads the model connection only from config.yaml", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-from-env";
    process.env.OPENAI_API_KEY = "sk-openai-env";
    await writeConfig(["model:", "  provider: openai", "  api_key: sk-from-config", ""].join("\n"));

    const result = await run();

    expect(result.model).toEqual({ provider: "openai", apiKey: "sk-from-config" });
    expect(result.toolsetImage).toBeUndefined();
  });

  it("does not read credentials from a .env file", async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, ".env"), "DEEPSEEK_API_KEY=sk-dotenv\n", "utf8");

    const result = await run();

    expect(result.model).toBeUndefined();
    expect(process.env.DEEPSEEK_API_KEY).toBeUndefined();
  });

  it("treats a config without sandbox.image as a sandbox opt-out", async () => {
    await writeConfig(["model:", "  provider: openai", "  api_key: sk-existing", ""].join("\n"));
    const pulled: string[] = [];
    const result = await run({
      imagePuller: async (image) => {
        pulled.push(image);
      },
    });

    expect(pulled).toEqual([]);
    expect(result.toolsetImage).toBeUndefined();
    expect(result.model?.apiKey).toBe("sk-existing");
  });

  it("preserves an existing sandbox image", async () => {
    await writeConfig(
      [
        "model:",
        "  provider: openai",
        "  api_key: sk-existing",
        "sandbox:",
        "  image: custom/toolset:1",
        "",
      ].join("\n"),
    );

    const result = await run();

    expect(result.toolsetImage).toBe("custom/toolset:1");
    expect(result.model?.provider).toBe("openai");
  });

  it("ignores ATTACKGRAPH_TOOLSET_IMAGE", async () => {
    process.env.ATTACKGRAPH_TOOLSET_IMAGE = "env/ignored:latest";
    await writeConfig(["model:", "  provider: openai", "  api_key: sk-existing", ""].join("\n"));
    const pulled: string[] = [];
    const result = await run({
      imagePuller: async (image) => {
        pulled.push(image);
      },
    });

    expect(pulled).toEqual([]);
    expect(result.toolsetImage).toBeUndefined();
  });

  it("seeds the default image during interactive first-run", async () => {
    const pulled: string[] = [];
    const fake = prompter({ image: DEFAULT_TOOLSET_IMAGE });
    const result = await run({
      interactive: true,
      prompter: fake.prompter,
      imagePuller: async (image) => {
        pulled.push(image);
      },
    });

    expect(pulled).toEqual([DEFAULT_TOOLSET_IMAGE]);
    expect(result.toolsetImage).toBe(DEFAULT_TOOLSET_IMAGE);
  });

  it("rejects an invalid config.yaml", async () => {
    await writeConfig("model:\n  provider: unknown\n  api_key: sk-test\n");
    await expect(run()).rejects.toThrow(/全局配置/);
  });
});
