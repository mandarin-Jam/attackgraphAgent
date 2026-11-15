import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HTTP_CLIENT_SCRIPT } from "./http-client-script.js";
import { NET_CLIENT_SCRIPT } from "./net-client-script.js";

const run = promisify(execFile);

let root: string;
let httpHelper: string;
let netHelper: string;
let server: Server;
let echo: NetServer;
let basePort: number;
let echoPort: number;
let closedPort: number;

async function runHelper(
  script: string,
  name: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const requestPath = join(root, `${name}-request.json`);
  const responsePath = join(root, `${name}-response.json`);
  await writeFile(requestPath, JSON.stringify(input), { encoding: "utf8", mode: 0o644 });
  const result = await run(process.execPath, [script, requestPath, responsePath]);
  expect(result.stderr).toBe("");
  return JSON.parse(await readFile(responsePath, "utf8")) as Record<string, unknown>;
}

async function listenNet(server: NetServer): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-helpers-"));
  httpHelper = join(root, "http-client.mjs");
  netHelper = join(root, "net-client.mjs");
  await writeFile(httpHelper, HTTP_CLIENT_SCRIPT, { encoding: "utf8", mode: 0o644 });
  await writeFile(netHelper, NET_CLIENT_SCRIPT, { encoding: "utf8", mode: 0o644 });

  server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`direct:${request.url}`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  basePort = (server.address() as { port: number }).port;

  echo = createNetServer((socket) => socket.pipe(socket));
  echoPort = await listenNet(echo);

  const scratch = createNetServer();
  closedPort = await listenNet(scratch);
  await new Promise<void>((resolve) => scratch.close(() => resolve()));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => echo.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

describe("http-client.mjs", () => {
  it("requests the target directly", async () => {
    const payload = await runHelper(httpHelper, "http-ok", {
      url: `http://127.0.0.1:${basePort}/hello`,
      method: "GET",
      headers: { accept: "text/plain" },
      timeoutMs: 5_000,
      maxBytes: 64 * 1024,
    });

    expect(payload.error).toBeUndefined();
    expect(payload.status).toBe(200);
    expect(Buffer.from(String(payload.bodyBase64), "base64").toString("utf8")).toBe(
      "direct:/hello",
    );
    expect(payload.truncated).toBe(false);
  });

  it("truncates at maxBytes", async () => {
    const payload = await runHelper(httpHelper, "http-truncated", {
      url: `http://127.0.0.1:${basePort}/hello`,
      method: "GET",
      headers: {},
      timeoutMs: 5_000,
      maxBytes: 2,
    });

    expect(payload.truncated).toBe(true);
    expect(Buffer.from(String(payload.bodyBase64), "base64").toString("utf8")).toBe("di");
  });
});

describe("net-client.mjs", () => {
  it("scans open and closed ports directly", async () => {
    const payload = await runHelper(netHelper, "scan", {
      action: "scan",
      target: { host: "127.0.0.1" },
      ports: [echoPort, closedPort],
      timeoutMs: 3_000,
      concurrency: 2,
    });

    expect(payload.error).toBeUndefined();
    expect(payload.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ port: echoPort, status: "open" }),
        expect.objectContaining({ port: closedPort, status: "closed" }),
      ]),
    );
  });

  it("exchanges raw bytes over a direct connection", async () => {
    const payload = await runHelper(netHelper, "exchange", {
      action: "exchange",
      target: { host: "127.0.0.1", port: echoPort },
      payloadBase64: Buffer.from("hello-tcp\n").toString("base64"),
      idleTimeoutMs: 500,
      timeoutMs: 5_000,
      maxBytes: 65_536,
    });

    expect(payload.connected).toBe(true);
    expect(Buffer.from(String(payload.responseBase64), "base64").toString("utf8")).toBe(
      "hello-tcp\n",
    );
  });

  it("reports a refused connection", async () => {
    const payload = await runHelper(netHelper, "refused", {
      action: "exchange",
      target: { host: "127.0.0.1", port: closedPort },
      idleTimeoutMs: 500,
      timeoutMs: 3_000,
      maxBytes: 1024,
    });

    expect(payload.connected).toBe(false);
    expect(payload.status).toBe("closed");
  });
});
