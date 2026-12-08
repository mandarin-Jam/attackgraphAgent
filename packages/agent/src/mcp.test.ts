import type { McpServerConfig } from "@attackgraph/shared";
import { RunContext } from "@openai/agents";
import { describe, expect, it } from "vitest";
import {
  enabledMcpServers,
  type McpConnection,
  type McpToolInfo,
  mcpToolsForEndpoint,
  mcpToolsForEndpoints,
  openMcpServers,
} from "./mcp.js";

function fakeConnection(
  name: string,
  tools: McpToolInfo[],
  call: (tool: string, args: Record<string, unknown> | null) => unknown = () => "ok",
): McpConnection & { connected: boolean; closed: boolean; calls: string[] } {
  const state = {
    name,
    connected: false,
    closed: false,
    calls: [] as string[],
    async connect() {
      state.connected = true;
    },
    async close() {
      state.closed = true;
    },
    async listTools() {
      return tools;
    },
    async callTool(tool: string, args: Record<string, unknown> | null) {
      state.calls.push(tool);
      return call(tool, args);
    },
  };
  return state;
}

describe("enabledMcpServers", () => {
  it("drops disabled servers and tolerates undefined", () => {
    const servers: McpServerConfig[] = [
      { name: "on", command: "a" },
      { name: "off", command: "b", enabled: false },
    ];
    expect(enabledMcpServers(servers).map((server) => server.name)).toEqual(["on"]);
    expect(enabledMcpServers(undefined)).toEqual([]);
  });
});

describe("mcpToolsForEndpoint", () => {
  it("prefixes tool names and proxies arguments", async () => {
    const connection = fakeConnection("files", [
      { name: "read_file", description: "Read a file" },
      { name: "write file", description: "" },
    ]);
    const tools = await mcpToolsForEndpoint({
      config: { name: "files", command: "x" },
      connection,
    });

    expect(tools.map((item) => item.name)).toEqual(["files_read_file", "files_write_file"]);
    const read = tools[0];
    if (read === undefined) throw new Error("missing tool");
    // FunctionTool.invoke takes a JSON string plus a RunContext.
    await read.invoke(new RunContext(), JSON.stringify({ path: "/w/a" }));
    expect(connection.calls).toEqual(["read_file"]);
  });

  it("returns only tools from the server's own allowlist when wrapped via endpoints", async () => {
    const connection = fakeConnection("s", [{ name: "a" }, { name: "b" }]);
    const tools = await mcpToolsForEndpoints([
      { config: { name: "s", command: "x", tools: ["b"] }, connection },
    ]);
    expect(tools.map((item) => item.name)).toEqual(["s_b"]);
  });
});

describe("openMcpServers", () => {
  it("skips a server that fails to connect and still exposes the rest", async () => {
    const ok = fakeConnection("ok", [{ name: "ping" }]);
    const failing: McpConnection = {
      name: "bad",
      connect: async () => {
        throw new Error("boom");
      },
      close: async () => undefined,
      listTools: async () => [],
      callTool: async () => undefined,
    };
    const connections: Record<string, McpConnection> = { ok, bad: failing };
    const errors: string[] = [];
    const opened = await openMcpServers(
      [
        { name: "ok", command: "a" },
        { name: "bad", command: "b" },
      ],
      {
        // Never construct real stdio/http clients in unit tests.
        factory: (config) => connections[config.name] as McpConnection,
        onError: (server) => errors.push(server),
      },
    );

    expect(errors).toEqual(["bad"]);
    expect(opened.endpoints.map((endpoint) => endpoint.config.name)).toEqual(["ok"]);
    const tools = await mcpToolsForEndpoints(opened.endpoints);
    expect(tools.map((item) => item.name)).toEqual(["ok_ping"]);
    await opened.close();
    expect(ok.closed).toBe(true);
  });
});
