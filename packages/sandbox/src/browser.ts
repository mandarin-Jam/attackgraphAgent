import { AttackgraphError } from "@attackgraph/shared";
import type { AuditWriter } from "./audit.js";
import { ScopeGuard, type TargetScope, targetHost } from "./scope.js";

/**
 * SBX-3: optional browser capability behind a narrow port. The concrete
 * Playwright implementation lives outside this package; the runner enforces
 * SBX-4 scope checks and audits every navigation, including redirects.
 */

export interface BrowserPage {
  goto: (
    url: string,
    options?: { timeoutMs?: number; waitUntil?: "load" | "domcontentloaded" | "networkidle" },
  ) => Promise<void>;
  url: () => string;
  title: () => Promise<string>;
  content: () => Promise<string>;
  screenshot?: () => Promise<Uint8Array>;
  close: () => Promise<void>;
}

export interface BrowserPort {
  newPage: () => Promise<BrowserPage>;
  close: () => Promise<void>;
}

export interface BrowserVisitOptions {
  timeoutMs?: number;
  maxContentBytes?: number;
  screenshot?: boolean;
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
}

export interface BrowserVisitResult {
  url: string;
  title: string;
  content: string;
  truncated: boolean;
  screenshot?: Uint8Array;
  durationMs: number;
}

export interface BrowserRunnerOptions {
  browser: BrowserPort;
  scope: TargetScope;
  taskId: string;
  agentId?: string;
  audit?: AuditWriter;
  timeoutMs?: number;
  maxContentBytes?: number;
  now?: () => Date;
}

export const DEFAULT_BROWSER_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CONTENT_BYTES = 1_048_576;

/** Only HTTP(S) navigation is meaningful for a web target. */
export function assertNavigableUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AttackgraphError("VALIDATION_ERROR", "无效的浏览地址", { url: value });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AttackgraphError("VALIDATION_ERROR", "浏览器仅允许访问 http/https 目标", {
      url: value,
      protocol: url.protocol,
    });
  }
  if (targetHost(value) === undefined) {
    throw new AttackgraphError("VALIDATION_ERROR", "无效的浏览地址", { url: value });
  }
  return url;
}

function truncateBytes(value: string, limit: number): { value: string; truncated: boolean } {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= limit) return { value, truncated: false };
  return { value: buffer.subarray(0, limit).toString("utf8"), truncated: true };
}

export class BrowserRunner {
  private readonly guard: ScopeGuard;
  private readonly timeoutMs: number;
  private readonly maxContentBytes: number;

  constructor(private readonly options: BrowserRunnerOptions) {
    this.guard = new ScopeGuard(options.scope, options.audit, options.now);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS;
    this.maxContentBytes = options.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
  }

  async visit(url: string, options: BrowserVisitOptions = {}): Promise<BrowserVisitResult> {
    assertNavigableUrl(url);
    await this.guard.check(url, {
      taskId: this.options.taskId,
      ...(this.options.agentId === undefined ? {} : { agentId: this.options.agentId }),
      action: "browser.visit",
    });

    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const maxContentBytes = options.maxContentBytes ?? this.maxContentBytes;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "timeoutMs 必须为正数");
    }
    if (!Number.isInteger(maxContentBytes) || maxContentBytes <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "maxContentBytes 必须为正整数");
    }

    const page = await this.options.browser.newPage();
    const startedAt = Date.now();
    try {
      await page.goto(url, {
        timeoutMs,
        ...(options.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
      });

      // A redirect can leave the allowlist; re-check the final URL.
      const finalUrl = page.url() || url;
      if (finalUrl !== url) {
        await this.guard.check(finalUrl, {
          taskId: this.options.taskId,
          ...(this.options.agentId === undefined ? {} : { agentId: this.options.agentId }),
          action: "browser.redirect",
        });
      }

      const title = await page.title();
      const content = truncateBytes(await page.content(), maxContentBytes);
      const screenshot =
        options.screenshot === true && page.screenshot !== undefined
          ? await page.screenshot()
          : undefined;

      return {
        url: finalUrl,
        title,
        content: content.value,
        truncated: content.truncated,
        ...(screenshot === undefined ? {} : { screenshot }),
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await page.close();
    }
  }

  async close(): Promise<void> {
    await this.options.browser.close();
  }
}
