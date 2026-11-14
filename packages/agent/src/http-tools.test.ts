import { RunContext } from "@openai/agents";
import { describe, expect, it } from "vitest";
import { createHttpTools, HTTP_TOOL } from "./http-tools.js";

describe("http_request tool", () => {
  it("forwards a structured request to the session port", async () => {
    const requests: unknown[] = [];
    const tools = createHttpTools({
      request: async (input) => {
        requests.push(input);
        return {
          status: 200,
          statusText: "OK",
          finalUrl: "http://target.local/admin",
          headers: { "content-type": "text/plain" },
          body: "flag",
          truncated: false,
          durationMs: 3,
        };
      },
    });

    expect(tools.map((entry) => entry.name)).toEqual([HTTP_TOOL]);
    const result = await tools[0]?.invoke(
      new RunContext(),
      JSON.stringify({
        method: "post",
        url: "http://target.local/login",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "user=admin",
        followRedirects: false,
      }),
    );

    expect(requests).toEqual([
      {
        method: "post",
        url: "http://target.local/login",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "user=admin",
        followRedirects: false,
      },
    ]);
    expect(JSON.parse(String(result))).toMatchObject({ status: 200, body: "flag" });
  });

  it("rejects malformed methods before reaching the port", async () => {
    let called = false;
    const tools = createHttpTools({
      request: async () => {
        called = true;
        throw new Error("should not be called");
      },
    });

    const result = await tools[0]?.invoke(
      new RunContext(),
      JSON.stringify({ method: "G ET", url: "http://x" }),
    );
    expect(called).toBe(false);
    expect(String(result)).toContain("error");
  });
});
