import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";

let dir: string;
let out: string[];
let errOut: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-cli-"));
  out = [];
  errOut = [];
  process.env.ATTACKGRAPH_DB_PATH = join(dir, "attackgraph.db");
  process.env.ATTACKGRAPH_CONFIG_DIR = join(dir, "config");
  process.env.ATTACKGRAPH_DATA_DIR = join(dir, "data");
});

afterEach(async () => {
  delete process.env.ATTACKGRAPH_DB_PATH;
  delete process.env.ATTACKGRAPH_CONFIG_DIR;
  delete process.env.ATTACKGRAPH_DATA_DIR;
  await rm(dir, { recursive: true, force: true });
});

const io = {
  out: (line: string) => out.push(line),
  err: (line: string) => errOut.push(line),
};

describe("runCli", () => {
  it("prints help successfully for --help", async () => {
    const code = await runCli(["--help"], { ...io, cwd: dir });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("attackgraph [--port");
  });

  it("rejects the removed serve subcommand", async () => {
    const code = await runCli(["serve"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("serve 子命令已移除");
  });

  it("documents attackgraph test and rejects its parameters", async () => {
    expect((await runCli(["--help"], { ...io, cwd: dir }))).toBe(0);
    expect(out.join("\n")).toContain("attackgraph test");

    out.length = 0;
    const code = await runCli(["test", "--model", "x"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("attackgraph test 不接受参数");
  });

  it("rejects unknown commands", async () => {
    const code = await runCli(["bogus"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("未知命令");
  });

  it("rejects unknown options", async () => {
    const code = await runCli(["--nope"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("未知选项 --nope");
  });

  it("rejects invalid ports", async () => {
    const code = await runCli(["--port", "http"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("端口必须是整数");
  });

  it("starts and gracefully stops the service", async () => {
    const code = await runCli(["--port", "0", "--runs-dir", join(dir, "runs")], {
      ...io,
      cwd: dir,
      waitForSignal: async () => "SIGTERM",
    });

    expect(code).toBe(0);
    expect(out.some((line) => line.includes("AttackGraph 已就绪"))).toBe(true);
    expect(out.some((line) => line.includes("收到 SIGTERM"))).toBe(true);
    expect(out.some((line) => line.includes("AttackGraph 已停止"))).toBe(true);
  });

  it("resets the stored model API key", async () => {
    const configDir = join(dir, "config");
    await mkdir(configDir, { recursive: true });
    const configPath = join(configDir, "config.yaml");
    await writeFile(
      configPath,
      [
        "model:",
        "  provider: deepseek",
        "  api_key: sk-secret",
        "  base_url: https://api.deepseek.com/v1",
        "sandbox:",
        "  image: example/toolset:latest",
        "",
      ].join("\n"),
      "utf8",
    );

    const code = await runCli(["config", "reset-api-key"], { ...io, cwd: dir });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("已清除模型 API Key");

    const text = await readFile(configPath, "utf8");
    expect(text).not.toContain("sk-secret");
    expect(text).toContain("provider: deepseek");
    expect(text).toContain("image: example/toolset:latest");

    out.length = 0;
    expect(await runCli(["config", "reset-api-key"], { ...io, cwd: dir })).toBe(0);
    expect(out.join("\n")).toContain("无需重置");
  });

  it("syncs tools.json from the configured image", async () => {
    const code = await runCli(
      ["tools", "sync", "--image", "example/toolset:1"],
      {
        ...io,
        cwd: dir,
        readImageToolCatalog: async () => JSON.stringify({
          version: 1,
          tools: [{ name: "nmap", description: "端口扫描" }],
        }),
      },
    );

    expect(code).toBe(0);
    expect(out.join("\n")).toContain("已写入工具目录");
    const text = await readFile(join(dir, "config", "tools.json"), "utf8");
    expect(text).toContain('"nmap"');
  });

  it("cleans config, data, and task snapshots but keeps the Docker image", async () => {
    const configDir = join(dir, "config");
    const dataDir = join(dir, "data");
    const runsDir = join(dir, "runs");
    await mkdir(configDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(runsDir, "task-1"), { recursive: true });
    await writeFile(join(configDir, "config.yaml"), "sandbox:\n  image: example:1\n", "utf8");
    await writeFile(join(dataDir, "unused.txt"), "x", "utf8");
    await writeFile(join(dir, "attackgraph.db"), "", "utf8");
    await writeFile(join(runsDir, "task-1", "run.json"), "{}", "utf8");

    const dryRun = await runCli(["uninstall"], { ...io, cwd: dir });
    expect(dryRun).toBe(2);
    expect(out.join("\n")).toContain("Docker 镜像不会删除");
    expect(out.join("\n")).toContain("attackgraph uninstall --yes");

    out.length = 0;
    const code = await runCli(["uninstall", "--yes"], { ...io, cwd: dir });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Docker 镜像 gammer0/attackgraph-toolset:latest 未删除");
    expect(out.join("\n")).toContain("npm uninstall -g attackgraph");
    await expect(readFile(join(configDir, "config.yaml"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(runsDir, "task-1", "run.json"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(join(dir, "attackgraph.db"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("imports a runs directory into the global vulnerability index", async () => {
    await mkdir(join(dir, "runs"), { recursive: true });
    const code = await runCli(["index", "scan", "--runs-dir", join(dir, "runs")], {
      ...io,
      cwd: dir,
    });

    expect(code).toBe(0);
    expect(out.join("\n")).toContain("0 条漏洞");
    expect(out.join("\n")).toContain("attackgraph.db");
  });

  it("requires task to be followed by create", async () => {
    const code = await runCli(["task"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("attackgraph task create");
  });
});
