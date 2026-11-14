import { RunContext } from "@openai/agents";
import { describe, expect, it } from "vitest";
import {
  createNetworkTools,
  MAX_SCAN_PORTS,
  PORT_SCAN_TOOL,
  parsePortSpec,
  TCP_REQUEST_TOOL,
} from "./network-tools.js";

describe("parsePortSpec", () => {
  it("expands ranges, deduplicates, and sorts ports", () => {
    expect(parsePortSpec("443,22,80-82,80")).toEqual([22, 80, 81, 82, 443]);
  });

  it("rejects malformed and oversized specs", () => {
    expect(() => parsePortSpec("")).toThrow();
    expect(() => parsePortSpec("abc")).toThrow();
    expect(() => parsePortSpec("90-80")).toThrow();
    expect(() => parsePortSpec("0")).toThrow();
    expect(() => parsePortSpec(`1-${MAX_SCAN_PORTS + 1}`)).toThrow();
  });
});

describe("network tools", () => {
  it("expands ports and returns scan results through the port", async () => {
    const requests: unknown[] = [];
    const tools = createNetworkTools({
      scan: async (input) => {
        requests.push(input);
        return {
          host: input.host,
          results: [{ port: 80, status: "open" as const, durationMs: 2 }],
          durationMs: 2,
        };
      },
      exchange: async () => ({ connected: false, durationMs: 1 }),
    });

    expect(tools.map((entry) => entry.name)).toEqual([PORT_SCAN_TOOL, TCP_REQUEST_TOOL]);
    const result = await tools[0]?.invoke(
      new RunContext(),
      JSON.stringify({ host: "example.com", ports: "80,443,8000-8001", concurrency: 8 }),
    );

    expect(requests).toEqual([
      { host: "example.com", ports: [80, 443, 8000, 8001], concurrency: 8 },
    ]);
    expect(JSON.parse(String(result))).toMatchObject({
      results: [{ port: 80, status: "open" }],
    });
  });

  it("passes raw payloads to the TCP exchange port", async () => {
    const requests: unknown[] = [];
    const tools = createNetworkTools({
      scan: async () => ({ host: "example.com", results: [], durationMs: 0 }),
      exchange: async (input) => {
        requests.push(input);
        return {
          connected: true,
          responseBase64: Buffer.from("220 ready").toString("base64"),
          truncated: false,
          durationMs: 4,
        };
      },
    });

    const result = await tools[1]?.invoke(
      new RunContext(),
      JSON.stringify({
        host: "example.com",
        port: 25,
        payloadBase64: Buffer.from("EHLO test\r\n").toString("base64"),
        idleTimeoutMs: 500,
      }),
    );

    expect(requests).toHaveLength(1);
    expect(JSON.parse(String(result))).toMatchObject({ connected: true, truncated: false });
  });

  it("rejects invalid port specs before reaching the port", async () => {
    let called = false;
    const tools = createNetworkTools({
      scan: async () => {
        called = true;
        throw new Error("should not be called");
      },
      exchange: async () => ({ connected: false, durationMs: 0 }),
    });

    const result = await tools[0]?.invoke(
      new RunContext(),
      JSON.stringify({ host: "example.com", ports: "not-a-port" }),
    );
    expect(called).toBe(false);
    expect(String(result)).toContain("error");
  });
});
