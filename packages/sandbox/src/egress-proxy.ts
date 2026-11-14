import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { AttackgraphError } from "@attackgraph/shared";
import type { AuditWriter } from "./audit.js";
import { ScopeGuard, TargetScope } from "./scope.js";

/**
 * SBX-8: per-task forward proxy. Containers on the task's internal network can
 * reach only this proxy; every HTTP request and CONNECT tunnel is checked
 * against the task allowlist before any upstream connection is made.
 */

export interface EgressProxyOptions {
  taskId: string;
  targets: readonly string[];
  /** Address the proxy listens on, normally the internal network gateway. */
  bindHost: string;
  port?: number;
  timeoutMs?: number;
  audit?: AuditWriter;
  now?: () => Date;
}

export interface EgressProxy {
  host: string;
  port: number;
  /** Proxy URL including credentials, for HTTP(S)_PROXY. */
  url: string;
  /** Value for the `Proxy-Authorization` header. */
  authorization: string;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 60_000;

function authorizationFor(token: string): string {
  return `Basic ${Buffer.from(`attackgraph:${token}`, "utf8").toString("base64")}`;
}

function isAuthorized(request: IncomingMessage, expected: string): boolean {
  const value = request.headers["proxy-authorization"];
  if (typeof value !== "string") return false;
  const actual = Buffer.from(value, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function proxyUrl(host: string, port: number, token: string): string {
  const formatted = host.includes(":") ? `[${host}]` : host;
  return `http://attackgraph:${token}@${formatted}:${port}`;
}

function reject(response: ServerResponse, status: number, message: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(message),
    ...(status === 407 ? { "proxy-authenticate": 'Basic realm="attackgraph"' } : {}),
  });
  response.end(message);
}

function parseAuthority(authority: string): { host: string; port: number } | undefined {
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end <= 0) return undefined;
    const host = authority.slice(1, end);
    const rest = authority.slice(end + 1);
    const port = rest.startsWith(":") ? Number(rest.slice(1)) : 443;
    return Number.isInteger(port) && port > 0 && port <= 65_535 ? { host, port } : undefined;
  }
  const separator = authority.lastIndexOf(":");
  if (separator <= 0) return { host: authority, port: 443 };
  const host = authority.slice(0, separator);
  const port = Number(authority.slice(separator + 1));
  return host.length > 0 && Number.isInteger(port) && port > 0 && port <= 65_535
    ? { host, port }
    : undefined;
}

/**
 * Start a proxy bound to `bindHost`. Auth is required even on the internal
 * network so a compromised container cannot use another task's proxy.
 */
export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = randomBytes(24).toString("base64url");
  const expectedAuthorization = authorizationFor(token);
  const guard = new ScopeGuard(
    new TargetScope(options.targets),
    options.audit,
    options.now ?? (() => new Date()),
  );
  const sockets = new Set<Socket>();

  const handleHttp = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!isAuthorized(request, expectedAuthorization)) {
      reject(response, 407, "proxy authentication required");
      return;
    }
    let target: URL;
    try {
      target = new URL(request.url ?? "");
    } catch {
      reject(response, 400, "absolute target URL required");
      return;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      reject(response, 400, "only http/https targets are allowed");
      return;
    }
    try {
      await guard.check(target.toString(), {
        taskId: options.taskId,
        action: "egress.proxy",
        detail: { method: request.method ?? "GET" },
      });
    } catch (error) {
      reject(
        response,
        403,
        error instanceof AttackgraphError ? error.message : "target not allowed",
      );
      return;
    }

    const headers = { ...request.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    delete headers.connection;
    headers.host = target.host;

    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const upstream = send({
      hostname: target.hostname,
      port: target.port.length > 0 ? Number(target.port) : target.protocol === "https:" ? 443 : 80,
      path: `${target.pathname}${target.search}`,
      method: request.method,
      headers,
      timeout: timeoutMs,
    });
    upstream.on("timeout", () => {
      upstream.destroy(new Error("upstream timeout"));
    });
    upstream.on("error", (error) => {
      reject(response, 502, `upstream error: ${error.message}`);
    });
    upstream.on("response", (upstreamResponse) => {
      if (response.headersSent) {
        upstreamResponse.destroy();
        return;
      }
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.statusMessage,
        upstreamResponse.headers,
      );
      upstreamResponse.pipe(response);
      upstreamResponse.on("error", () => response.destroy());
      response.on("close", () => {
        if (!response.writableEnded) upstreamResponse.destroy();
      });
    });
    request.on("aborted", () => upstream.destroy());
    request.pipe(upstream);
  };

  const handleConnect = (request: IncomingMessage, client: Socket, head: Buffer): void => {
    if (!isAuthorized(request, expectedAuthorization)) {
      client.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="attackgraph"\r\n\r\n',
      );
      return;
    }
    const authority = parseAuthority(request.url ?? "");
    if (authority === undefined) {
      client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    void guard
      .check(authority.host, {
        taskId: options.taskId,
        action: "egress.proxy.connect",
        detail: { port: authority.port },
      })
      .then(() => {
        const upstream = netConnect({ host: authority.host, port: authority.port });
        upstream.setTimeout(timeoutMs, () => upstream.destroy());
        upstream.on("error", () => {
          if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        });
        upstream.on("connect", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        client.on("error", () => upstream.destroy());
        client.on("close", () => upstream.destroy());
      })
      .catch((error: unknown) => {
        const reason = error instanceof AttackgraphError ? "Forbidden" : "Bad Gateway";
        client.end(`HTTP/1.1 ${reason === "Forbidden" ? "403" : "502"} ${reason}\r\n\r\n`);
      });
  };

  const server = createServer((request, response) => {
    void handleHttp(request, response).catch((error: unknown) => {
      reject(response, 502, error instanceof Error ? error.message : "proxy error");
    });
  });
  server.on("connect", handleConnect);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, rejectListen) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port ?? 0, options.bindHost);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new AttackgraphError("SANDBOX_ERROR", "无法确定出口代理监听端口");
  }

  return {
    host: options.bindHost,
    port: address.port,
    url: proxyUrl(options.bindHost, address.port, token),
    authorization: expectedAuthorization,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
