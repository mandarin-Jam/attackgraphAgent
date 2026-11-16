import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDockerPort } from "./docker.js";
import { SANDBOX_WORKSPACE_DIR, SandboxManager } from "./manager.js";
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

const HTTP_SCRIPT = `import { readFileSync, writeFileSync } from "node:fs";
const request = JSON.parse(readFileSync(process.argv[2], "utf8"));
const response = await fetch(request.url, {
  method: request.method,
  headers: request.headers,
});
const body = Buffer.from(await response.arrayBuffer());
writeFileSync(
  process.argv[3],
  JSON.stringify({
    status: response.status,
    body: body.subarray(0, request.maxBytes).toString("base64"),
  }),
);
`;

const TCP_SCRIPT = `import { readFileSync, writeFileSync } from "node:fs";
import net from "node:net";

const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));

function connect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
  });
}

function statusFor(error) {
  return error && error.code === "ECONNREFUSED" ? "closed" : "filtered";
}

if (spec.action === "scan") {
  try {
    const socket = await connect(spec.host, spec.port, spec.timeoutMs);
    socket.destroy();
    writeFileSync(process.argv[3], JSON.stringify({ status: "open" }));
  } catch (error) {
    writeFileSync(process.argv[3], JSON.stringify({ status: statusFor(error) }));
  }
} else {
  try {
    const socket = await connect(spec.host, spec.port, spec.timeoutMs);
    let body = "";
    socket.on("data", (chunk) => {
      body += chunk.toString("utf8");
    });
    socket.write(spec.payload);
    await new Promise((resolve) => setTimeout(resolve, 200));
    socket.destroy();
    writeFileSync(process.argv[3], JSON.stringify({ connected: true, body }));
  } catch (error) {
    writeFileSync(process.argv[3], JSON.stringify({ connected: false, status: statusFor(error) }));
  }
}
`;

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

async function prepareTools(): Promise<{ dir: string; http: string; tcp: string }> {
  const dir = await mkdtemp(join(tmpdir(), "attackgraph-task-tools-"));
  await chmod(dir, 0o755);
  const http = join(dir, "http.mjs");
  const tcp = join(dir, "tcp.mjs");
  await writeFile(http, HTTP_SCRIPT, { encoding: "utf8", mode: 0o644 });
  await writeFile(tcp, TCP_SCRIPT, { encoding: "utf8", mode: 0o644 });
  return { dir, http, tcp };
}

describe.skipIf(!enabled)("per-task network integration", () => {
  it("connects to a host target directly from the container", async () => {
    const taskId = `sbx-task-net-${Date.now()}`;
    const workspace = await mkdtemp(join(tmpdir(), "attackgraph-task-workspace-"));
    const tools = await prepareTools();
    await chmod(workspace, 0o777);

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
          { source: tools.http, target: "/opt/attackgraph/http.mjs", readOnly: true },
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
          maxBytes: 64 * 1024,
        }),
        { encoding: "utf8", mode: 0o644 },
      );

      const runner = new ShellRunner(docker);
      const result = await runner.run({
        containerId: sandbox.id,
        command: "node /opt/attackgraph/http.mjs /workspace/request.json /workspace/response.json",
        workingDir: SANDBOX_WORKSPACE_DIR,
        timeoutMs: 60_000,
      });
      expect(result.exitCode, result.stderr).toBe(0);

      const payload = JSON.parse(await readFile(responsePath, "utf8")) as {
        status?: number;
        body?: string;
        error?: string;
      };
      expect(payload.error).toBeUndefined();
      expect(payload.status).toBe(200);
      expect(Buffer.from(payload.body ?? "", "base64").toString("utf8")).toBe("direct:/hello");
    } finally {
      if (sandboxId !== undefined) await manager.destroy(sandboxId).catch(() => undefined);
      await network?.remove().catch(() => undefined);
      await new Promise<void>((resolve) => target.close(() => resolve()));
      await rm(workspace, { recursive: true, force: true });
      await rm(tools.dir, { recursive: true, force: true });
    }
  }, 180_000);

  it("scans ports and exchanges raw TCP directly", async () => {
    const taskId = `sbx-task-tcp-${Date.now()}`;
    const workspace = await mkdtemp(join(tmpdir(), "attackgraph-task-tcp-workspace-"));
    const tools = await prepareTools();
    await chmod(workspace, 0o777);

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
          { source: tools.tcp, target: "/opt/attackgraph/tcp.mjs", readOnly: true },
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
          command: `node /opt/attackgraph/tcp.mjs /workspace/${name}-request.json /workspace/${name}-response.json`,
          workingDir: SANDBOX_WORKSPACE_DIR,
          timeoutMs: 60_000,
        });
        expect(result.exitCode, result.stderr).toBe(0);
        return JSON.parse(await readFile(responsePath, "utf8")) as Record<string, unknown>;
      };

      const open = await runHelper("open", {
        action: "scan",
        host: HOST_ALIAS,
        port: echoPort,
        timeoutMs: 3_000,
      });
      expect(open.status).toBe("open");

      const closed = await runHelper("closed", {
        action: "scan",
        host: HOST_ALIAS,
        port: 1,
        timeoutMs: 3_000,
      });
      expect(closed.status).toBe("closed");

      const exchange = await runHelper("exchange", {
        action: "exchange",
        host: HOST_ALIAS,
        port: echoPort,
        payload: "hello-tcp\n",
        timeoutMs: 5_000,
      });
      expect(exchange.connected).toBe(true);
      expect(exchange.body).toBe("hello-tcp\n");

      const refused = await runHelper("refused", {
        action: "exchange",
        host: HOST_ALIAS,
        port: 1,
        payload: "",
        timeoutMs: 3_000,
      });
      expect(refused.connected).toBe(false);
      expect(refused.status).toBe("closed");
    } finally {
      if (sandboxId !== undefined) await manager.destroy(sandboxId).catch(() => undefined);
      await network?.remove().catch(() => undefined);
      await new Promise<void>((resolve) => echo.close(() => resolve()));
      await rm(workspace, { recursive: true, force: true });
      await rm(tools.dir, { recursive: true, force: true });
    }
  }, 180_000);
});
