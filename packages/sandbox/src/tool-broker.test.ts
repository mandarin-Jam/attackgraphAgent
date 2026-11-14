import { describe, expect, it } from "vitest";
import { parseBrokerManifest } from "./tool-broker.js";

const base = {
  protocol: 1,
  node: "v22.0.0",
  helpers: { http: true, network: true },
  tools: [
    {
      name: "image_echo",
      description: "echo",
      command: ["node", "/opt/tools/echo.mjs"],
      inputSchema: { type: "object", properties: {} },
    },
  ],
  mcpServers: [{ name: "recon", command: ["node", "/opt/mcp/recon.mjs"], timeoutMs: 10_000 }],
  mcpTools: [
    {
      name: "recon__nmap_scan",
      description: "scan",
      inputSchema: { type: "object", properties: { target: { type: "string" } } },
      server: "recon",
      tool: "nmap_scan",
      timeoutMs: 10_000,
    },
  ],
};

describe("parseBrokerManifest", () => {
  it("accepts and normalizes a valid manifest", () => {
    const manifest = parseBrokerManifest(base);
    expect(manifest.protocol).toBe(1);
    expect(manifest.tools).toHaveLength(1);
    expect(manifest.tools[0]?.command).toEqual(["node", "/opt/tools/echo.mjs"]);
    expect(manifest.mcpServers[0]?.name).toBe("recon");
    expect(manifest.mcpTools[0]).toMatchObject({
      name: "recon__nmap_scan",
      server: "recon",
      tool: "nmap_scan",
    });
  });

  it("validates MCP tools against declared servers and tool names", () => {
    expect(() =>
      parseBrokerManifest({
        ...base,
        mcpTools: [{ ...base.mcpTools[0], server: "missing" }],
      }),
    ).toThrow(/未声明的服务器/);
    expect(() =>
      parseBrokerManifest({
        ...base,
        mcpTools: [{ ...base.mcpTools[0], name: "image_echo" }],
      }),
    ).toThrow(/重复/);
    expect(() =>
      parseBrokerManifest({
        ...base,
        mcpTools: [base.mcpTools[0], { ...base.mcpTools[0] }],
      }),
    ).toThrow(/重复/);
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

  it("validates helper flags and mcp server entries", () => {
    expect(() => parseBrokerManifest({ ...base, helpers: { http: true } })).toThrow(/helpers/);
    expect(() =>
      parseBrokerManifest({ ...base, mcpServers: [{ name: "x", command: [] }] }),
    ).toThrow(/command/);
  });
});
