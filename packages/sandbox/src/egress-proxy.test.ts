import { createServer, request as httpRequest, type Server } from "node:http";
import {
  createServer as createNetServer,
  type Server as NetServer,
  connect as netConnect,
  type Socket,
} from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type EgressProxy, startEgressProxy } from "./egress-proxy.js";

let target: Server | undefined;
let echo: NetServer | undefined;
let proxy: EgressProxy | undefined;

function reader(socket: Socket): (size: number) => Promise<Buffer> {
  let buffer = Buffer.alloc(0);
  const waiters: Array<{ size: number; resolve: (value: Buffer) => void }> = [];
  const flush = (): void => {
    while (waiters.length > 0) {
      const waiter = waiters[0];
      if (waiter === undefined || buffer.length < waiter.size) return;
      const value = buffer.subarray(0, waiter.size);
      buffer = buffer.subarray(waiter.size);
      waiters.shift();
      waiter.resolve(value);
    }
  };
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    flush();
  });
  return (size: number) =>
    new Promise<Buffer>((resolve) => {
      waiters.push({ size, resolve });
      flush();
    });
}

interface SocksResult {
  status: number;
  socket: Socket;
  read: (size: number) => Promise<Buffer>;
}

async function socksConnect(
  host: string,
  port: number,
  credentials?: { username: string; password: string },
): Promise<SocksResult> {
  if (proxy === undefined) throw new Error("proxy not started");
  const parsed = new URL(proxy.socksUrl);
  const username = credentials?.username ?? decodeURIComponent(parsed.username);
  const password = credentials?.password ?? decodeURIComponent(parsed.password);
  const socket = netConnect(proxy.socksPort, proxy.socksHost);
  const read = reader(socket);
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  socket.write(Buffer.from([5, 1, 2]));
  const greeting = await read(2);
  if (greeting[0] !== 5 || greeting[1] !== 2) {
    socket.destroy();
    return { status: 0xff, socket, read };
  }
  const user = Buffer.from(username);
  const pass = Buffer.from(password);
  socket.write(
    Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]),
  );
  const auth = await read(2);
  if (auth[1] !== 0) {
    socket.destroy();
    return { status: 1, socket, read };
  }
  const targetHost = Buffer.from(host);
  const request = Buffer.concat([
    Buffer.from([5, 1, 0, 3, targetHost.length]),
    targetHost,
    Buffer.from([(port >> 8) & 0xff, port & 0xff]),
  ]);
  socket.write(request);
  const reply = await read(10);
  return { status: reply[1] ?? 0xff, socket, read };
}

async function startEcho(): Promise<number> {
  const server = createNetServer((socket) => {
    socket.pipe(socket);
  });
  echo = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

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
  await new Promise<void>((resolve) => {
    if (echo === undefined) return resolve();
    echo.close(() => resolve());
  });
  echo = undefined;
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

  it("tunnels arbitrary TCP through SOCKS5 after authentication", async () => {
    const port = await startEcho();
    proxy = await startEgressProxy({
      taskId: "task-socks",
      targets: ["127.0.0.1"],
      bindHost: "127.0.0.1",
    });

    const result = await socksConnect("127.0.0.1", port);
    expect(result.status).toBe(0);
    result.socket.write("ping");
    expect((await result.read(4)).toString("utf8")).toBe("ping");
    result.socket.destroy();
  });

  it("rejects SOCKS5 credentials that do not match the task token", async () => {
    const port = await startEcho();
    proxy = await startEgressProxy({
      taskId: "task-socks",
      targets: ["127.0.0.1"],
      bindHost: "127.0.0.1",
    });

    const result = await socksConnect("127.0.0.1", port, {
      username: "attackgraph",
      password: "wrong",
    });
    expect(result.status).toBe(1);
  });

  it("denies SOCKS5 targets outside the allowlist", async () => {
    const port = await startEcho();
    proxy = await startEgressProxy({
      taskId: "task-socks",
      targets: ["example.com"],
      bindHost: "127.0.0.1",
    });

    const result = await socksConnect("127.0.0.1", port);
    expect(result.status).toBe(2);
  });

  it("denies SOCKS5 ports outside the configured port allowlist", async () => {
    const port = await startEcho();
    proxy = await startEgressProxy({
      taskId: "task-socks",
      targets: ["127.0.0.1"],
      allowedPorts: [1],
      bindHost: "127.0.0.1",
    });

    const result = await socksConnect("127.0.0.1", port);
    expect(result.status).toBe(2);
  });
});
