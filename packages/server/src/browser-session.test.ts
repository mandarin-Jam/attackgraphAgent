import type { ProcessReadResult } from "@attackgraph/sandbox";
import { describe, expect, it } from "vitest";
import { type BrowserDaemonTransport, CdpBrowserPort } from "./browser-session.js";

/** SBX-3: the CDP port proxies page actions over the sandbox PTY transport. */

interface FakeRequest {
  id: number;
  cmd: string;
  [key: string]: unknown;
}

class FakeTransport implements BrowserDaemonTransport {
  script: string | undefined;
  scriptPath: string | undefined;
  command: string | undefined;
  sessionId = "session-1";
  stopped: string[] = [];
  chunks: string[] = [];
  closed = false;
  running = true;
  onCommand: (request: FakeRequest) => Record<string, unknown> | undefined = () => undefined;

  async writeFile(input: {
    containerId: string;
    path: string;
    content: string;
    mode?: number;
  }): Promise<{ path: string; size: number }> {
    this.script = input.content;
    this.scriptPath = input.path;
    return { path: input.path, size: input.content.length };
  }

  async start(input: {
    containerId: string;
    command: string;
    wait?: boolean;
    maxBufferBytes?: number;
  }) {
    this.command = input.command;
    return {
      sessionId: this.sessionId,
      command: input.command,
      running: this.running,
      startedAt: "2026-11-14T00:00:00.000Z",
      output: "",
      truncated: false,
    };
  }

  async write(_sessionId: string, chars: string) {
    const request = JSON.parse(chars.trim()) as FakeRequest;
    // PTY echo must be ignored by the protocol reader.
    this.chunks.push(`${chars.trim()}\n`);
    const response = this.onCommand(request) ?? {};
    this.chunks.push(`${JSON.stringify({ id: request.id, ok: true, result: response })}\n`);
    return { sessionId: this.sessionId, written: chars.length, running: true };
  }

  read(_sessionId: string): ProcessReadResult {
    return {
      sessionId: this.sessionId,
      running: this.running,
      output: this.chunks.shift() ?? "",
      truncated: false,
    };
  }

  async stop(sessionId: string) {
    this.stopped.push(sessionId);
    this.closed = true;
    return { sessionId, stopped: true };
  }
}

function createPort(transport: FakeTransport) {
  return new CdpBrowserPort({
    transport,
    containerId: async () => "container-1",
    requestTimeoutMs: 500,
  });
}

describe("CdpBrowserPort", () => {
  it("writes the daemon, launches node, and drives a page over JSON lines", async () => {
    const transport = new FakeTransport();
    transport.onCommand = (request) => {
      switch (request.cmd) {
        case "open":
          return { url: "about:blank", title: "" };
        case "goto":
          return { url: request.url, title: "Login", content: "<html>login</html>" };
        case "click":
          return { url: "https://example.com/dashboard", title: "Dash", content: "ok" };
        case "type":
          return { url: "https://example.com/dashboard", title: "Dash", content: "ok" };
        case "content":
          return {
            url: "https://example.com/dashboard",
            title: "Dash",
            content: "<html>dash</html>",
          };
        case "screenshot":
          return { base64: Buffer.from([1, 2, 3]).toString("base64") };
        case "closePage":
          return { closed: true };
        case "shutdown":
          return { closed: true };
        default:
          return undefined;
      }
    };
    const port = createPort(transport);

    const page = await port.newPage();
    expect(transport.script).toContain("remote-debugging-port=0");
    expect(transport.scriptPath).toBe("/tmp/.attackgraph/browser-agent.mjs");
    expect(transport.command).toMatch(/^node '/);

    await page.goto("https://example.com/login", { timeoutMs: 1_000 });
    expect(page.url()).toBe("https://example.com/login");
    expect(await page.title()).toBe("Dash");
    expect(await page.content()).toBe("<html>dash</html>");

    await page.click?.("#login");
    expect(page.url()).toBe("https://example.com/dashboard");
    await page.type?.("#user", "admin", { submit: true });
    expect(page.url()).toBe("https://example.com/dashboard");

    expect(Array.from((await page.screenshot?.({ fullPage: true })) ?? [])).toEqual([1, 2, 3]);
    await page.close();
    await port.close();
    expect(transport.stopped).toEqual(["session-1"]);
  });

  it("surfaces daemon errors with SANDBOX_ERROR", async () => {
    const transport = new FakeTransport();
    transport.onCommand = (request) => {
      if (request.cmd === "goto") throw new Error("导航被拒绝");
      return {};
    };
    const port = createPort(transport);
    const page = await port.newPage();

    await expect(page.goto("https://example.com/")).rejects.toMatchObject({
      code: "SANDBOX_ERROR",
      message: "导航被拒绝",
    });
    await port.close();
  });

  it("fails fast when the daemon exits during startup", async () => {
    const transport = new FakeTransport();
    transport.running = false;
    const port = createPort(transport);

    await expect(port.newPage()).rejects.toMatchObject({ code: "SANDBOX_ERROR" });
    expect(transport.stopped).toEqual([]);
  });
});
