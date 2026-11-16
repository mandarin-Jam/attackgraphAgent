import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
});

afterEach(async () => {
  delete process.env.ATTACKGRAPH_DB_PATH;
  delete process.env.ATTACKGRAPH_CONFIG_DIR;
  await rm(dir, { recursive: true, force: true });
});

const io = {
  out: (line: string) => out.push(line),
  err: (line: string) => errOut.push(line),
};

describe("runCli", () => {
  it("prints help and exits with a usage code when no command is given", async () => {
    const code = await runCli([], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("AttackGraph CLI");
  });

  it("prints help successfully for --help", async () => {
    const code = await runCli(["--help"], { ...io, cwd: dir });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("attackgraph serve");
  });

  it("rejects unknown commands", async () => {
    const code = await runCli(["bogus"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("未知命令");
  });

  it("rejects unknown options", async () => {
    const code = await runCli(["serve", "--nope"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("未知选项 --nope");
  });

  it("rejects invalid ports", async () => {
    const code = await runCli(["serve", "--port", "http"], { ...io, cwd: dir });
    expect(code).toBe(2);
    expect(errOut.join("\n")).toContain("端口必须是整数");
  });

  it("starts and gracefully stops the service", async () => {
    const code = await runCli(
      [
        "serve",
        "--port",
        "0",
        "--runs-dir",
        join(dir, "runs"),
        "--config",
        join(dir, "missing.yaml"),
      ],
      { ...io, cwd: dir, waitForSignal: async () => "SIGTERM" },
    );

    expect(code).toBe(0);
    expect(out.some((line) => line.includes("AttackGraph 已就绪"))).toBe(true);
    expect(out.some((line) => line.includes("收到 SIGTERM"))).toBe(true);
    expect(out.some((line) => line.includes("AttackGraph 已停止"))).toBe(true);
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
