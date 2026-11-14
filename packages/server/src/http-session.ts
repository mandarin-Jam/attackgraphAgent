import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HttpToolPort, HttpToolRequest, HttpToolResponse } from "@attackgraph/agent";
import { type AuditWriter, ScopeGuard, TargetScope } from "@attackgraph/sandbox";
import { AttackgraphError } from "@attackgraph/shared";

/**
 * SVC-6: task-scoped HTTP session used by the agent's `http_request` tool.
 * It owns cookie state, redirect validation, response bounds, and an
 * append-only request history under the task run directory.
 */

export interface TaskHttpSessionOptions {
  taskId: string;
  targets: readonly string[];
  runDir?: string;
  audit?: AuditWriter;
  fetchImpl?: typeof fetch;
  /** When set, network I/O runs in the sandbox instead of the host process. */
  transport?: HttpTransport;
  now?: () => Date;
  maxRedirects?: number;
}

export interface HttpTransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
}

export interface HttpTransportResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: string;
  truncated: boolean;
}

export type HttpTransport = (request: HttpTransportRequest) => Promise<HttpTransportResponse>;

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiresAt?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 1_048_576;
const DEFAULT_MAX_REDIRECTS = 10;
const HISTORY_PREVIEW_BYTES = 4096;
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
]);

function normalizeMethod(value: string): string {
  return value.trim().toUpperCase();
}

function assertHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AttackgraphError("VALIDATION_ERROR", "无效的请求 URL", { url: value });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AttackgraphError("VALIDATION_ERROR", "HTTP 工具仅允许 http/https", {
      url: value,
      protocol: url.protocol,
    });
  }
  return url;
}

function isExpired(cookie: StoredCookie, now: number): boolean {
  return cookie.expiresAt !== undefined && cookie.expiresAt <= now;
}

function domainMatches(cookie: StoredCookie, host: string): boolean {
  if (cookie.hostOnly) return host === cookie.domain;
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

function parseSetCookie(value: string, requestUrl: URL): StoredCookie | undefined {
  const [pair, ...attributes] = value.split(";");
  const separator = pair?.indexOf("=") ?? -1;
  if (pair === undefined || separator <= 0) return undefined;
  const name = pair.slice(0, separator).trim();
  const rawValue = pair.slice(separator + 1).trim();
  if (name.length === 0) return undefined;

  const host = requestUrl.hostname.toLowerCase();
  let cookie: StoredCookie = {
    name,
    value: rawValue,
    domain: host,
    hostOnly: true,
    path: "/",
    secure: false,
  };
  const now = Date.now();

  for (const attribute of attributes) {
    const [rawKey, ...rest] = attribute.split("=");
    const key = rawKey?.trim().toLowerCase();
    const attributeValue = rest.join("=").trim();
    if (key === "domain" && attributeValue.length > 0) {
      const domain = attributeValue.replace(/^\./, "").toLowerCase();
      if (domain.length > 0) {
        cookie = { ...cookie, domain, hostOnly: false };
      }
    } else if (key === "path" && attributeValue.startsWith("/")) {
      cookie = { ...cookie, path: attributeValue };
    } else if (key === "secure") {
      cookie = { ...cookie, secure: true };
    } else if (key === "max-age") {
      const seconds = Number(attributeValue);
      if (Number.isFinite(seconds)) {
        cookie = { ...cookie, expiresAt: now + seconds * 1000 };
      }
    } else if (key === "expires") {
      const expires = Date.parse(attributeValue);
      if (!Number.isNaN(expires)) cookie = { ...cookie, expiresAt: expires };
    }
  }

  return cookie;
}

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] = SENSITIVE_HEADERS.has(name.toLowerCase()) ? "[redacted]" : value;
  }
  return redacted;
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [name, value] of headers.entries()) {
    record[name] = value;
  }
  const setCookie = headers.getSetCookie();
  if (setCookie.length > 0) record["set-cookie"] = setCookie.join("\n");
  return record;
}

async function readBounded(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (body === null) return { text: "", truncated: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  return { text: merged.toString("utf8"), truncated };
}

export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();

  store(setCookie: readonly string[], requestUrl: URL): void {
    const now = Date.now();
    for (const raw of setCookie) {
      const cookie = parseSetCookie(raw, requestUrl);
      if (cookie === undefined) continue;
      const key = `${cookie.domain}|${cookie.path}|${cookie.name}`;
      if (isExpired(cookie, now)) {
        this.cookies.delete(key);
      } else {
        this.cookies.set(key, cookie);
      }
    }
  }

  header(url: URL): string | undefined {
    const now = Date.now();
    const host = url.hostname.toLowerCase();
    const matches = [...this.cookies.values()]
      .filter((cookie) => !isExpired(cookie, now))
      .filter((cookie) => domainMatches(cookie, host))
      .filter((cookie) => pathMatches(cookie.path, url.pathname || "/"))
      .filter((cookie) => !cookie.secure || url.protocol === "https:")
      .sort((left, right) => right.path.length - left.path.length);

    if (matches.length === 0) return undefined;
    return matches.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }
}

