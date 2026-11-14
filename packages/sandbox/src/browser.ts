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
  screenshot?: (options?: { fullPage?: boolean }) => Promise<Uint8Array>;
  click?: (selector: string) => Promise<void>;
  type?: (selector: string, text: string, options?: { submit?: boolean }) => Promise<void>;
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

export interface BrowserSessionSnapshot {
  url: string;
  title: string;
  content: string;
  truncated: boolean;
  durationMs: number;
}

export interface BrowserActionOptions {
  timeoutMs?: number;
  /** Settle time after the action so client-side navigation can start. */
  waitAfterMs?: number;
}

export interface BrowserContentOptions {
  maxContentBytes?: number;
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

const DEFAULT_ACTION_SETTLE_MS = 250;

/**
 * SBX-3 interactive session: keeps one page open so the Agent can navigate,
 * click, type, and inspect the resulting DOM. Every navigation — including a
 * client-side redirect after a click — is re-checked against the task scope.
 */
export class BrowserSession {
  private readonly guard: ScopeGuard;
  private readonly timeoutMs: number;
  private readonly maxContentBytes: number;
  private pageInstance: BrowserPage | undefined;
  private opening: Promise<BrowserPage> | undefined;
  private lastAllowedUrl = "about:blank";

  constructor(private readonly options: BrowserSessionOptions) {
    this.guard = new ScopeGuard(options.scope, options.audit, options.now);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BROWSER_TIMEOUT_MS;
    this.maxContentBytes = options.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
  }

