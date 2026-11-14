import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryAuditLog } from "@attackgraph/sandbox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type HttpTransportRequest,
  type HttpTransportResponse,
  TaskHttpSession,
} from "./http-session.js";

let server: Server;
let root: string;
let baseUrl: string;

/** Test-only transport: the production transport is always the sandbox. */
async function localTransport(request: HttpTransportRequest): Promise<HttpTransportResponse> {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(request.body === undefined ? {} : { body: request.body }),
    redirect: "manual",
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  return {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
    body: buffer.subarray(0, request.maxBytes).toString("utf8"),
    truncated: buffer.length > request.maxBytes,
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "attackgraph-http-"));
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/login") {
      response.writeHead(302, {
        location: "/admin",
        "set-cookie": "sid=secret; Path=/; HttpOnly",
      });
      response.end();
      return;
    }
    if (url.pathname === "/admin") {
      const cookie = request.headers.cookie ?? "";
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(cookie.includes("sid=secret") ? "welcome admin" : "forbidden");
      return;
    }
    if (url.pathname === "/redirect") {
      response.writeHead(302, { location: "/admin" });
      response.end();
      return;
    }
    if (url.pathname === "/escape") {
      const port = (server.address() as { port: number }).port;
      response.writeHead(302, { location: `http://localhost:${port}/admin` });
      response.end();
      return;
    }
    if (url.pathname === "/large") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("x".repeat(128));
      return;
    }
    response.writeHead(404);
    response.end("missing");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

describe("TaskHttpSession", () => {
  it("keeps cookies across requests and follows same-scope redirects", async () => {
    const audit = new MemoryAuditLog();
    const session = new TaskHttpSession({
      taskId: "task-1",
      targets: [baseUrl],
      runDir: root,
      audit,
      transport: localTransport,
    });

    const login = await session.request({
      method: "POST",
      url: `${baseUrl}/login`,
      headers: { authorization: "Bearer secret" },
    });
    expect(login.status).toBe(200);
    expect(login.finalUrl).toBe(`${baseUrl}/admin`);
    expect(login.body).toBe("welcome admin");

    const admin = await session.request({ method: "GET", url: `${baseUrl}/admin` });
    expect(admin.body).toBe("welcome admin");

    await session.flush();
    const history = (await readFile(join(root, "http.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ method: "POST", status: 200 });
    expect(history[0]?.requestHeaders).toMatchObject({ authorization: "[redacted]" });
    expect(audit.entries.some((entry) => entry.action === "http.redirect")).toBe(true);
  });

  it("refuses redirects that leave the task scope", async () => {
    const audit = new MemoryAuditLog();
    const session = new TaskHttpSession({
      taskId: "task-1",
      targets: [baseUrl],
      audit,
      transport: localTransport,
    });

    await expect(
      session.request({ method: "GET", url: `${baseUrl}/escape` }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(audit.entries.some((entry) => entry.outcome === "denied")).toBe(true);
  });

  it("truncates large response bodies", async () => {
    const session = new TaskHttpSession({
      taskId: "task-1",
      targets: [baseUrl],
      transport: localTransport,
    });
    const response = await session.request({
      method: "GET",
      url: `${baseUrl}/large`,
      maxBytes: 16,
    });
    expect(response.body).toBe("x".repeat(16));
    expect(response.truncated).toBe(true);
  });

  it("routes network I/O through the injected sandbox transport", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const session = new TaskHttpSession({
      taskId: "task-1",
      targets: [baseUrl],
      transport: async (request) => {
        calls.push({ url: request.url, headers: request.headers });
        const url = new URL(request.url);
        if (url.pathname === "/login") {
          return {
            status: 302,
            statusText: "Found",
            headers: new Headers({
              location: "/admin",
              "set-cookie": "sid=sandbox; Path=/",
            }),
            body: "",
            truncated: false,
          };
        }
        return {
          status: 200,
          statusText: "OK",
          headers: new Headers({ "content-type": "text/plain" }),
          body:
            request.headers.Cookie?.includes("sid=sandbox") === true ? "sandboxed" : "no-cookie",
          truncated: false,
        };
      },
    });

    const response = await session.request({ method: "GET", url: `${baseUrl}/login` });
    expect(response.body).toBe("sandboxed");
    expect(response.finalUrl).toBe(`${baseUrl}/admin`);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.headers.Cookie).toContain("sid=sandbox");
  });

  it("propagates transport truncation", async () => {
    const session = new TaskHttpSession({
      taskId: "task-1",
      targets: [baseUrl],
      transport: async () => ({
        status: 200,
        statusText: "OK",
        headers: new Headers({ "content-type": "text/plain" }),
        body: "xx",
        truncated: true,
      }),
    });
    const response = await session.request({ method: "GET", url: `${baseUrl}/large` });
    expect(response.body).toBe("xx");
    expect(response.truncated).toBe(true);
  });

  it("rejects non-http URLs before any request", async () => {
    const session = new TaskHttpSession({
      taskId: "task-1",
      targets: [baseUrl],
      transport: localTransport,
    });
    await expect(
      session.request({ method: "GET", url: "file:///etc/passwd" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});
