import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrap,
  DEFAULT_TOOLSET_IMAGE,
  hasModelApiKey,
  loadConfigEnv,
  writeEnvFile,
} from "./bootstrap.js";
import { loadGlobalConfig } from "./config.js";
import type { Prompter } from "./prompt.js";

let dir: string;
let configDir: string;
let bundled: string;
let saved: Record<string, string | undefined>;

const MANAGED_ENV = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ATTACKGRAPH_MODEL_BASE_URL",
  "ATTACKGRAPH_TOOLSET_IMAGE",
  "ATTACKGRAPH_BUNDLED_SKILLS_DIR",
];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-bootstrap-"));
  configDir = join(dir, "config");
  bundled = join(dir, "bundled-skills");
  await mkdir(join(bundled, "web-recon"), { recursive: true });
  await writeFile(join(bundled, "web-recon", "SKILL.md"), "# recon\n");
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

function prompter(): { prompter: Prompter; secretLabels: string[] } {
  const texts = ["https://api.example/v1", "example/toolset:latest"];
  const secretLabels: string[] = [];
  return {
    secretLabels,
    prompter: {
      text: async () => texts.shift() ?? "",
      secret: async (label) => {
        secretLabels.push(label);
        return "sk-test";
      },
      list: async (_label, defaults) => defaults,
      choice: async (_label, _choices, fallback) => fallback,
      confirm: async (_label, fallback) => fallback,
    },
  };
}

describe("bootstrap", () => {
  it("creates the config directory and seeds editable skills on first run", async () => {
    const result = await bootstrap({
      configDir,
      bundledSkillsDir: bundled,
      interactive: false,
      out: () => undefined,
      err: () => undefined,
    });

    expect(result.firstRun).toBe(true);
    expect(result.configDir).toBe(configDir);
    expect(result.skillsDir).toBe(join(configDir, "skills"));
    await expect(
      readFile(join(configDir, "skills", "web-recon", "SKILL.md"), "utf8"),
    ).resolves.toBe("# recon\n");
  });

  it("does not overwrite user edits when skills already exist", async () => {
    await mkdir(join(configDir, "skills", "web-recon"), { recursive: true });
    await writeFile(join(configDir, "skills", "web-recon", "SKILL.md"), "# edited\n");

    const result = await bootstrap({
      configDir,
      bundledSkillsDir: bundled,
      interactive: false,
      out: () => undefined,
      err: () => undefined,
    });

    expect(result.firstRun).toBe(false);
    await expect(
      readFile(join(configDir, "skills", "web-recon", "SKILL.md"), "utf8"),
    ).resolves.toBe("# edited\n");
  });

  it("configures the API key and pulls the image interactively", async () => {
    const pulled: string[] = [];
    const fake = prompter();
    const result = await bootstrap({
      configDir,
      bundledSkillsDir: bundled,
      interactive: true,
      prompter: fake.prompter,
      imagePuller: async (image) => {
        pulled.push(image);
      },
      out: () => undefined,
      err: () => undefined,
    });

    const env = await readFile(result.envFile, "utf8");
    expect(env).toContain('DEEPSEEK_API_KEY="sk-test"');
    expect(env).toContain('ATTACKGRAPH_MODEL_BASE_URL="https://api.example/v1"');
    expect(env).not.toContain("ATTACKGRAPH_TOOLSET_IMAGE");
    const config = await readFile(result.globalConfigFile, "utf8");
    expect(config).toContain("image: example/toolset:latest");
    expect(pulled).toEqual(["example/toolset:latest"]);
    expect(result.toolsetImage).toBe("example/toolset:latest");
    expect(fake.secretLabels).toEqual(["DEEPSEEK_API_KEY（必填，输入不回显）"]);
    expect((await stat(result.envFile)).mode & 0o777).toBe(0o600);
    expect(hasModelApiKey()).toBe(true);
  });

  it("pulls and persists the default image when an API key is already configured", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-existing";
    const pulled: string[] = [];
    const result = await bootstrap({
      configDir,
      bundledSkillsDir: bundled,
      interactive: false,
      imagePuller: async (image) => {
        pulled.push(image);
      },
      out: () => undefined,
      err: () => undefined,
    });

    expect(pulled).toEqual([DEFAULT_TOOLSET_IMAGE]);
    const config = await readFile(result.globalConfigFile, "utf8");
    expect(config).toContain(`image: ${DEFAULT_TOOLSET_IMAGE}`);
    expect(result.toolsetImage).toBe(DEFAULT_TOOLSET_IMAGE);
    await expect(readFile(result.envFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("seeds the default config for an existing install without config.yaml", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-existing";
    await mkdir(join(configDir, "skills"), { recursive: true });
    const pulled: string[] = [];
    const result = await bootstrap({
      configDir,
      bundledSkillsDir: bundled,
      interactive: false,
      imagePuller: async (image) => {
        pulled.push(image);
      },
      out: () => undefined,
      err: () => undefined,
    });

    expect(result.firstRun).toBe(false);
    expect(pulled).toEqual([DEFAULT_TOOLSET_IMAGE]);
    await expect(loadGlobalConfig(result.globalConfigFile)).resolves.toEqual({
      sandbox: { image: DEFAULT_TOOLSET_IMAGE },
    });
  });

  it("treats a config without sandbox.image as a sandbox opt-out", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-existing";
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, "config.yaml"), "{}\n");
    const pulled: string[] = [];
    const result = await bootstrap({
      configDir,
      bundledSkillsDir: bundled,
      interactive: false,
      imagePuller: async (image) => {
        pulled.push(image);
      },
      out: () => undefined,
      err: () => undefined,
    });

    expect(pulled).toEqual([]);
    expect(result.toolsetImage).toBeUndefined();
  });

  it("ignores ATTACKGRAPH_TOOLSET_IMAGE", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-existing";
    process.env.ATTACKGRAPH_TOOLSET_IMAGE = "env/ignored:latest";
    const pulled: string[] = [];
    const result = await bootstrap({
      configDir,
      bundledSkillsDir: bundled,
      interactive: false,
      imagePuller: async (image) => {
        pulled.push(image);
      },
      out: () => undefined,
      err: () => undefined,
    });

    expect(pulled).toEqual([DEFAULT_TOOLSET_IMAGE]);
    expect(result.toolsetImage).toBe(DEFAULT_TOOLSET_IMAGE);
    const config = await readFile(result.globalConfigFile, "utf8");
    expect(config).not.toContain("env/ignored:latest");
  });

  it("keeps existing .env values and comments when updating", async () => {
    await mkdir(configDir, { recursive: true });
    const envFile = join(configDir, ".env");
    await writeFile(envFile, "# keep\nOPENAI_API_KEY=old\n");
    await chmod(envFile, 0o600);

    await writeEnvFile(envFile, { OPENAI_API_KEY: "new" });

    const env = await readFile(envFile, "utf8");
    expect(env).toContain("# keep");
    expect(env).toContain('OPENAI_API_KEY="new"');
    expect(env).not.toContain("OPENAI_API_KEY=old");
  });

  it("loads global env without overriding process env", async () => {
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, ".env"), "DEEPSEEK_API_KEY=from-file\n");
    process.env.DEEPSEEK_API_KEY = "from-process";

    expect(loadConfigEnv(configDir)).toBe(true);
    expect(process.env.DEEPSEEK_API_KEY).toBe("from-process");
  });
});
