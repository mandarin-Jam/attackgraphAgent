import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDockerPort } from "./docker.js";
import { HTTP_CLIENT_SCRIPT } from "./http-client-script.js";
import { SANDBOX_WORKSPACE_DIR, SandboxManager } from "./manager.js";
import { NET_CLIENT_SCRIPT } from "./net-client-script.js";
import { ShellRunner } from "./shell.js";
import { createTaskNetwork } from "./task-network.js";

/**
 * Opt-in Docker integration test for per-task bridge networks and direct
 * container egress. Enable with
 * `ATTACKGRAPH_DOCKER_TESTS=1 pnpm vitest run packages/sandbox/src/task-network.integration.test.ts`.
 * The image must contain `node` (default `node:22-alpine`).
 */

const enabled = process.env.ATTACKGRAPH_DOCKER_TESTS === "1";
const image = process.env.ATTACKGRAPH_DOCKER_HTTP_IMAGE ?? "node:22-alpine";
const docker = createDockerPort();
const HOST_ALIAS = "host.docker.internal";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

async function listenNet(server: NetServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

describe.skipIf(!enabled)("per-task network integration", () => {
  it("connects to a host target directly from the container", async () => {
    const taskId = `sbx-task-net-${Date.now()}`;
    const workspace = await mkdtemp(join(tmpdir(), "attackgraph-task-workspace-"));
    const tools = await mkdtemp(join(tmpdir(), "attackgraph-task-tools-"));
    await chmod(workspace, 0o777);
    await chmod(tools, 0o755);
    const helper = join(tools, "http-client.mjs");
    await writeFile(helper, HTTP_CLIENT_SCRIPT, { encoding: "utf8", mode: 0o644 });

    const target = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(`direct:${request.url}`);
    });
    const targetPort = await listen(target);

    let network: Awaited<ReturnType<typeof createTaskNetwork>> | undefined;
    const manager = new SandboxManager({
      docker,
      defaultImage: image,
      timeoutMs: 60_000,
    });
    let sandboxId: string | undefined;

    try {
      await manager.ensureAvailable();
      network = await createTaskNetwork(docker, taskId);
      const raw = docker as unknown as {
        getNetwork(name: string): { inspect(): Promise<{ Internal?: boolean }> };
      };
      const inspected = await raw.getNetwork(network.name).inspect();
      expect(inspected.Internal).not.toBe(true);

      const sandbox = await manager.create({
        taskId,
        command: ["sleep", "infinity"],
        workingDir: SANDBOX_WORKSPACE_DIR,
        network: network.name,
        extraHosts: [`${HOST_ALIAS}:host-gateway`],
        mounts: [
          { source: workspace, target: SANDBOX_WORKSPACE_DIR },
          { source: helper, target: "/opt/attackgraph-http-client.mjs", readOnly: true },
        ],
      });
      sandboxId = sandbox.id;
      await manager.start(sandbox.id);

      const requestPath = join(workspace, "request.json");
      const responsePath = join(workspace, "response.json");
      await writeFile(
        requestPath,
        JSON.stringify({
          url: `http://${HOST_ALIAS}:${targetPort}/hello`,
          method: "GET",
          headers: { accept: "text/plain" },
          timeoutMs: 20_000,
          maxBytes: 64 * 1024,
        }),
        { encoding: "utf8", mode: 0o644 },
      );

      const runner = new ShellRunner(docker);
      const result = await runner.run({
        containerId: sandbox.id,
        command:
          "node /opt/attackgraph-http-client.mjs /workspace/request.json /workspace/response.json",
        workingDir: SANDBOX_WORKSPACE_DIR,
        timeoutMs: 60_000,
      });
      expect(result.exitCode, result.stderr).toBe(0);

      const payload = JSON.parse(await readFile(responsePath, "utf8")) as {
        status?: number;
        bodyBase64?: string;
        error?: string;
      };
      expect(payload.error).toBeUndefined();
      expect(payload.status).toBe(200);
      expect(Buffer.from(payload.bodyBase64 ?? "", "base64").toString("utf8")).toBe(
        "direct:/hello",
      );
    } finally {
      if (sandboxId !== undefined) await manager.destroy(sandboxId).catch(() => undefined);
      await network?.remove().catch(() => undefined);
      await new Promise<void>((resolve) => target.close(() => resolve()));
      await rm(workspace, { recursive: true, force: true });
      await rm(tools, { recursive: true, force: true });
    }
  }, 180_000);

  it("scans ports and exchanges raw TCP directly", async () => {
    const taskId = `sbx-task-tcp-${Date.now()}`;
    const workspace = await mkdtemp(join(tmpdir(), "attackgraph-task-tcp-workspace-"));
    const tools = await mkdtemp(join(tmpdir(), "attackgraph-task-tcp-tools-"));
    await chmod(workspace, 0o777);
    await chmod(tools, 0o755);
    const helper = join(tools, "net-client.mjs");
    await writeFile(helper, NET_CLIENT_SCRIPT, { encoding: "utf8", mode: 0o644 });

    const echo: NetServer = createNetServer((socket) => socket.pipe(socket));
    const echoPort = await listenNet(echo);

    let network: Awaited<ReturnType<typeof createTaskNetwork>> | undefined;
    const manager = new SandboxManager({
      docker,
      defaultImage: image,
      timeoutMs: 60_000,
    });
    let sandboxId: string | undefined;

    try {
      await manager.ensureAvailable();
      network = await createTaskNetwork(docker, taskId);

      const sandbox = await manager.create({
        taskId,
        command: ["sleep", "infinity"],
        workingDir: SANDBOX_WORKSPACE_DIR,
        network: network.name,
        extraHosts: [`${HOST_ALIAS}:host-gateway`],
        mounts: [
          { source: workspace, target: SANDBOX_WORKSPACE_DIR },
          { source: helper, target: "/opt/attackgraph-net-client.mjs", readOnly: true },
        ],
      });
      sandboxId = sandbox.id;
      await manager.start(sandbox.id);

      const runner = new ShellRunner(docker);
      const runHelper = async (name: string, input: unknown): Promise<Record<string, unknown>> => {
        const requestPath = join(workspace, `${name}-request.json`);
        const responsePath = join(workspace, `${name}-response.json`);
        await writeFile(requestPath, JSON.stringify(input), { encoding: "utf8", mode: 0o644 });
        const result = await runner.run({
          containerId: sandbox.id,
          command: `node /opt/attackgraph-net-client.mjs /workspace/${name}-request.json /workspace/${name}-response.json`,
          workingDir: SANDBOX_WORKSPACE_DIR,
          timeoutMs: 60_000,
        });
        expect(result.exitCode, result.stderr).toBe(0);
        return JSON.parse(await readFile(responsePath, "utf8")) as Record<string, unknown>;
      };

      const scan = await runHelper("scan", {
        action: "scan",
        target: { host: HOST_ALIAS },
        ports: [echoPort, 1],
        timeoutMs: 3_000,
        concurrency: 2,
      });
      expect(scan.error).toBeUndefined();
      expect(scan.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ port: echoPort, status: "open" }),
          expect.objectContaining({ port: 1, status: "closed" }),
        ]),
      );

      const exchange = await runHelper("exchange", {
        action: "exchange",
        target: { host: HOST_ALIAS, port: echoPort },
        payloadBase64: Buffer.from("hello-tcp\n").toString("base64"),
        idleTimeoutMs: 500,
        timeoutMs: 5_000,
        maxBytes: 65_536,
      });
      expect(exchange.error).toBeUndefined();
      expect(exchange.connected).toBe(true);
      expect(Buffer.from(String(exchange.responseBase64), "base64").toString("utf8")).toBe(
        "hello-tcp\n",
      );

      const refused = await runHelper("refused", {
        action: "exchange",
        target: { host: HOST_ALIAS, port: 1 },
        idleTimeoutMs: 500,
        timeoutMs: 3_000,
        maxBytes: 1024,
      });
      expect(refused.connected).toBe(false);
      expect(refused.status).toBe("closed");
    } finally {
      if (sandboxId !== undefined) await manager.destroy(sandboxId).catch(() => undefined);
      await network?.remove().catch(() => undefined);
      await new Promise<void>((resolve) => echo.close(() => resolve()));
      await rm(workspace, { recursive: true, force: true });
      await rm(tools, { recursive: true, force: true });
    }
  }, 180_000);
});