  async navigate(url: string, options: BrowserVisitOptions = {}): Promise<BrowserSessionSnapshot> {
    assertNavigableUrl(url);
    await this.checkScope(url, "browser.visit");
    const timeoutMs = this.requireTimeout(options.timeoutMs);
    const maxContentBytes = this.requireLimit(options.maxContentBytes);

    const page = await this.ensurePage();
    const startedAt = Date.now();
    await page.goto(url, {
      timeoutMs,
      ...(options.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
    });
    const finalUrl = await this.safeUrl(page);
    if (finalUrl !== undefined && finalUrl !== url && finalUrl !== "about:blank") {
      assertNavigableUrl(finalUrl);
      await this.checkScope(finalUrl, "browser.redirect");
    }
    this.lastAllowedUrl = finalUrl ?? url;
    return this.snapshot(page, maxContentBytes, startedAt);
  }

  async click(
    selector: string,
    options: BrowserActionOptions = {},
  ): Promise<BrowserSessionSnapshot> {
    this.assertSelector(selector);
    const waitAfterMs = this.requireWait(options.waitAfterMs);
    const timeoutMs = this.requireTimeout(options.timeoutMs);
    const page = await this.ensurePage();
    if (page.click === undefined) {
      throw new AttackgraphError("SANDBOX_ERROR", "当前浏览器实现不支持点击");
    }
    await this.assertPageInScope("browser.redirect");
    await this.record("browser.click", selector);
    const startedAt = Date.now();
    await withTimeout(page.click(selector), timeoutMs);
    if (waitAfterMs > 0) await sleep(waitAfterMs);
    this.lastAllowedUrl = await this.assertPageInScope("browser.redirect");
    return this.snapshot(page, this.maxContentBytes, startedAt);
  }

  async type(
    selector: string,
    text: string,
    options: BrowserActionOptions & { submit?: boolean } = {},
  ): Promise<BrowserSessionSnapshot> {
    this.assertSelector(selector);
    if (text.length > 65_536) {
      throw new AttackgraphError("VALIDATION_ERROR", "输入内容过长", { length: text.length });
    }
    const waitAfterMs = this.requireWait(options.waitAfterMs);
    const timeoutMs = this.requireTimeout(options.timeoutMs);
    const page = await this.ensurePage();
    if (page.type === undefined) {
      throw new AttackgraphError("SANDBOX_ERROR", "当前浏览器实现不支持输入");
    }
    await this.assertPageInScope("browser.redirect");
    await this.record("browser.type", selector, { length: text.length, submit: options.submit });
    const startedAt = Date.now();
    await withTimeout(
      page.type(selector, text, options.submit === true ? { submit: true } : {}),
      timeoutMs,
    );
    if (waitAfterMs > 0) await sleep(waitAfterMs);
    this.lastAllowedUrl = await this.assertPageInScope("browser.redirect");
    return this.snapshot(page, this.maxContentBytes, startedAt);
  }

  async content(options: BrowserContentOptions = {}): Promise<BrowserSessionSnapshot> {
    const maxContentBytes = this.requireLimit(options.maxContentBytes);
    const page = await this.ensurePage();
    await this.assertPageInScope("browser.redirect");
    await this.record("browser.content", (await this.safeUrl(page)) ?? "about:blank");
    const startedAt = Date.now();
    return this.snapshot(page, maxContentBytes, startedAt);
  }

  async screenshot(fullPage = false): Promise<Uint8Array> {
    const page = await this.ensurePage();
    if (page.screenshot === undefined) {
      throw new AttackgraphError("SANDBOX_ERROR", "当前浏览器实现不支持截图");
    }
    await this.assertPageInScope("browser.redirect");
    await this.record("browser.screenshot", (await this.safeUrl(page)) ?? "about:blank", {
      fullPage,
    });
    return page.screenshot({ fullPage });
  }

  async close(): Promise<void> {
    const page = this.pageInstance;
    this.pageInstance = undefined;
    this.opening = undefined;
    if (page !== undefined) await page.close().catch(() => undefined);
    await this.options.browser.close();
  }

  private ensurePage(): Promise<BrowserPage> {
    if (this.pageInstance !== undefined) return Promise.resolve(this.pageInstance);
    if (this.opening !== undefined) return this.opening;
    this.opening = this.options.browser
      .newPage()
      .then((page) => {
        this.pageInstance = page;
        return page;
      })
      .catch((error: unknown) => {
        this.opening = undefined;
        throw error;
      });
    return this.opening;
  }

  private async checkScope(target: string, action: string): Promise<void> {
    await this.guard.check(target, {
      taskId: this.options.taskId,
      ...(this.options.agentId === undefined ? {} : { agentId: this.options.agentId }),
      action,
    });
  }

  /** Validate the current URL and return it; denies navigation outside scope. */
  private async assertPageInScope(action: string): Promise<string> {
    const page = await this.ensurePage();
    const url = await this.safeUrl(page);
    if (url === undefined || url === "about:blank") return url ?? "about:blank";
    if (url === this.lastAllowedUrl) return url;
    assertNavigableUrl(url);
    await this.checkScope(url, action);
    return url;
  }

  private async safeUrl(page: BrowserPage): Promise<string | undefined> {
    try {
      return page.url();
    } catch {
      return undefined;
    }
  }

  private async snapshot(
    page: BrowserPage,
    maxContentBytes: number,
    startedAt: number,
  ): Promise<BrowserSessionSnapshot> {
    const url = (await this.safeUrl(page)) ?? this.lastAllowedUrl;
    const title = await page.title();
    const content = truncateBytes(await page.content(), maxContentBytes);
    return {
      url,
      title,
      content: content.value,
      truncated: content.truncated,
      durationMs: Date.now() - startedAt,
    };
  }

  private requireTimeout(value: number | undefined): number {
    const timeoutMs = value ?? this.timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "timeoutMs 必须为正数");
    }
    return timeoutMs;
  }

  private requireLimit(value: number | undefined): number {
    const limit = value ?? this.maxContentBytes;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "maxContentBytes 必须为正整数");
    }
    return limit;
  }

  private requireWait(value: number | undefined): number {
    const wait = value ?? DEFAULT_ACTION_SETTLE_MS;
    if (!Number.isFinite(wait) || wait < 0 || wait > 30_000) {
      throw new AttackgraphError("VALIDATION_ERROR", "waitAfterMs 必须在 0–30000 之间");
    }
    return wait;
  }

  private assertSelector(selector: string): void {
    if (selector.trim().length === 0 || selector.length > 2_048) {
      throw new AttackgraphError("VALIDATION_ERROR", "无效的 CSS 选择器", {
        length: selector.length,
      });
    }
  }

  private async record(
    action: string,
    target: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    await this.options.audit?.record({
      ts: (this.options.now ?? (() => new Date()))().toISOString(),
      taskId: this.options.taskId,
      ...(this.options.agentId === undefined ? {} : { agentId: this.options.agentId }),
      action,
      target,
      outcome: "allowed",
      ...(detail === undefined ? {} : { detail }),
    });
  }
}

export type BrowserSessionOptions = BrowserRunnerOptions;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new AttackgraphError("SANDBOX_ERROR", "浏览器操作超时", { timeoutMs })),
      timeoutMs,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