export class TaskHttpSession implements HttpToolPort {
  private readonly guard: ScopeGuard;
  private readonly cookieJar = new CookieJar();
  private readonly fetchImpl: typeof fetch;
  private readonly transport: HttpTransport | undefined;
  private readonly now: () => Date;
  private readonly maxRedirects: number;
  private historyQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: TaskHttpSessionOptions) {
    this.guard = new ScopeGuard(new TargetScope(options.targets), options.audit, options.now);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.transport = options.transport;
    this.now = options.now ?? (() => new Date());
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  }

  async request(input: HttpToolRequest): Promise<HttpToolResponse> {
    const method = normalizeMethod(input.method);
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!/^[A-Z]+$/.test(method)) {
      throw new AttackgraphError("VALIDATION_ERROR", "无效的 HTTP 方法", { method: input.method });
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "timeoutMs 必须为正整数");
    }
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "maxBytes 必须为正整数");
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let current = assertHttpUrl(input.url);
      let currentMethod = method;
      let body = input.body;
      const headers: Record<string, string> = { ...(input.headers ?? {}) };
      const followRedirects = input.followRedirects !== false;

      for (let redirects = 0; ; redirects += 1) {
        await this.guard.check(current.toString(), {
          taskId: this.options.taskId,
          action: redirects === 0 ? "http.request" : "http.redirect",
          detail: { method: currentMethod },
        });

        const outgoing: Record<string, string> = { ...headers };
        const jarCookie = this.cookieJar.header(current);
        const explicitCookie = Object.entries(outgoing).find(
          ([name]) => name.toLowerCase() === "cookie",
        )?.[1];
        const cookie = [jarCookie, explicitCookie]
          .filter((value) => value !== undefined)
          .join("; ");
        if (cookie.length > 0) {
          for (const name of Object.keys(outgoing)) {
            if (name.toLowerCase() === "cookie") delete outgoing[name];
          }
          outgoing.Cookie = cookie;
        }
        if (body !== undefined && (currentMethod === "GET" || currentMethod === "HEAD")) {
          body = undefined;
        }

        let response: HttpTransportResponse;
        try {
          response = await this.send(current.toString(), {
            method: currentMethod,
            headers: outgoing,
            ...(body === undefined ? {} : { body }),
            timeoutMs,
            maxBytes,
            signal: controller.signal,
          });
        } catch (error) {
          if (error instanceof AttackgraphError) throw error;
          if (controller.signal.aborted) {
            throw new AttackgraphError("AGENT_ERROR", `HTTP 请求超时（${timeoutMs}ms）`, {
              url: current.toString(),
              timeoutMs,
            });
          }
          throw new AttackgraphError("AGENT_ERROR", "HTTP 请求失败", {
            url: current.toString(),
            reason: error instanceof Error ? error.message : String(error),
          });
        }

        const responseHeaders = headersToRecord(response.headers);
        this.cookieJar.store(response.headers.getSetCookie(), current);

        const location = response.headers.get("location");
        const isRedirect = response.status >= 300 && response.status < 400 && location !== null;
        if (isRedirect && followRedirects) {
          if (redirects >= this.maxRedirects) {
            throw new AttackgraphError("AGENT_ERROR", "HTTP 重定向次数过多", {
              url: current.toString(),
              maxRedirects: this.maxRedirects,
            });
          }
          const next = new URL(location, current);
          assertHttpUrl(next.toString());
          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && currentMethod === "POST")
          ) {
            currentMethod = "GET";
            body = undefined;
            for (const name of Object.keys(headers)) {
              if (
                name.toLowerCase() === "content-type" ||
                name.toLowerCase() === "content-length"
              ) {
                delete headers[name];
              }
            }
          }
          current = next;
          continue;
        }

        const result: HttpToolResponse = {
          status: response.status,
          statusText: response.statusText,
          finalUrl: current.toString(),
          headers: responseHeaders,
          body: response.body,
          truncated: response.truncated,
          durationMs: Date.now() - startedAt,
        };
        await this.recordHistory({
          method,
          url: input.url,
          finalUrl: result.finalUrl,
          status: result.status,
          durationMs: result.durationMs,
          requestHeaders: redactHeaders(headers),
          responseHeaders: redactHeaders(responseHeaders),
          bodyPreview: result.body.slice(0, HISTORY_PREVIEW_BYTES),
          truncated: result.truncated,
        });
        return result;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async flush(): Promise<void> {
    await this.historyQueue;
  }

  private async send(
    url: string,
    init: {
      method: string;
      headers: Record<string, string>;
      body?: string;
      timeoutMs: number;
      maxBytes: number;
      signal: AbortSignal;
    },
  ): Promise<HttpTransportResponse> {
    if (this.transport !== undefined) {
      return this.transport({
        url,
        method: init.method,
        headers: init.headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        timeoutMs: init.timeoutMs,
        maxBytes: init.maxBytes,
      });
    }
    // LEGACY(host-fetch): 未注入容器 transport 时回退到宿主进程发起请求，
    // 不经过任务出口代理。等工具镜像/Tool Broker 成为唯一路径后删除本分支，
    // 并移除 fetchImpl 选项与对应测试替身。
    const response = await this.fetchImpl(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: "manual",
      signal: init.signal,
    });
    const bounded = await readBounded(response.body, init.maxBytes);
    return {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: bounded.text,
      truncated: bounded.truncated,
    };
  }

  private recordHistory(entry: Record<string, unknown>): Promise<void> {
    if (this.options.runDir === undefined) return Promise.resolve();
    const line = `${JSON.stringify({ ts: this.now().toISOString(), taskId: this.options.taskId, ...entry })}\n`;
    const path = join(this.options.runDir, "http.jsonl");
    const write = this.historyQueue.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, line, { encoding: "utf8", mode: 0o600 });
    });
    this.historyQueue = write.catch(() => undefined);
    return write.catch(() => undefined);
  }
}
