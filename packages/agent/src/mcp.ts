import type { McpServerConfig } from "@attackgraph/shared";
import {
  type FunctionTool,
  MCPServerSSE,
  MCPServerStdio,
  MCPServerStreamableHttp,
  type Tool,
  type ToolInputParameters,
  tool,
} from "@openai/agents";
import { z } from "zod";

/**
 * MCP (Model Context Protocol) integration.
 *
 * The task agent is assembled fresh on every run, so MCP tools are resolved at
 * run start instead of being attached as long-lived `Agent.mcpServers`: each
 * run opens its own server connections, lists tools, and closes them when the
 * run settles. This keeps a paused or restarted task from reusing a stale
 * connection and matches how process tools are already scoped to a run.
 */

/** The minimal MCPServer surface this module depends on (easy to fake). */
export interface McpConnection {
  readonly name: string;
  connect(): Promise<void>;
  close(): Promise<void>;
  listTools(): Promise<McpToolInfo[]>;
  callTool(toolName: string, args: Record<string, unknown> | null): Promise<unknown>;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpConnectionOptions {
  /** Forward these environment variables to spawned stdio processes. */
  env?: Record<string, string>;
  /** Working directory for stdio processes. */
  cwd?: string;
  /** Override connection construction (tests, custom transports). */
  factory?: McpConnectionFactory;
}

/** One resolved MCP server: its config plus the live connection. */
export interface McpEndpoint {
  config: McpServerConfig;
  connection: McpConnection;
}

/** Build a connection for one configured server. */
export function createMcpConnection(
  config: McpServerConfig,
  options: McpConnectionOptions = {},
): McpConnection {
  return (options.factory ?? defaultMcpConnectionFactory)(config, options);
}

/** Injectable so tests can avoid spawning real processes / network clients. */
export type McpConnectionFactory = (
  config: McpServerConfig,
  options: McpConnectionOptions,
) => McpConnection;

const defaultMcpConnectionFactory: McpConnectionFactory = (config, options) => {
  if (config.command !== undefined) {
    return new MCPServerStdio({
      name: config.name,
      command: config.command,
      ...(config.args === undefined ? {} : { args: config.args }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined && config.env === undefined
        ? {}
        : { env: { ...options.env, ...config.env } }),
    }) as unknown as McpConnection;
  }
  const url = config.url ?? "";
  if (config.transport === "sse") {
    return new MCPServerSSE({ name: config.name, url }) as unknown as McpConnection;
  }
  return new MCPServerStreamableHttp({ name: config.name, url }) as unknown as McpConnection;
};

/** Enabled servers from the config block. */
export function enabledMcpServers(
  servers: readonly McpServerConfig[] | undefined,
): McpServerConfig[] {
  return (servers ?? []).filter((server) => server.enabled !== false);
}

export interface McpToolOptions {
  /** When set, only these raw MCP tool names are exposed for the server. */
  allowlist?: readonly string[];
  /** Called on every proxied call error for logging; never rethrown. */
  onError?: (server: string, toolName: string, error: unknown) => void;
}

function toolName(serverName: string, mcpToolName: string): string {
  const sanitized = mcpToolName.replace(/[^A-Za-z0-9_-]/g, "_");
  return `${serverName}_${sanitized}`.slice(0, 64);
}

function toInputSchema(server: string, mcpToolName: string): z.ZodTypeAny {
  // MCP input schemas are JSON Schema. The SDK validates against the tool's
  // Zod schema, so expose an open object and let the MCP server validate the
  // real shape; the model still sees the description of what the tool does.
  return z
    .looseObject({})
    .describe(`MCP 工具 ${server}/${mcpToolName} 的参数，遵循其自身 JSON Schema`);
}

function stringifyResult(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Wrap every exposed tool of one connected server as an SDK FunctionTool.
 * Tool names are prefixed with the server name so multiple servers cannot
 * collide and the model can tell which server owns a tool.
 */
export async function mcpToolsForEndpoint(
  endpoint: McpEndpoint,
  options: McpToolOptions = {},
): Promise<FunctionTool<unknown, ToolInputParameters, unknown>[]> {
  const { config, connection } = endpoint;
  const allow = options.allowlist === undefined ? undefined : new Set(options.allowlist);
  const listed = await connection.listTools();
  const exposed = listed.filter((item) => allow === undefined || allow.has(item.name));

  return exposed.map((item) =>
    tool({
      name: toolName(config.name, item.name),
      description:
        item.description === undefined || item.description.trim() === ""
          ? `MCP 服务器 ${config.name} 的工具 ${item.name}`
          : `[${config.name}] ${item.description}`,
      parameters: toInputSchema(config.name, item.name),
      execute: async (input) => {
        try {
          const result = await connection.callTool(
            item.name,
            (input as Record<string, unknown> | null) ?? null,
          );
          return stringifyResult(result);
        } catch (error) {
          options.onError?.(config.name, item.name, error);
          return `MCP 工具 ${config.name}/${item.name} 调用失败：${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      },
    }),
  );
}

export interface OpenMcpOptions extends McpConnectionOptions {
  /** Note a failed server without aborting the whole task. */
  onError?: (server: string, error: unknown) => void;
}

export interface OpenMcpResult {
  /** Connected endpoints (failed servers are omitted). */
  endpoints: McpEndpoint[];
  /** Close every connection; safe to call more than once. */
  close: () => Promise<void>;
}

/**
 * Connect every enabled server. A server that fails to connect is reported and
 * skipped so one broken MCP does not prevent the task from running.
 */
export async function openMcpServers(
  servers: readonly McpServerConfig[] | undefined,
  options: OpenMcpOptions = {},
): Promise<OpenMcpResult> {
  const endpoints: McpEndpoint[] = [];
  const open: McpConnection[] = [];
  for (const config of enabledMcpServers(servers)) {
    const connection = createMcpConnection(config, options);
    try {
      await connection.connect();
      endpoints.push({ config, connection });
      open.push(connection);
    } catch (error) {
      options.onError?.(config.name, error);
      await connection.close().catch(() => undefined);
    }
  }
  return {
    endpoints,
    close: async () => {
      await Promise.allSettled(open.map((connection) => connection.close().catch(() => undefined)));
    },
  };
}

/** Tools from every connected endpoint, honoring per-server allowlists. */
export async function mcpToolsForEndpoints(
  endpoints: readonly McpEndpoint[],
  options: { onError?: McpToolOptions["onError"] } = {},
): Promise<FunctionTool<unknown, ToolInputParameters, unknown>[]> {
  const tools: Tool<unknown>[] = [];
  for (const endpoint of endpoints) {
    try {
      tools.push(
        ...(await mcpToolsForEndpoint(endpoint, {
          ...(endpoint.config.tools === undefined ? {} : { allowlist: endpoint.config.tools }),
          ...(options.onError === undefined ? {} : { onError: options.onError }),
        })),
      );
    } catch {
      // listTools() failed after connect: skip this server, keep the rest.
    }
  }
  return tools as FunctionTool<unknown, ToolInputParameters, unknown>[];
}
