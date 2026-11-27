import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "./client.js";
import {
  browserCommand,
  describeServeError,
  resolveSkillsDir,
  resolveToolsFile,
  runServe,
  type ServeIo,
  startServe,
} from "./serve.js";

describe("browserCommand", () => {
  it("uses a platform-appropriate opener", () => {
    expect(browserCommand("http://127.0.0.1:8787", "win32")).toEqual({
      command: "cmd",
      args: ["/c", "start", "", "http://127.0.0.1:8787"],
    });
    expect(browserCommand("http://127.0.0.1:8787", "darwin")).toEqual({
      command: "open",
      args: ["http://127.0.0.1:8787"],
    });
    expect(browserCommand("http://127.0.0.1:8787", "linux")).toEqual({
      command: "xdg-open",
      args: ["http://127.0.0.1:8787"],
    });
  });
});

describe("resolve per-user paths", () => {
  it("reads skills and the tool catalog only from the config directory", () => {
    const previous = process.env.ATTACKGRAPH_CONFIG_DIR;
    process.env.ATTACKGRAPH_CONFIG_DIR = join(tmpdir(), "attackgraph-config-test");
    try {
      expect(resolveSkillsDir(process.cwd())).toBe(
        join(tmpdir(), "attackgraph-config-test", "skills"),
      );
      expect(resolveToolsFile(process.cwd())).toBe(
        join(tmpdir(), "attackgraph-config-test", "tools.json"),
      );
      expect(resolveSkillsDir(process.cwd(), "./custom")).toBe(join(process.cwd(), "custom"));
    } finally {
      if (previous === undefined) delete process.env.ATTACKGRAPH_CONFIG_DIR;
      else process.env.ATTACKGRAPH_CONFIG_DIR = previous;
    }
  });
});

let dir: string;
let running: Array<{ close: () => Promise<void> }>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "attackgraph-cli-serve-"));
  running = [];
});

afterEach(async () => {
  for (const server of running) await server.close();
  await rm(dir, { recursive: true, force: true });
});

function serveOptions() {
  return {
    port: 0,
    runsDir: join(dir, "runs"),
    vulnDbPath: join(dir, "attackgraph.db"),
    // No real Agent/Docker in these tests; creation still transitions to
    // `running`, but no loop is launched.
    executor: null,
  };
}

describe("startServe", () => {
  it("starts the control plane and answers the health check", async () => {
    const server = await startServe(serveOptions());
    running.push(server);

    const response = await fetch(`${server.url}/api/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(server.runsDir).toBe(join(dir, "runs"));
  });

  it("serves the built UI from the same origin as the API", async () => {
    const uiDir = join(dir, "web");
    await mkdir(uiDir, { recursive: true });
    await writeFile(join(uiDir, "index.html"), '<div id="root"></div>');
    const server = await startServe({ ...serveOptions(), uiDir });
    running.push(server);

    const index = await fetch(`${server.url}/`);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('id="root"');
    expect(server.uiDir).toBe(uiDir);

    const health = await fetch(`${server.url}/api/health`);
    expect(health.status).toBe(200);
  });

  it("creates tasks through the local API", async () => {
    const server = await startServe(serveOptions());
    running.push(server);

    const record = await new ApiClient(server.url).createTask({
      version: 1,
      task: {
        name: "example",
        targets: ["https://example.com"],
        model: "provider/model",
      },
    });
    expect(record.status).toBe("running");
    expect(server.service.listTasks().map((task) => task.id)).toEqual([record.id]);
  });

  it("reports a port that is already in use", async () => {
    const first = await startServe(serveOptions());
    running.push(first);
    const port = Number(new URL(first.url).port);

    const error = await startServe({ ...serveOptions(), port }).catch((caught: unknown) => caught);
    expect(describeServeError(error, "127.0.0.1", port)).toContain("已被占用");
  });

  it("explains permission errors", () => {
    const error = Object.assign(new Error("denied"), { code: "EACCES" });
    expect(describeServeError(error, "127.0.0.1", 80)).toContain("没有权限");
  });
});

describe("runServe", () => {
  it("logs readiness/farewell and shuts down on a signal", async () => {
    const lines: string[] = [];
    const io: ServeIo = {
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      waitForSignal: async () => "SIGINT",
    };

    const code = await runServe(serveOptions(), io);
    expect(code).toBe(0);
    expect(lines.some((line) => line.includes("AttackGraph 已就绪"))).toBe(true);
    expect(lines.some((line) => line.includes("AttackGraph 已停止"))).toBe(true);
  });
});
