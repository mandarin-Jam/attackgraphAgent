import { AttackgraphError } from "@attackgraph/shared";

/**
 * Host-side contract for the container Tool Broker. The broker manifest is
 * untrusted input produced inside the sandbox, so every field is validated
 * before tools are registered or commands are executed.
 */

export const TOOL_BROKER_CONTAINER_PATH = "/opt/attackgraph/tool-broker.mjs";
export const TOOL_BROKER_TOOLS_CONTAINER_PATH = "/opt/attackgraph/tools.json";
export const TOOL_BROKER_PROTOCOL = 1;
export const MAX_BROKER_TOOLS = 128;
export const MAX_BROKER_MCP_SERVERS = 16;
export const BROKER_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export interface BrokerToolDescriptor {
  name: string;
  description: string;
  command: string[];
  inputSchema: Record<string, unknown>;
  timeoutMs?: number;
}

export interface BrokerMcpServerDescriptor {
  name: string;
  command: string[];
  timeoutMs?: number;
}

export interface BrokerMcpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  server: string;
  tool: string;
  timeoutMs?: number;
}

/** Anything that can be exposed to the model as a broker-backed function tool. */
export interface BrokerExposedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface BrokerManifest {
  protocol: number;
  node: string;
  helpers: { http: boolean; network: boolean };
  tools: BrokerToolDescriptor[];
  mcpServers: BrokerMcpServerDescriptor[];
  mcpTools: BrokerMcpToolDescriptor[];
}

function invalid(message: string, detail?: Record<string, unknown>): never {
  throw new AttackgraphError("VALIDATION_ERROR", `工具 broker manifest 无效：${message}`, detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry.length > 0)
  );
}

function timeoutValue(value: unknown, label: string): number | undefined {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 600_000)
  ) {
    invalid(`${label} 的 timeoutMs 非法`);
  }
  return value;
}

function parseTool(value: unknown, index: number): BrokerToolDescriptor {
  if (!isRecord(value)) invalid(`tools[${index}] 必须是对象`);
  const name = value.name;
  if (typeof name !== "string" || !BROKER_TOOL_NAME_PATTERN.test(name)) {
    invalid(`tools[${index}].name 非法`);
  }
  if (typeof value.description !== "string" || value.description.length === 0) {
    invalid(`工具 ${name} 缺少 description`);
  }
  if (!stringArray(value.command)) invalid(`工具 ${name} 的 command 必须是非空字符串数组`);
  const schema = value.inputSchema;
  if (!isRecord(schema) || schema.type !== "object") {
    invalid(`工具 ${name} 的 inputSchema 必须是 type=object 的 JSON Schema`);
  }
  const timeoutMs = timeoutValue(value.timeoutMs, `工具 ${name}`);
  return {
    name,
    description: value.description,
    command: [...value.command],
    inputSchema: schema,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function parseMcpServer(value: unknown, index: number): BrokerMcpServerDescriptor {
  if (!isRecord(value)) invalid(`mcpServers[${index}] 必须是对象`);
  const name = value.name;
  if (typeof name !== "string" || !BROKER_TOOL_NAME_PATTERN.test(name)) {
    invalid(`mcpServers[${index}].name 非法`);
  }
  if (!stringArray(value.command)) invalid(`MCP 服务器 ${name} 的 command 必须是非空字符串数组`);
  const timeoutMs = timeoutValue(value.timeoutMs, `MCP 服务器 ${name}`);
  return {
    name,
    command: [...value.command],
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function parseMcpTool(value: unknown, index: number): BrokerMcpToolDescriptor {
  if (!isRecord(value)) invalid(`mcpTools[${index}] 必须是对象`);
  const name = value.name;
  if (typeof name !== "string" || !BROKER_TOOL_NAME_PATTERN.test(name)) {
    invalid(`mcpTools[${index}].name 非法`);
  }
  if (typeof value.description !== "string" || value.description.length === 0) {
    invalid(`MCP 工具 ${name} 缺少 description`);
  }
  const schema = value.inputSchema;
  if (!isRecord(schema) || schema.type !== "object") {
    invalid(`MCP 工具 ${name} 的 inputSchema 必须是 type=object 的 JSON Schema`);
  }
  if (typeof value.server !== "string" || !BROKER_TOOL_NAME_PATTERN.test(value.server)) {
    invalid(`MCP 工具 ${name} 的 server 非法`);
  }
  if (typeof value.tool !== "string" || value.tool.length === 0 || value.tool.length > 256) {
    invalid(`MCP 工具 ${name} 的原始 tool 名非法`);
  }
  const timeoutMs = timeoutValue(value.timeoutMs, `MCP 工具 ${name}`);
  return {
    name,
    description: value.description,
    inputSchema: schema,
    server: value.server,
    tool: value.tool,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

export function parseBrokerManifest(value: unknown): BrokerManifest {
  if (!isRecord(value)) invalid("manifest 必须是对象");
  if (value.protocol !== TOOL_BROKER_PROTOCOL) {
    invalid(`不支持的 protocol: ${String(value.protocol)}`);
  }
  if (typeof value.node !== "string" || value.node.length === 0) invalid("缺少 node 版本");
  if (
    !isRecord(value.helpers) ||
    typeof value.helpers.http !== "boolean" ||
    typeof value.helpers.network !== "boolean"
  ) {
    invalid("helpers 必须是 { http: boolean, network: boolean }");
  }
  if (!Array.isArray(value.tools)) invalid("tools 必须是数组");
  if (value.tools.length > MAX_BROKER_TOOLS) {
    invalid(`工具数量超过上限 ${MAX_BROKER_TOOLS}`);
  }
  const declaredNames = new Set<string>();
  const tools = value.tools.map((entry, index) => {
    const tool = parseTool(entry, index);
    if (declaredNames.has(tool.name)) invalid(`工具名重复: ${tool.name}`);
    declaredNames.add(tool.name);
    return tool;
  });

  if (!Array.isArray(value.mcpServers)) invalid("mcpServers 必须是数组");
  if (value.mcpServers.length > MAX_BROKER_MCP_SERVERS) {
    invalid(`MCP 服务器数量超过上限 ${MAX_BROKER_MCP_SERVERS}`);
  }
  const serverNames = new Set<string>();
  const mcpServers = value.mcpServers.map((entry, index) => {
    const server = parseMcpServer(entry, index);
    if (serverNames.has(server.name)) invalid(`MCP 服务器名重复: ${server.name}`);
    serverNames.add(server.name);
    return server;
  });

  const rawMcpTools = value.mcpTools === undefined ? [] : value.mcpTools;
  if (!Array.isArray(rawMcpTools)) invalid("mcpTools 必须是数组");
  if (tools.length + rawMcpTools.length > MAX_BROKER_TOOLS) {
    invalid(`工具总数超过上限 ${MAX_BROKER_TOOLS}`);
  }
  const exposedNames = new Set<string>(declaredNames);
  const mcpTools = rawMcpTools.map((entry, index) => {
    const mcpTool = parseMcpTool(entry, index);
    if (!serverNames.has(mcpTool.server)) {
      invalid(`MCP 工具 ${mcpTool.name} 引用了未声明的服务器 ${mcpTool.server}`);
    }
    if (exposedNames.has(mcpTool.name)) invalid(`工具名重复: ${mcpTool.name}`);
    exposedNames.add(mcpTool.name);
    return mcpTool;
  });

  return {
    protocol: TOOL_BROKER_PROTOCOL,
    node: value.node,
    helpers: { http: value.helpers.http, network: value.helpers.network },
    tools,
    mcpServers,
    mcpTools,
  };
}
