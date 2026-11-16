import { describe, expect, it } from "vitest";
import { parseBrokerManifest } from "./tool-broker.js";

const base = {
  protocol: 1,
  node: "v22.0.0",
  tools: [
    {
      name: "image_echo",
      description: "echo",
      command: ["node", "/opt/tools/echo.mjs"],
      inputSchema: { type: "object", properties: {} },
    },
  ],
};

describe("parseBrokerManifest", () => {
  it("accepts and normalizes a valid manifest", () => {
    const manifest = parseBrokerManifest(base);
    expect(manifest.protocol).toBe(1);
    expect(manifest.tools).toHaveLength(1);
    expect(manifest.tools[0]?.command).toEqual(["node", "/opt/tools/echo.mjs"]);
  });

  it("rejects manifests that still declare mcpServers", () => {
    expect(() => parseBrokerManifest({ ...base, mcpServers: [] })).toThrow(/mcpServers/);
  });

  it("rejects unsupported protocol versions", () => {
    expect(() => parseBrokerManifest({ ...base, protocol: 2 })).toThrow(/protocol/);
  });

  it("rejects duplicate or reserved-shape tool names", () => {
    expect(() =>
      parseBrokerManifest({
        ...base,
        tools: [base.tools[0], { ...base.tools[0], description: "again" }],
      }),
    ).toThrow(/重复/);
    expect(() =>
      parseBrokerManifest({
        ...base,
        tools: [{ ...base.tools[0], name: "Bad-Name" }],
      }),
    ).toThrow(/name/);
  });

  it("requires an object input schema and bounded timeouts", () => {
    expect(() =>
      parseBrokerManifest({
        ...base,
        tools: [{ ...base.tools[0], inputSchema: { type: "string" } }],
      }),
    ).toThrow(/inputSchema/);
    expect(() =>
      parseBrokerManifest({
        ...base,
        tools: [{ ...base.tools[0], timeoutMs: 700_000 }],
      }),
    ).toThrow(/timeoutMs/);
  });
});
