import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { discoverModels } from "@attackgraph/agent";
import { SeveritySchema } from "@attackgraph/reports";
import {
  AttackgraphError,
  formatZodError,
  isAttackgraphError,
  type ModelCatalog,
  type ModelProviderSettings,
  TaskConfigFileSchema,
} from "@attackgraph/shared";
import { SSE_HEARTBEAT_MS, type SseHub, type SseSink } from "./sse.js";
import { assertUiDir, serveStaticUi } from "./static.js";
import type { TaskService, VulnScope } from "./task-service.js";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

/** SVC-3/INT-6: the local service must never listen on a public interface. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  return normalized === "localhost" || normalized === "::1" || normalized.startsWith("127.");
}

export interface HttpServerOptions {
  host?: string;
  port?: number;
  /** Built UI directory served from the same origin; `/api` always wins. */
  uiDir?: string;
  /** `model` block from `~/.config/attackgraph/config.yaml`. */
  modelConfig?: ModelProviderSettings;
  /** Model discovery override; defaults to the configured provider address. */
  modelCatalog?: () => Promise<ModelCatalog>;
}

export interface StartedHttpServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

function httpStatus(code: string): number {
  switch (code) {
    case "VALIDATION_ERROR":
    case "INVALID_CONFIG":
    case "RULE_CONFIG_ERROR":
      return 400;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
    case "INVALID_STATE":
      return 409;
    default:
      return 500;
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendError(res: ServerResponse, error: unknown): void {
  if (isAttackgraphError(error)) {
    sendJson(res, httpStatus(error.code), { error: error.toJSON() });
    return;
  }

  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { error: { code: "INTERNAL_ERROR", message } });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_JSON_BODY_BYTES) {
      throw new AttackgraphError("VALIDATION_ERROR", "request body is too large", {
        limit: MAX_JSON_BODY_BYTES,
      });
    }
    chunks.push(buffer);
  }

  if (size === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "request body is required");
  }

  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AttackgraphError("VALIDATION_ERROR", "request body is not valid JSON");
  }
  return value;
}

function parseRevision(value: string | null): number | undefined {
  return parseOptionalInt(value, "rev");
}

/** Cancel long-running work when the browser closes/reloads the request. */
function abortSignalFor(req: IncomingMessage, res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => {
    if (!res.writableEnded) controller.abort();
  };
  res.once("close", abort);
  req.once("aborted", abort);
  return controller.signal;
}

function parseVulnScope(value: string | null): VulnScope {
  if (value === null || value === "" || value === "all") return "all";
  if (value === "current") return "current";
  throw new AttackgraphError("VALIDATION_ERROR", "scope must be current or all", { value });
}

function parseOptionalInt(value: string | null, name: string): number | undefined {
  if (value === null || value === "") return undefined;
  if (!/^\d+$/.test(value)) {
    throw new AttackgraphError("VALIDATION_ERROR", `${name} must be a non-negative integer`, {
      value,
    });
  }
  return Number(value);
}

