import { describe, expect, it } from "vitest";
import { MemoryAuditLog } from "./audit.js";
import { type BrowserPage, type BrowserPort, BrowserRunner } from "./browser.js";
import { TargetScope } from "./scope.js";

class FakePage implements BrowserPage {
  currentUrl = "about:blank";
  redirectTo: string | undefined;
  closed = false;
  contentValue = "<html>ok</html>";
  titleValue = "Example";
  failContent = false;
  screenshotValue = new Uint8Array([1, 2, 3]);

  async goto(url: string): Promise<void> {
    this.currentUrl = this.redirectTo ?? url;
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

  async screenshot(): Promise<Uint8Array> {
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
