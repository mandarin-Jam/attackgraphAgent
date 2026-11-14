import { describe, expect, it } from "vitest";
import { MemoryAuditLog } from "./audit.js";
import { type BrowserPage, type BrowserPort, BrowserRunner, BrowserSession } from "./browser.js";
import { TargetScope } from "./scope.js";

class FakePage implements BrowserPage {
  currentUrl = "about:blank";
  redirectTo: string | undefined;
  closed = false;
  contentValue = "<html>ok</html>";
  titleValue = "Example";
  failContent = false;
  screenshotValue = new Uint8Array([1, 2, 3]);
  clickRedirect: string | undefined;
  clicks: string[] = [];
  types: Array<{ selector: string; text: string; submit?: boolean }> = [];

  async goto(url: string): Promise<void> {
    this.currentUrl = this.redirectTo ?? url;
  }

  async click(selector: string): Promise<void> {
    this.clicks.push(selector);
    if (this.clickRedirect !== undefined) this.currentUrl = this.clickRedirect;
  }

  async type(selector: string, text: string, options?: { submit?: boolean }): Promise<void> {
    this.types.push({
      selector,
      text,
      ...(options?.submit === undefined ? {} : { submit: options.submit }),
    });
  }

  url(): string {
    return this.currentUrl;
  }

  async title(): Promise<string> {
    return this.titleValue;
  }

  async content(): Promise<string> {
    if (this.failContent) throw new Error("page crashed");
    return this.contentValue;
  }

  screenshotOptions: { fullPage?: boolean } | undefined;