function openSse(
  req: IncomingMessage,
  res: ServerResponse,
  service: TaskService,
  hub: SseHub,
  taskId: string,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  res.write(service.taskStatusFrame(taskId));

  const sink: SseSink = {
    write: (chunk) => res.write(chunk),
    onDrain: (listener) => {
      res.once("drain", listener);
    },
    close: () => {
      res.end();
    },
  };

  const unsubscribe = hub.subscribe(taskId, sink);
  const heartbeat = setInterval(() => hub.heartbeat(taskId), SSE_HEARTBEAT_MS);
  heartbeat.unref?.();

  const cleanup = (): void => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  service: TaskService,
  hub: SseHub,
  uiDir: string | undefined,
  modelCatalog: () => Promise<ModelCatalog>,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const method = req.method ?? "GET";

  // API paths always win, even if a same-named file exists under the UI root.
  const isApi = url.pathname === "/api" || url.pathname.startsWith("/api/");
  if (!isApi) {
    if (uiDir !== undefined) {
      const handled = await serveStaticUi(req, res, uiDir, url.pathname, method);
      if (handled) return;
    }
    throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
  }

  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

  if (method === "GET" && parts.length === 2 && parts[0] === "api" && parts[1] === "health") {
    sendJson(res, 200, { status: "ok" });
    return;
  }

  if (method === "GET" && parts.length === 2 && parts[0] === "api" && parts[1] === "models") {
    sendJson(res, 200, await modelCatalog());
    return;
  }

  if (parts[0] === "api" && parts[1] === "vulnerabilities") {
    if (method !== "GET") {
      throw new AttackgraphError("NOT_FOUND", "method not allowed", { method });
    }
    if (parts.length === 2) {
      const severityRaw = url.searchParams.get("severity");
      const severity =
        severityRaw === null || severityRaw === ""
          ? undefined
          : SeveritySchema.safeParse(severityRaw);
      if (severity !== undefined && !severity.success) {
        throw new AttackgraphError("VALIDATION_ERROR", "invalid severity", { value: severityRaw });
      }
      const q = url.searchParams.get("q") ?? undefined;
      const taskId = url.searchParams.get("taskId") ?? undefined;
      const runDir = url.searchParams.get("runDir") ?? undefined;
      const runsRoot = url.searchParams.get("runsRoot") ?? undefined;
      const limit = parseOptionalInt(url.searchParams.get("limit"), "limit");
      const offset = parseOptionalInt(url.searchParams.get("offset"), "offset");
      const scope = parseVulnScope(url.searchParams.get("scope"));
      sendJson(
        res,
        200,
        service.listVulnerabilities(
          {
            ...(q === undefined ? {} : { q }),
            ...(severity === undefined ? {} : { severity: severity.data }),
            ...(taskId === undefined ? {} : { taskId }),
            ...(runDir === undefined ? {} : { runDir }),
            ...(runsRoot === undefined ? {} : { runsRoot }),
            ...(limit === undefined ? {} : { limit }),
            ...(offset === undefined ? {} : { offset }),
          },
          scope,
        ),
      );
      return;
    }
    if (parts.length === 3 && parts[2] === "stats") {
      sendJson(res, 200, service.vulnerabilityStats(parseVulnScope(url.searchParams.get("scope"))));
      return;
    }
    if (parts.length === 3 && parts[2] !== undefined) {
      sendJson(res, 200, service.getVulnerability(parts[2]));
      return;
    }
    throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
  }

  if (parts[0] !== "api" || parts[1] !== "tasks") {
    throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
  }

  if (parts.length === 2) {
    if (method === "GET") {
      sendJson(res, 200, { tasks: service.listTasks() });
      return;
    }
    if (method === "POST") {
      const parsed = TaskConfigFileSchema.safeParse(await readJsonBody(req));
      if (!parsed.success) {
        throw new AttackgraphError("VALIDATION_ERROR", formatZodError(parsed.error));
      }
      const created = await service.createTask(parsed.data);
      // Creation and startup are one user-facing action: a created task
      // immediately begins executing.
      const record = await service.startTask(created.id);
      sendJson(res, 201, record);
      return;
    }
    throw new AttackgraphError("NOT_FOUND", "method not allowed", { method });
  }

  const taskId = parts[2];
  if (taskId === undefined) {
    throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
  }

  if (parts.length === 3) {
    if (method === "GET") {
      sendJson(res, 200, service.getTask(taskId));
      return;
    }
    if (method === "DELETE") {
      await service.deleteTask(taskId);
      res.writeHead(204);
      res.end();
      return;
    }
    throw new AttackgraphError("NOT_FOUND", "method not allowed", { method });
  }

  if (parts.length === 4 && method === "POST") {
    switch (parts[3]) {
      case "pause":
        sendJson(res, 200, await service.pauseTask(taskId));
        return;
      case "resume":
        sendJson(res, 200, await service.resumeTask(taskId));
        return;
      case "cancel":
        sendJson(res, 200, await service.cancelTask(taskId));
        return;
      default:
        throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
    }
  }

  if (parts.length === 4 && method === "GET" && parts[3] === "stream") {
    // Validate the task before switching protocols.
    service.getTask(taskId);
    openSse(req, res, service, hub, taskId);
    return;
  }

  if (parts.length === 4 && method === "GET" && parts[3] === "chains") {
    sendJson(res, 200, { chains: await service.chains(taskId) });
    return;
  }

  if (parts.length === 4 && method === "GET" && parts[3] === "artifacts") {
    sendJson(res, 200, await service.artifacts(taskId));
    return;
  }

  if (parts.length === 4 && method === "GET" && parts[3] === "reports") {
    sendJson(res, 200, await service.reports(taskId));
    return;
  }

  if (parts.length === 6 && parts[3] === "chains" && parts[5] === "nodes" && method === "POST") {
    const chain = parts[4];
    if (chain === undefined) {
      throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
    }
    sendJson(res, 201, await service.createUserNode(taskId, chain, await readJsonBody(req)));
    return;
  }

  if (
    parts.length === 6 &&
    parts[3] === "chains" &&
    parts[5] === "note-discussions" &&
    method === "POST"
  ) {
    const chain = parts[4];
    if (chain === undefined) {
      throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
    }
    const signal = abortSignalFor(req, res);
    sendJson(
      res,
      201,
      await service.startNoteDiscussion(taskId, chain, await readJsonBody(req), signal),
    );
    return;
  }

  if (
    parts.length === 8 &&
    parts[3] === "chains" &&
    parts[5] === "note-discussions" &&
    parts[7] === "messages" &&
    method === "POST"
  ) {
    const chain = parts[4];
    const sessionId = parts[6];
    if (chain === undefined || sessionId === undefined) {
      throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
    }
    const signal = abortSignalFor(req, res);
    sendJson(
      res,
      200,
      await service.replyNoteDiscussion(taskId, chain, sessionId, await readJsonBody(req), signal),
    );
    return;
  }

  if (
    parts.length === 7 &&
    parts[3] === "chains" &&
    parts[5] === "note-discussions" &&
    method === "DELETE"
  ) {
    const chain = parts[4];
    const sessionId = parts[6];
    if (chain === undefined || sessionId === undefined) {
      throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
    }
    service.endNoteDiscussion(taskId, chain, sessionId);
    res.writeHead(204);
    res.end();
    return;
  }

  if (
    parts.length === 8 &&
    parts[3] === "chains" &&
    parts[5] === "nodes" &&
    parts[7] === "position" &&
    method === "PUT"
  ) {
    const chain = parts[4];
    const nodeId = parts[6];
    if (chain === undefined || nodeId === undefined) {
      throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
    }
    sendJson(
      res,
      200,
      await service.setUserNodePosition(taskId, chain, nodeId, await readJsonBody(req)),
    );
    return;
  }

  if (parts.length === 6 && parts[3] === "chains" && method === "GET") {
    const chain = parts[4];
    const resource = parts[5];
    if (chain === undefined || resource === undefined) {
      throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
    }

    switch (resource) {
      case "graph":
        sendJson(res, 200, await service.graph(taskId, chain));
        return;
      case "layout":
        sendJson(res, 200, await service.layout(taskId, chain));
        return;
      case "svg": {
        const revision = parseRevision(url.searchParams.get("rev"));
        const svg = await service.svg(taskId, chain, revision);
        res.writeHead(200, {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(svg);
        return;
      }
      default:
        throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
    }
  }

  throw new AttackgraphError("NOT_FOUND", "route not found", { path: url.pathname });
}

export function createHttpServer(
  service: TaskService,
  hub: SseHub = service.hub,
  uiDir?: string,
  modelCatalog: () => Promise<ModelCatalog> = discoverModels,
): Server {
  return createServer((req, res) => {
    void route(req, res, service, hub, uiDir, modelCatalog).catch((error: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        res.end();
        return;
      }
      sendError(res, error);
    });
  });
}

export async function startHttpServer(
  service: TaskService,
  options: HttpServerOptions = {},
): Promise<StartedHttpServer> {
  const uiDir = options.uiDir === undefined ? undefined : await assertUiDir(options.uiDir);
  const server = createHttpServer(
    service,
    service.hub,
    uiDir,
    options.modelCatalog ??
      (() =>
        discoverModels(options.modelConfig === undefined ? {} : { config: options.modelConfig })),
  );
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;

  if (!isLoopbackHost(host)) {
    throw new AttackgraphError("VALIDATION_ERROR", "服务仅支持 loopback 地址", { host });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;

  return {
    server,
    url: `http://${host}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}
