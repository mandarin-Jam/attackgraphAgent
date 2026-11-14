import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer as createNetServer, connect as netConnect, type Socket } from "node:net";
import { AttackgraphError } from "@attackgraph/shared";
import type { AuditWriter } from "./audit.js";
import { ScopeGuard, TargetScope } from "./scope.js";

/**
 * SBX-8: per-task forward proxy. Containers on the task's internal network can
 * reach only this proxy; every HTTP request, CONNECT tunnel, and SOCKS5 TCP
 * connection is checked against the task allowlist before any upstream
 * connection is made.
 */

export interface EgressProxyOptions {
  taskId: string;
  targets: readonly string[];
  /** Address the proxy listens on, normally the internal network gateway. */
  bindHost: string;
  /** HTTP proxy port; defaults to an ephemeral port. */
  port?: number;
  /** SOCKS5 port; defaults to an ephemeral port. */
  socksPort?: number;
  /** Optional TCP port allowlist; defaults to all ports on allowed hosts. */
  allowedPorts?: readonly number[];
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
  /** SOCKS5 listener, for non-HTTP/non-proxy-aware tooling. */
  socksHost: string;
  socksPort: number;
  socksUsername: string;
  socksPassword: string;
  /** `socks5h://` URL including credentials, for ALL_PROXY. */
  socksUrl: string;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const SOCKS_USERNAME = "attackgraph";
const SOCKS_VERSION = 0x05;
const SOCKS_AUTH_VERSION = 0x01;
const SOCKS_CMD_CONNECT = 0x01;

const SOCKS_REPLY = {
  succeeded: 0x00,
  generalFailure: 0x01,
  notAllowed: 0x02,
  networkUnreachable: 0x03,
  hostUnreachable: 0x04,
  connectionRefused: 0x05,
  commandNotSupported: 0x07,
  addressNotSupported: 0x08,
} as const;

function authorizationFor(token: string): string {
  return `Basic ${Buffer.from(`${SOCKS_USERNAME}:${token}`, "utf8").toString("base64")}`;
}

function isAuthorized(request: IncomingMessage, expected: string): boolean {
  const value = request.headers["proxy-authorization"];
  if (typeof value !== "string") return false;
  const actual = Buffer.from(value, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

function secretEquals(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function formatHost(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

function proxyUrl(host: string, port: number, token: string): string {
  return `http://${SOCKS_USERNAME}:${token}@${formatHost(host)}:${port}`;
}

function socksUrl(host: string, port: number, token: string): string {
  return `socks5h://${SOCKS_USERNAME}:${token}@${formatHost(host)}:${port}`;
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

function socksReply(code: number): Buffer {
  return Buffer.from([SOCKS_VERSION, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
}

function formatIpv6(buffer: Buffer): string {
  const groups: string[] = [];
  for (let index = 0; index < 16; index += 2) {
    groups.push(buffer.readUInt16BE(index).toString(16));
  }
  return groups.join(":");
}

interface SocksRequest {
  host: string;
  port: number;
  rest: Buffer;
}

/**
 * Parse a SOCKS5 CONNECT request. `undefined` means "need more bytes" or an
 * unsupported address type; callers distinguish via the returned status.
 */
function parseSocksRequest(buffer: Buffer): {
  request?: SocksRequest;
  needMore?: boolean;
  unsupported?: boolean;
} {
  if (buffer.length < 4) return { needMore: true };
  const addressType = buffer[3];
  if (addressType === 0x01) {
    if (buffer.length < 10) return { needMore: true };
    const host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
    return {
      request: { host, port: buffer.readUInt16BE(8), rest: buffer.subarray(10) },
    };
  }
  if (addressType === 0x03) {
    if (buffer.length < 5) return { needMore: true };
    const length = buffer[4] ?? 0;
    if (buffer.length < 5 + length + 2) return { needMore: true };
    const host = buffer.subarray(5, 5 + length).toString("utf8");
    const port = buffer.readUInt16BE(5 + length);
    return { request: { host, port, rest: buffer.subarray(5 + length + 2) } };
  }
  if (addressType === 0x04) {
    if (buffer.length < 22) return { needMore: true };
    const host = formatIpv6(buffer.subarray(4, 20));
    return { request: { host, port: buffer.readUInt16BE(20), rest: buffer.subarray(22) } };
  }
  return { unsupported: true };
}

/**
 * Start both listeners bound to `bindHost`. Auth is required even on the
 * internal network so a compromised container cannot use another task's proxy.
 * The SOCKS5 listener enables arbitrary TCP inside the target allowlist; the
 * HTTP listener keeps `http_request`, curl, and other proxy-aware tools on the
 * audited path.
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
  const now = options.now ?? (() => new Date());
  const allowedPorts =
    options.allowedPorts === undefined ? undefined : new Set(options.allowedPorts);
  const sockets = new Set<Socket>();

  const recordDenied = async (host: string, port: number): Promise<void> => {
    await options.audit?.record({
      ts: now().toISOString(),
      taskId: options.taskId,
      action: "egress.socks5",
      target: `${formatHost(host)}:${port}`,
      outcome: "denied",
      detail: { reason: "port not allowed" },
    });
  };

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

  const handleSocks = (client: Socket): void => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    let buffer = Buffer.alloc(0);
    let stage: "greeting" | "auth" | "request" | "closed" = "greeting";
    let pending: Buffer = Buffer.alloc(0);

    const finish = (code: number): void => {
      stage = "closed";
      if (!client.destroyed) client.end(socksReply(code));
    };

    const openUpstream = (request: SocksRequest): void => {
      void (async () => {
        try {
          await guard.check(request.host, {
            taskId: options.taskId,
            action: "egress.socks5",
            detail: { port: request.port },
          });
          if (allowedPorts !== undefined && !allowedPorts.has(request.port)) {
            await recordDenied(request.host, request.port);
            finish(SOCKS_REPLY.notAllowed);
            return;
          }
        } catch {
          finish(SOCKS_REPLY.notAllowed);
          return;
        }

        const upstream = netConnect({ host: request.host, port: request.port });
        upstream.setTimeout(timeoutMs, () => upstream.destroy());
        upstream.on("connect", () => {
          client.write(Buffer.from([SOCKS_VERSION, SOCKS_REPLY.succeeded, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (pending.length > 0) upstream.write(pending);
          client.pipe(upstream);
          upstream.pipe(client);
          client.resume();
        });
        upstream.on("error", (error: NodeJS.ErrnoException) => {
          const code =
            error.code === "ECONNREFUSED"
              ? SOCKS_REPLY.connectionRefused
              : error.code === "EHOSTUNREACH"
                ? SOCKS_REPLY.hostUnreachable
                : SOCKS_REPLY.networkUnreachable;
          if (!client.destroyed) client.end(socksReply(code));
        });
        client.on("error", () => upstream.destroy());
        client.on("close", () => upstream.destroy());
      })();
    };

    client.on("data", (chunk: Buffer) => {
      if (stage === "closed") return;
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (stage === "greeting") {
          if (buffer.length < 2) return;
          if (buffer[0] !== SOCKS_VERSION) {
            client.destroy();
            return;
          }
          const methodCount = buffer[1] ?? 0;
          if (buffer.length < 2 + methodCount) return;
          const methods = buffer.subarray(2, 2 + methodCount);
          buffer = buffer.subarray(2 + methodCount);
          if (!methods.includes(0x02)) {
            client.end(Buffer.from([SOCKS_VERSION, 0xff]));
            stage = "closed";
            return;
          }
          client.write(Buffer.from([SOCKS_VERSION, 0x02]));
          stage = "auth";
          continue;
        }
        if (stage === "auth") {
          if (buffer.length < 2) return;
          if (buffer[0] !== SOCKS_AUTH_VERSION) {
            client.destroy();
            return;
          }
          const usernameLength = buffer[1] ?? 0;
          if (buffer.length < 2 + usernameLength + 1) return;
          const passwordLength = buffer[2 + usernameLength] ?? 0;
          if (buffer.length < 3 + usernameLength + passwordLength) return;
          const username = buffer.subarray(2, 2 + usernameLength).toString("utf8");
          const password = buffer
            .subarray(3 + usernameLength, 3 + usernameLength + passwordLength)
            .toString("utf8");
          buffer = buffer.subarray(3 + usernameLength + passwordLength);
          const allowed = secretEquals(username, SOCKS_USERNAME) && secretEquals(password, token);
          client.write(Buffer.from([SOCKS_AUTH_VERSION, allowed ? 0 : 1]));
          if (!allowed) {
            stage = "closed";
            client.end();
            return;
          }
          stage = "request";
          continue;
        }
        if (stage === "request") {
          if (buffer.length < 4) return;
          if (buffer[0] !== SOCKS_VERSION) {
            client.destroy();
            return;
          }
          if (buffer[1] !== SOCKS_CMD_CONNECT) {
            finish(SOCKS_REPLY.commandNotSupported);
            return;
          }
          const parsed = parseSocksRequest(buffer);
          if (parsed.needMore === true) return;
          if (parsed.unsupported === true || parsed.request === undefined) {
            finish(SOCKS_REPLY.addressNotSupported);
            return;
          }
          pending = parsed.request.rest;
          buffer = Buffer.alloc(0);
          stage = "closed";
          client.pause();
          openUpstream(parsed.request);
          return;
        }
        return;
      }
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

  const socksServer = createNetServer(handleSocks);

  try {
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
    await new Promise<void>((resolve, rejectListen) => {
      const onError = (error: Error): void => {
        socksServer.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = (): void => {
        socksServer.off("error", onError);
        resolve();
      };
      socksServer.once("error", onError);
      socksServer.once("listening", onListening);
      socksServer.listen(options.socksPort ?? 0, options.bindHost);
    });
  } catch (error) {
    server.close();
    socksServer.close();
    throw error;
  }

  const address = server.address();
  const socksAddress = socksServer.address();
  if (
    address === null ||
    typeof address === "string" ||
    socksAddress === null ||
    typeof socksAddress === "string"
  ) {
    server.close();
    socksServer.close();
    throw new AttackgraphError("SANDBOX_ERROR", "无法确定出口代理监听端口");
  }

  return {
    host: options.bindHost,
    port: address.port,
    url: proxyUrl(options.bindHost, address.port, token),
    authorization: expectedAuthorization,
    socksHost: options.bindHost,
    socksPort: socksAddress.port,
    socksUsername: SOCKS_USERNAME,
    socksPassword: token,
    socksUrl: socksUrl(options.bindHost, socksAddress.port, token),
    close: async () => {
      const closed = [
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => socksServer.close(() => resolve())),
      ];
      for (const socket of sockets) socket.destroy();
      await Promise.all(closed);
    },
  };
}
