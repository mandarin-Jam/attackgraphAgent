import { createServer, request as httpRequest, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { type EgressProxy, startEgressProxy } from "./egress-proxy.js";

let target: Server | undefined;
let proxy: EgressProxy | undefined;

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

async function startTarget(): Promise<number> {
  target = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`target:${request.url}`);
  });
  return listen(target);
}

function getThroughProxy(
  url: string,
  authorization?: string,
): Promise<{
  status: number;
  body: string;
}> {
  if (proxy === undefined) throw new Error("proxy not started");
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: proxy?.host,
        port: proxy?.port,
        method: "GET",
        path: url,
        headers: authorization === undefined ? {} : { "Proxy-Authorization": authorization },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  await new Promise<void>((resolve) => {
    if (target === undefined) return resolve();
    target.close(() => resolve());
  });
  target = undefined;
});

describe("startEgressProxy", () => {
  it("forwards allowed requests after proxy authentication", async () => {
    const port = await startTarget();
    proxy = await startEgressProxy({
      taskId: "task-proxy",
      targets: ["127.0.0.1"],
      bindHost: "127.0.0.1",
    });

    const response = await getThroughProxy(`http://127.0.0.1:${port}/hello`, proxy.authorization);
    expect(response.status).toBe(200);
    expect(response.body).toBe("target:/hello");
  });

  it("rejects requests without credentials or outside the allowlist", async () => {
    const port = await startTarget();
    proxy = await startEgressProxy({
      taskId: "task-proxy",
      targets: ["example.com"],
      bindHost: "127.0.0.1",
    });

    const unauthenticated = await getThroughProxy(`http://127.0.0.1:${port}/hello`);
    expect(unauthenticated.status).toBe(407);
    const denied = await getThroughProxy(`http://127.0.0.1:${port}/hello`, proxy.authorization);
    expect(denied.status).toBe(403);
  });

  it("tunnels CONNECT only to allowlisted hosts", async () => {
    const port = await startTarget();
    proxy = await startEgressProxy({
      taskId: "task-proxy",
      targets: ["127.0.0.1"],
      bindHost: "127.0.0.1",
    });

    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest({
        host: proxy?.host,
        port: proxy?.port,
        method: "CONNECT",
        path: `127.0.0.1:${port}`,
        headers: { "Proxy-Authorization": proxy?.authorization ?? "" },
      });
      request.on("connect", (response, socket) => {
        let body = "";
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => {
          body += chunk;
        });
        socket.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        socket.write(
          `GET /tunnel HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
        );
      });
      request.on("error", reject);
      request.end();
    });

    expect(result.status).toBe(200);
    expect(result.body).toContain("target:/tunnel");
  });
});
