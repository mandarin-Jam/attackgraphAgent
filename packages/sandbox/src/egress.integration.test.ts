import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDockerPort } from "./docker.js";
import { createTaskEgressNetwork } from "./egress-network.js";
import { type EgressProxy, startEgressProxy } from "./egress-proxy.js";
import { HTTP_CLIENT_SCRIPT } from "./http-client-script.js";
import { SANDBOX_WORKSPACE_DIR, SandboxManager } from "./manager.js";
import { NET_CLIENT_SCRIPT } from "./net-client-script.js";
import { ShellRunner } from "./shell.js";

/**
 * SBX-8: opt-in Docker integration test for container-initiated HTTP through
 * the host egress proxy. Enable with
 * `ATTACKGRAPH_DOCKER_TESTS=1 pnpm vitest run packages/sandbox/src/egress.integration.test.ts`.
 * The image must contain `node` (default `node:22-alpine`).
 */

const enabled = process.env.ATTACKGRAPH_DOCKER_TESTS === "1";
const image = process.env.ATTACKGRAPH_DOCKER_HTTP_IMAGE ?? "node:22-alpine";
const docker = createDockerPort();

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

async function listenNet(server: NetServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

describe.skipIf(!enabled)("SBX-8 container egress proxy integration", () => {
  it("reaches an allowed target only through the authenticated proxy", async () => {
    const taskId = `sbx-egress-${Date.now()}`;
    const workspace = await mkdtemp(join(tmpdir(), "attackgraph-egress-workspace-"));
    const tools = await mkdtemp(join(tmpdir(), "attackgraph-egress-tools-"));
    // mkdtemp uses 0700; Docker's daemon may map container users outside that.
    await chmod(workspace, 0o777);
    await chmod(tools, 0o755);
    const helper = join(tools, "http-client.mjs");
    await writeFile(helper, HTTP_CLIENT_SCRIPT, { encoding: "utf8", mode: 0o644 });

    const target = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(`egress:${request.url}`);
    });
    const targetPort = await listen(target);

    let proxy: EgressProxy | undefined;
    let network: Awaited<ReturnType<typeof createTaskEgressNetwork>> | undefined;
    const manager = new SandboxManager({
      docker,
      defaultImage: image,
      networkPolicy: { mode: "none", allowedTargets: [] },
      timeoutMs: 60_000,
    });
    let sandboxId: string | undefined;

    try {
      await manager.ensureAvailable();
      network = await createTaskEgressNetwork(docker, taskId);
      proxy = await startEgressProxy({
        taskId,
        targets: ["127.0.0.1"],
        bindHost: network.gateway,
      });

      const sandbox = await manager.create({
        taskId,
        command: ["sleep", "infinity"],
        workingDir: SANDBOX_WORKSPACE_DIR,
        network: network.name,
        mounts: [
          { source: workspace, target: SANDBOX_WORKSPACE_DIR },
          { source: helper, target: "/opt/attackgraph-http-client.mjs", readOnly: true },
        ],
        env: {
          HTTP_PROXY: proxy.url,
          HTTPS_PROXY: proxy.url,
          ALL_PROXY: proxy.url,
          http_proxy: proxy.url,
          https_proxy: proxy.url,
          all_proxy: proxy.url,
          NO_PROXY: "",
          no_proxy: "",
        },
      });
      sandboxId = sandbox.id;
      await manager.start(sandbox.id);

      const requestPath = join(workspace, "request.json");
      const responsePath = join(workspace, "response.json");
      await writeFile(
        requestPath,
        JSON.stringify({
          url: `http://127.0.0.1:${targetPort}/hello`,
          method: "GET",
          headers: { accept: "text/plain" },
          proxy: { host: proxy.host, port: proxy.port, authorization: proxy.authorization },
          timeoutMs: 20_000,
          maxBytes: 64 * 1024,
        }),
        { encoding: "utf8", mode: 0o644 },
      );

      const runner = new ShellRunner(docker);
      const direct = await runner.run({
        containerId: sandbox.id,
        command:
          "node -e \"const s=require('net').connect(80,'1.1.1.1');s.setTimeout(3000,()=>{console.log('blocked');s.destroy()});s.on('error',()=>console.log('blocked'));s.on('connect',()=>{console.log('open');s.destroy()})\"",
        workingDir: SANDBOX_WORKSPACE_DIR,
        timeoutMs: 30_000,
      });
      expect(direct.stdout).toContain("blocked");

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
        "egress:/hello",
      );
    } finally {
      if (sandboxId !== undefined) await manager.destroy(sandboxId).catch(() => undefined);
      await proxy?.close().catch(() => undefined);
      await network?.remove().catch(() => undefined);
      await new Promise<void>((resolve) => target.close(() => resolve()));
      await rm(workspace, { recursive: true, force: true });
      await rm(tools, { recursive: true, force: true });
    }
  }, 180_000);

  it("scans ports and exchanges raw TCP through SOCKS5", async () => {
    const taskId = `sbx-socks-${Date.now()}`;
    const workspace = await mkdtemp(join(tmpdir(), "attackgraph-socks-workspace-"));
    const tools = await mkdtemp(join(tmpdir(), "attackgraph-socks-tools-"));
    await chmod(workspace, 0o777);
    await chmod(tools, 0o755);
    const helper = join(tools, "net-client.mjs");
    await writeFile(helper, NET_CLIENT_SCRIPT, { encoding: "utf8", mode: 0o644 });

    const echo: NetServer = createNetServer((socket) => socket.pipe(socket));
    const echoPort = await listenNet(echo);

    let proxy: EgressProxy | undefined;
    let network: Awaited<ReturnType<typeof createTaskEgressNetwork>> | undefined;
    const manager = new SandboxManager({
      docker,
      defaultImage: image,
      networkPolicy: { mode: "none", allowedTargets: [] },
      timeoutMs: 60_000,
    });
    let sandboxId: string | undefined;

    try {
      await manager.ensureAvailable();
      network = await createTaskEgressNetwork(docker, taskId);
      proxy = await startEgressProxy({
        taskId,
        targets: ["127.0.0.1"],
        allowedPorts: [1, echoPort],
        bindHost: network.gateway,
      });

      const sandbox = await manager.create({
        taskId,
        command: ["sleep", "infinity"],
        workingDir: SANDBOX_WORKSPACE_DIR,
        network: network.name,
        mounts: [
          { source: workspace, target: SANDBOX_WORKSPACE_DIR },
          { source: helper, target: "/opt/attackgraph-net-client.mjs", readOnly: true },
        ],
      });
      sandboxId = sandbox.id;
      await manager.start(sandbox.id);

      const socksProxy = {
        host: proxy.socksHost,
        port: proxy.socksPort,
        username: proxy.socksUsername,
        password: proxy.socksPassword,
      };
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
        target: { host: "127.0.0.1" },
        ports: [echoPort, 1],
        timeoutMs: 3_000,
        concurrency: 2,
        proxy: socksProxy,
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
        target: { host: "127.0.0.1", port: echoPort },
        payloadBase64: Buffer.from("hello-tcp\n").toString("base64"),
        idleTimeoutMs: 500,
        timeoutMs: 5_000,
        maxBytes: 65_536,
        proxy: socksProxy,
      });
      expect(exchange.error).toBeUndefined();
      expect(exchange.connected).toBe(true);
      expect(Buffer.from(String(exchange.responseBase64), "base64").toString("utf8")).toBe(
        "hello-tcp\n",
      );

      const denied = await runHelper("denied", {
        action: "exchange",
        target: { host: "127.0.0.1", port: 2 },
        idleTimeoutMs: 500,
        timeoutMs: 3_000,
        maxBytes: 1024,
        proxy: socksProxy,
      });
      expect(denied.connected).toBe(false);
      expect(denied.status).toBe("filtered");
    } finally {
      if (sandboxId !== undefined) await manager.destroy(sandboxId).catch(() => undefined);
      await proxy?.close().catch(() => undefined);
      await network?.remove().catch(() => undefined);
      await new Promise<void>((resolve) => echo.close(() => resolve()));
      await rm(workspace, { recursive: true, force: true });
      await rm(tools, { recursive: true, force: true });
    }
  }, 180_000);
});