  async screenshot(options?: { fullPage?: boolean }): Promise<Uint8Array> {
    this.screenshotOptions = options;
    return this.screenshotValue;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeBrowser implements BrowserPort {
  readonly pages: FakePage[] = [];
  closed = false;
  nextPage = new FakePage();

  async newPage(): Promise<BrowserPage> {
    this.pages.push(this.nextPage);
    return this.nextPage;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function setup(options: { targets?: string[]; audit?: MemoryAuditLog } = {}) {
  const browser = new FakeBrowser();
  const audit = options.audit ?? new MemoryAuditLog();
  const runner = new BrowserRunner({
    browser,
    scope: new TargetScope(options.targets ?? ["example.com", "*.example.org"]),
    taskId: "task-1",
    agentId: "agent-a",
    audit,
    now: () => new Date("2026-11-14T00:00:00.000Z"),
    maxContentBytes: 32,
  });
  return { browser, audit, runner };
}

describe("BrowserRunner", () => {
  it("visits an in-scope page and captures title, content, and screenshot", async () => {
    const { browser, audit, runner } = setup();
    browser.nextPage.redirectTo = "https://example.com/final";
    browser.nextPage.contentValue = "x".repeat(100);

    const result = await runner.visit("https://example.com/page", { screenshot: true });

    expect(result).toMatchObject({
      url: "https://example.com/final",
      title: "Example",
      truncated: true,
      screenshot: new Uint8Array([1, 2, 3]),
    });
    expect(result.content).toHaveLength(32);
    expect(browser.nextPage.closed).toBe(true);
    expect(audit.entries.map((entry) => [entry.action, entry.outcome])).toEqual([
      ["browser.visit", "allowed"],
      ["browser.redirect", "allowed"],
    ]);
  });

  it("rejects out-of-scope targets before creating a page", async () => {
    const { browser, audit, runner } = setup();

    await expect(runner.visit("https://outside.test/")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(browser.pages).toHaveLength(0);
    expect(audit.entries).toEqual([
      expect.objectContaining({ action: "browser.visit", outcome: "denied" }),
    ]);
  });

  it("re-checks redirects and denies escapes from the allowlist", async () => {
    const { browser, audit, runner } = setup();
    browser.nextPage.redirectTo = "https://evil.test/landing";

    await expect(runner.visit("https://example.com/")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { action: "browser.redirect" },
    });
    expect(browser.nextPage.closed).toBe(true);
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["allowed", "denied"]);
  });

  it("rejects non-http targets and invalid limits", async () => {
    const { browser, runner } = setup();

    await expect(runner.visit("file:///etc/passwd")).rejects.toThrow(/http\/https/);
    await expect(runner.visit("https://example.com/", { timeoutMs: 0 })).rejects.toThrow(
      /timeoutMs/,
    );
    await expect(runner.visit("https://example.com/", { maxContentBytes: 1.5 })).rejects.toThrow(
      /maxContentBytes/,
    );
    expect(browser.pages).toHaveLength(0);
  });

  it("closes the page when content collection fails", async () => {
    const { browser, runner } = setup();
    browser.nextPage.failContent = true;

    await expect(runner.visit("https://example.com/")).rejects.toThrow(/page crashed/);
    expect(browser.nextPage.closed).toBe(true);
  });

  it("closes the underlying browser", async () => {
    const { browser, runner } = setup();
    await runner.close();
    expect(browser.closed).toBe(true);
  });
});

function setupSession(options: { targets?: string[] } = {}) {
  const browser = new FakeBrowser();
  const audit = new MemoryAuditLog();
  const session = new BrowserSession({
    browser,
    scope: new TargetScope(options.targets ?? ["example.com"]),
    taskId: "task-1",
    audit,
    now: () => new Date("2026-11-14T00:00:00.000Z"),
    maxContentBytes: 32,
  });
  return { browser, audit, session };
}

describe("BrowserSession", () => {
  it("reuses one page for navigate, click, type, and content", async () => {
    const { browser, audit, session } = setupSession();
    browser.nextPage.contentValue = "x".repeat(100);
    browser.nextPage.clickRedirect = "https://example.com/dashboard";

    const navigated = await session.navigate("https://example.com/login");
    expect(navigated).toMatchObject({ url: "https://example.com/login", truncated: true });
    expect(navigated.content).toHaveLength(32);

    const clicked = await session.click("#login", { waitAfterMs: 0 });
    expect(clicked.url).toBe("https://example.com/dashboard");
    expect(browser.nextPage.clicks).toEqual(["#login"]);

    await session.type("#user", "admin", { submit: true, waitAfterMs: 0 });
    expect(browser.nextPage.types).toEqual([{ selector: "#user", text: "admin", submit: true }]);

    const content = await session.content({ maxContentBytes: 8 });
    expect(content.content).toHaveLength(8);
    expect(browser.pages).toHaveLength(1);
    expect(audit.entries.map((entry) => entry.action)).toEqual([
      "browser.visit",
      "browser.click",
      "browser.redirect",
      "browser.type",
      "browser.content",
    ]);
  });

  it("denies a click that redirects outside the allowlist", async () => {
    const { browser, audit, session } = setupSession();
    browser.nextPage.clickRedirect = "https://evil.test/landing";
    await session.navigate("https://example.com/");

    await expect(session.click("a", { waitAfterMs: 0 })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { action: "browser.redirect" },
    });
    expect(audit.entries.map((entry) => entry.outcome)).toEqual(["allowed", "allowed", "denied"]);
  });

  it("captures screenshots with the requested viewport mode", async () => {
    const { browser, session } = setupSession();
    await session.navigate("https://example.com/");

    const image = await session.screenshot(true);
    expect(image).toEqual(new Uint8Array([1, 2, 3]));
    expect(browser.nextPage.screenshotOptions).toEqual({ fullPage: true });
  });

  it("validates selectors, waits, and limits before touching the page", async () => {
    const { browser, session } = setupSession();
    await expect(session.click("  ")).rejects.toThrow(/选择器/);
    await expect(session.click("#a", { waitAfterMs: -1 })).rejects.toThrow(/waitAfterMs/);
    await expect(session.type("#a", "x", { timeoutMs: 0 })).rejects.toThrow(/timeoutMs/);
    expect(browser.pages).toHaveLength(0);
  });

  it("closes the page and browser", async () => {
    const { browser, session } = setupSession();
    await session.navigate("https://example.com/");
    await session.close();
    expect(browser.nextPage.closed).toBe(true);
    expect(browser.closed).toBe(true);
  });
});
