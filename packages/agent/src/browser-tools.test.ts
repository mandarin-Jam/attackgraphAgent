import { RunContext } from "@openai/agents";
import { describe, expect, it } from "vitest";
import {
  BROWSER_CLICK_TOOL,
  BROWSER_CONTENT_TOOL,
  BROWSER_NAVIGATE_TOOL,
  BROWSER_SCREENSHOT_TOOL,
  BROWSER_TYPE_TOOL,
  type BrowserToolPort,
  createBrowserTools,
} from "./browser-tools.js";

/** AGT-10: browser tools forward bounded inputs to the sandbox port. */

function snapshot(url = "https://example.com/") {
  return { url, title: "Example", content: "<html></html>", truncated: false, durationMs: 3 };
}

describe("browser Agent tools", () => {
  it("exposes all browser tools and forwards their inputs", async () => {
    const calls: Array<[string, unknown]> = [];
    const port: BrowserToolPort = {
      navigate: async (input) => {
        calls.push(["navigate", input]);
        return snapshot(input.url);
      },
      click: async (input) => {
        calls.push(["click", input]);
        return snapshot("https://example.com/next");
      },
      type: async (input) => {
        calls.push(["type", input]);
        return snapshot();
      },
      content: async (input) => {
        calls.push(["content", input]);
        return snapshot();
      },
      screenshot: async (input) => {
        calls.push(["screenshot", input]);
        return { path: "browser/shot.png", size: 3, fullPage: input?.fullPage === true };
      },
    };
    const tools = createBrowserTools(port);
    expect(tools.map((entry) => entry.name)).toEqual([
      BROWSER_NAVIGATE_TOOL,
      BROWSER_CLICK_TOOL,
      BROWSER_TYPE_TOOL,
      BROWSER_CONTENT_TOOL,
      BROWSER_SCREENSHOT_TOOL,
    ]);

    const context = new RunContext();
    const navigated = await tools[0]?.invoke(
      context,
      JSON.stringify({
        url: "https://example.com/login",
        waitUntil: "networkidle",
        timeoutMs: 5000,
      }),
    );
    expect(JSON.parse(String(navigated))).toMatchObject({ url: "https://example.com/login" });

    await tools[1]?.invoke(context, JSON.stringify({ selector: "#login", waitAfterMs: 100 }));
    await tools[2]?.invoke(
      context,
      JSON.stringify({ selector: "#user", text: "admin", submit: true }),
    );
    await tools[3]?.invoke(context, JSON.stringify({ maxContentBytes: 1024 }));
    const shot = await tools[4]?.invoke(context, JSON.stringify({ fullPage: true }));

    expect(JSON.parse(String(shot))).toMatchObject({ path: "browser/shot.png", fullPage: true });
    expect(calls).toEqual([
      ["navigate", { url: "https://example.com/login", waitUntil: "networkidle", timeoutMs: 5000 }],
      ["click", { selector: "#login", waitAfterMs: 100 }],
      ["type", { selector: "#user", text: "admin", submit: true }],
      ["content", { maxContentBytes: 1024 }],
      ["screenshot", { fullPage: true }],
    ]);
  });

  it("rejects malformed input without calling the port", async () => {
    let called = false;
    const tools = createBrowserTools({
      navigate: async () => {
        called = true;
        return snapshot();
      },
      click: async () => {
        called = true;
        return snapshot();
      },
      type: async () => {
        called = true;
        return snapshot();
      },
      content: async () => {
        called = true;
        return snapshot();
      },
      screenshot: async () => {
        called = true;
        return { path: "x", size: 0, fullPage: false };
      },
    });

    const result = await tools[0]?.invoke(new RunContext(), JSON.stringify({ url: "" }));
    expect(String(result)).toContain("error");
    expect(called).toBe(false);
  });
});
