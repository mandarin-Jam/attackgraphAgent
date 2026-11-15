/**
 * Container-side Tool Broker. The image (or a task-provided manifest) declares
 * typed tools; the broker validates the manifest and executes declared tools
 * with a JSON request/response contract. The host never interpolates tool
 * arguments into a shell command.
 *
 * It also bridges container-local stdio MCP servers: `manifest` initializes
 * each declared server, lists its tools and namespaces them as
 * `<server>__<tool>`; `mcp-call` forwards a `tools/call` request.
 *
 * Usage:
 *   node tool-broker.mjs manifest
 *   node tool-broker.mjs call <tool> <request.json> <response.json>
 *   node tool-broker.mjs mcp-call <server> <tool> <request.json> <response.json>
 *   node tool-broker.mjs <request.json> <response.json>
 *
 * The final form is the host's helper contract: the request's `action` field
 * selects `call` or `mcp_call`, so no tool name needs to be interpolated into
 * a shell command.
 *
 * `tools.json` defaults to `/opt/attackgraph/tools.json` and can be overridden
 * with `ATTACKGRAPH_TOOLS_MANIFEST` (used by tests).
 */
export const TOOL_BROKER_SCRIPT = `import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from "node:fs";

const DEFAULT_MANIFEST = "/opt/attackgraph/tools.json";
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 600000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_MCP_WIRE_BYTES = 8 * 1024 * 1024;
const MAX_TOOLS = 64;
const MAX_TOTAL_TOOLS = 128;
const MAX_MCP_SERVERS = 16;
const MAX_MCP_PAGES = 10;
const MCP_LIST_TIMEOUT_MS = 10000;
const MCP_PROTOCOL_VERSION = "2025-06-18";
const NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

function fail(message) {
  process.stderr.write(String(message) + "\\n");
  process.exit(1);
}

function isStringArray(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry.length > 0)
  );
}

function normalizeConfig(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail("tools manifest must be a JSON object");
  }
  const version = raw.version === undefined ? 1 : raw.version;
  if (version !== 1) fail("unsupported tools manifest version");
  const tools = raw.tools === undefined ? [] : raw.tools;
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) fail("invalid tools list");
  const names = new Set();
  const normalizedTools = tools.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail("invalid tool entry");
    }
    if (typeof entry.name !== "string" || !NAME_PATTERN.test(entry.name)) {
      fail("invalid tool name");
    }
    if (names.has(entry.name)) fail("duplicate tool name: " + entry.name);
    names.add(entry.name);
    if (typeof entry.description !== "string" || entry.description.length === 0) {
      fail("tool " + entry.name + " needs a description");
    }
    if (!isStringArray(entry.command)) fail("tool " + entry.name + " needs a command array");
    if (
      entry.inputSchema === null ||
      typeof entry.inputSchema !== "object" ||
      Array.isArray(entry.inputSchema) ||
      entry.inputSchema.type !== "object"
    ) {
      fail("tool " + entry.name + " needs an object inputSchema");
    }
    if (
      entry.timeoutMs !== undefined &&
      (!Number.isInteger(entry.timeoutMs) || entry.timeoutMs <= 0 || entry.timeoutMs > MAX_TIMEOUT_MS)
    ) {
      fail("tool " + entry.name + " has an invalid timeoutMs");
    }
    return {
      name: entry.name,
      description: entry.description,
      command: entry.command.slice(),
      inputSchema: entry.inputSchema,
      ...(entry.timeoutMs === undefined ? {} : { timeoutMs: entry.timeoutMs }),
    };
  });

  const servers = raw.mcpServers === undefined ? [] : raw.mcpServers;
  if (!Array.isArray(servers) || servers.length > MAX_MCP_SERVERS) {
    fail("invalid mcpServers list");
  }
  const serverNames = new Set();
  const normalizedServers = servers.map((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      fail("invalid mcp server entry");
    }
    if (typeof entry.name !== "string" || !NAME_PATTERN.test(entry.name)) {
      fail("invalid mcp server name");
    }
    if (serverNames.has(entry.name)) fail("duplicate mcp server name: " + entry.name);
    serverNames.add(entry.name);
    if (!isStringArray(entry.command)) fail("mcp server " + entry.name + " needs a command array");
    if (
      entry.timeoutMs !== undefined &&
      (!Number.isInteger(entry.timeoutMs) || entry.timeoutMs <= 0 || entry.timeoutMs > MAX_TIMEOUT_MS)
    ) {
      fail("mcp server " + entry.name + " has an invalid timeoutMs");
    }
    if (entry.env !== undefined) {
      if (entry.env === null || typeof entry.env !== "object" || Array.isArray(entry.env)) {
        fail("mcp server " + entry.name + " env must be an object");
      }
      for (const value of Object.values(entry.env)) {
        if (typeof value !== "string") fail("mcp server " + entry.name + " env values must be strings");
      }
    }
    return {
      name: entry.name,
      command: entry.command.slice(),
      ...(entry.env === undefined ? {} : { env: { ...entry.env } }),
      ...(entry.timeoutMs === undefined ? {} : { timeoutMs: entry.timeoutMs }),
    };
  });

  return { tools: normalizedTools, mcpServers: normalizedServers };
}

function readConfig() {
  const path = process.env.ATTACKGRAPH_TOOLS_MANIFEST || DEFAULT_MANIFEST;
  if (!existsSync(path)) return { tools: [], mcpServers: [] };
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail("invalid tools manifest: " + (error instanceof Error ? error.message : String(error)));
  }
  return normalizeConfig(raw);
}

function readable(path) {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function sanitizeSegment(value) {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (normalized.length === 0) return "tool";
  return /^[a-z]/.test(normalized) ? normalized : "t_" + normalized;
}

function exposedToolName(serverName, toolName) {
  const full = serverName + "__" + sanitizeSegment(toolName);
  if (full.length <= 64) return full;
  return full.slice(0, 64).replace(/_+$/g, "");
}

function describeError(error) {
  if (error !== null && typeof error === "object") {
    if (typeof error.message === "string" && error.message.length > 0) return error.message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

function startMcpServer(descriptor) {
  const child = spawn(descriptor.command[0], descriptor.command.slice(1), {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...(descriptor.env || {}) },
  });
  const pending = new Map();
  let nextId = 1;
  let buffer = "";
  let stderr = "";
  let closed = false;
  let closeError;

  child.stderr.on("data", (chunk) => {
    if (stderr.length < 65536) stderr += chunk.toString("utf8");
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_MCP_WIRE_BYTES) {
      closeError = new Error("MCP stdout exceeded " + MAX_MCP_WIRE_BYTES + " bytes");
      child.kill("SIGKILL");
      return;
    }
    let index = buffer.indexOf("\\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\\n");
      if (line.length === 0) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message === null || typeof message !== "object") continue;
      if (message.id === undefined) continue;
      const entry = pending.get(message.id);
      if (entry === undefined) continue;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(message);
    }
  });

  const failPending = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  child.on("error", (error) => {
    closed = true;
    closeError = error;
    failPending(error);
  });
  child.on("close", (code) => {
    closed = true;
    const detail = stderr.trim();
    const error =
      closeError ||
      new Error("MCP server exited with code " + String(code) + (detail ? ": " + detail : ""));
    failPending(error);
  });

  function request(method, params, timeoutMs) {
    if (closed) {
      return Promise.reject(closeError || new Error("MCP server is not running"));
    }
    const id = nextId++;
    const message = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("MCP " + method + " timed out after " + timeoutMs + "ms"));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify(message) + "\\n", (error) => {
        if (!error) return;
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  function notify(method, params) {
    if (closed) return;
    const message = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    child.stdin.write(JSON.stringify(message) + "\\n");
  }

  return {
    request,
    notify,
    close() {
      if (!closed) child.kill("SIGKILL");
    },
    stderr() {
      return stderr;
    },
  };
}

function unwrapResult(message) {
  if (message.error !== undefined) {
    throw new Error("MCP error: " + describeError(message.error));
  }
  if (message.result === undefined) throw new Error("MCP response has no result");
  return message.result;
}

async function connectMcp(descriptor, timeoutMs) {
  const session = startMcpServer(descriptor);
  try {
    const init = await session.request(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "attackgraph-tool-broker", version: "1.0.0" },
      },
      timeoutMs,
    );
    unwrapResult(init);
    session.notify("notifications/initialized");
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

function normalizeMcpTool(serverName, entry, timeoutMs) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("MCP server " + serverName + " returned an invalid tool entry");
  }
  if (typeof entry.name !== "string" || entry.name.length === 0 || entry.name.length > 256) {
    throw new Error("MCP server " + serverName + " returned a tool without a valid name");
  }
  let schema = entry.inputSchema;
  if (schema === undefined || schema === null) schema = { type: "object", properties: {} };
  if (typeof schema !== "object" || Array.isArray(schema) || schema.type !== "object") {
    throw new Error(
      "MCP tool " + serverName + "/" + entry.name + " needs an object inputSchema",
    );
  }
  const description =
    typeof entry.description === "string" && entry.description.trim().length > 0
      ? entry.description
      : entry.name;
  return {
    name: exposedToolName(serverName, entry.name),
    description,
    inputSchema: schema,
    server: serverName,
    tool: entry.name,
    timeoutMs,
  };
}

async function listMcpTools(descriptor) {
  const timeoutMs = Math.min(descriptor.timeoutMs || DEFAULT_TIMEOUT_MS, MCP_LIST_TIMEOUT_MS);
  const session = await connectMcp(descriptor, timeoutMs);
  try {
    const tools = [];
    let cursor;
    for (let page = 0; page < MAX_MCP_PAGES; page += 1) {
      const result = unwrapResult(
        await session.request("tools/list", cursor === undefined ? {} : { cursor }, timeoutMs),
      );
      if (result === null || typeof result !== "object" || !Array.isArray(result.tools)) {
        throw new Error("MCP server " + descriptor.name + " returned an invalid tools/list result");
      }
      for (const entry of result.tools) {
        tools.push(normalizeMcpTool(descriptor.name, entry, timeoutMs));
      }
      if (typeof result.nextCursor !== "string" || result.nextCursor.length === 0) break;
      cursor = result.nextCursor;
      if (page === MAX_MCP_PAGES - 1) {
        throw new Error("MCP server " + descriptor.name + " returned too many tools/list pages");
      }
    }
    return tools;
  } finally {
    session.close();
  }
}

async function listAllMcpTools(servers) {
  if (servers.length === 0) return [];
  const collected = await Promise.all(
    servers.map(async (server) => {
      try {
        return await listMcpTools(server);
      } catch (error) {
        throw new Error("MCP server " + server.name + " tool listing failed: " + describeError(error));
      }
    }),
  );
  const tools = collected.flat();
  const names = new Set();
  for (const tool of tools) {
    if (names.has(tool.name)) {
      throw new Error("MCP tool name collision after namespacing: " + tool.name);
    }
    names.add(tool.name);
  }
  return tools;
}

async function manifest() {
  const config = readConfig();
  const httpHelper = process.env.ATTACKGRAPH_HTTP_HELPER_PATH || "/opt/attackgraph-http-client.mjs";
  const netHelper = process.env.ATTACKGRAPH_NET_HELPER_PATH || "/opt/attackgraph-net-client.mjs";
  const mcpTools = await listAllMcpTools(config.mcpServers);
  if (config.tools.length + mcpTools.length > MAX_TOTAL_TOOLS) {
    throw new Error("too many tools: " + String(config.tools.length + mcpTools.length));
  }
  const declaredNames = new Set(config.tools.map((tool) => tool.name));
  for (const tool of mcpTools) {
    if (declaredNames.has(tool.name)) {
      throw new Error("MCP tool name collides with declared tool: " + tool.name);
    }
  }
  process.stdout.write(
    JSON.stringify({
      protocol: 1,
      node: process.version,
      helpers: { http: readable(httpHelper), network: readable(netHelper) },
      tools: config.tools,
      mcpServers: config.mcpServers.map((server) => ({
        name: server.name,
        command: server.command,
        ...(server.timeoutMs === undefined ? {} : { timeoutMs: server.timeoutMs }),
      })),
      mcpTools,
    }),
  );
}

function writeResponse(path, payload) {
  try {
    writeFileSync(path, JSON.stringify(payload), "utf8");
  } catch (error) {
    process.stderr.write(
      "cannot write response: " + (error instanceof Error ? error.message : String(error)) + "\\n",
    );
  }
}

function readRequest(requestPath) {
  let request;
  try {
    request = JSON.parse(readFileSync(requestPath, "utf8"));
  } catch (error) {
    return { error: "invalid tool request: " + describeError(error) };
  }
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    return { error: "invalid tool request: expected an object" };
  }
  return { request };
}

function callTool(toolName, requestPath, responsePath) {
  if (!toolName || !requestPath || !responsePath) {
    fail("usage: tool-broker.mjs call <tool> <request.json> <response.json>");
  }
  const config = readConfig();
  const descriptor = config.tools.find((entry) => entry.name === toolName);
  if (descriptor === undefined) {
    writeResponse(responsePath, { error: "unknown tool: " + toolName });
    process.exit(1);
  }

  const parsed = readRequest(requestPath);
  if (parsed.error !== undefined) {
    writeResponse(responsePath, { error: parsed.error });
    process.exit(1);
  }

  const timeoutMs = descriptor.timeoutMs || DEFAULT_TIMEOUT_MS;
  const child = spawn(descriptor.command[0], descriptor.command.slice(1).concat([requestPath, responsePath]), {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });
  let stderr = "";
  let timedOut = false;
  const appendStderr = (chunk) => {
    if (stderr.length < 65536) stderr += chunk.toString("utf8");
  };
  child.stderr.on("data", appendStderr);
  child.stdout.on("data", () => {});
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);

  child.on("error", (error) => {
    clearTimeout(timer);
    writeResponse(responsePath, { error: "cannot start tool: " + error.message });
    process.exit(1);
  });

  child.on("close", (code) => {
    clearTimeout(timer);
    if (timedOut) {
      writeResponse(responsePath, { error: "tool timed out after " + timeoutMs + "ms" });
      process.exit(1);
    }
    if (code !== 0) {
      writeResponse(responsePath, {
        error: stderr.trim() || "tool exited with code " + String(code),
      });
      process.exit(1);
    }
    let text;
    try {
      text = readFileSync(responsePath, "utf8");
    } catch (error) {
      writeResponse(responsePath, {
        error: "tool produced no response: " + (error instanceof Error ? error.message : String(error)),
      });
      process.exit(1);
    }
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      writeResponse(responsePath, { error: "tool response exceeds " + MAX_RESPONSE_BYTES + " bytes" });
      process.exit(1);
    }
    try {
      JSON.parse(text);
    } catch (error) {
      writeResponse(responsePath, {
        error: "tool returned invalid JSON: " + (error instanceof Error ? error.message : String(error)),
      });
      process.exit(1);
    }
    process.exit(0);
  });
}

function mcpErrorText(result) {
  if (result === null || typeof result !== "object" || !Array.isArray(result.content)) return "";
  return result.content
    .filter((entry) => entry !== null && typeof entry === "object" && entry.type === "text")
    .map((entry) => (typeof entry.text === "string" ? entry.text : ""))
    .join("\\n")
    .trim()
    .slice(0, 2000);
}

async function runMcpCall(server, toolName, input, timeoutMs) {
  const session = await connectMcp(
    server,
    Math.min(timeoutMs, MCP_LIST_TIMEOUT_MS),
  );
  try {
    const result = unwrapResult(
      await session.request(
        "tools/call",
        { name: toolName, arguments: input === undefined ? {} : input },
        timeoutMs,
      ),
    );
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      throw new Error("MCP server returned an invalid tools/call result");
    }
    if (result.isError === true) {
      throw new Error(mcpErrorText(result) || "MCP tool reported an error");
    }
    const text = JSON.stringify(result);
    if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
      throw new Error("MCP tool response exceeds " + MAX_RESPONSE_BYTES + " bytes");
    }
    return result;
  } finally {
    session.close();
  }
}

function mcpCall(serverName, toolName, requestPath, responsePath) {
  if (!serverName || !toolName || !requestPath || !responsePath) {
    fail("usage: tool-broker.mjs mcp-call <server> <tool> <request.json> <response.json>");
  }
  const config = readConfig();
  const server = config.mcpServers.find((entry) => entry.name === serverName);
  if (server === undefined) {
    writeResponse(responsePath, { error: "unknown MCP server: " + serverName });
    process.exit(1);
  }
  const parsed = readRequest(requestPath);
  if (parsed.error !== undefined) {
    writeResponse(responsePath, { error: parsed.error });
    process.exit(1);
  }
  const input = parsed.request.input;
  if (input !== undefined && (input === null || typeof input !== "object" || Array.isArray(input))) {
    writeResponse(responsePath, { error: "invalid MCP tool input: expected an object" });
    process.exit(1);
  }
  const timeoutMs = server.timeoutMs || DEFAULT_TIMEOUT_MS;
  runMcpCall(server, toolName, input, timeoutMs).then(
    (result) => {
      writeResponse(responsePath, result);
      process.exit(0);
    },
    (error) => {
      writeResponse(responsePath, { error: describeError(error) });
      process.exit(1);
    },
  );
}

function requestFileMode(requestPath, responsePath) {
  if (!requestPath || !responsePath) {
    fail("usage: tool-broker.mjs <request.json> <response.json>");
  }
  const parsed = readRequest(requestPath);
  if (parsed.error !== undefined) {
    writeResponse(responsePath, { error: parsed.error });
    process.exit(1);
  }
  const request = parsed.request;
  if (request.action === "call" && typeof request.tool === "string") {
    callTool(request.tool, requestPath, responsePath);
    return;
  }
  if (
    request.action === "mcp_call" &&
    typeof request.server === "string" &&
    typeof request.tool === "string"
  ) {
    mcpCall(request.server, request.tool, requestPath, responsePath);
    return;
  }
  writeResponse(responsePath, { error: "unsupported broker action: " + String(request.action) });
  process.exit(1);
}

async function main() {
  const mode = process.argv[2];
  if (mode === "manifest") await manifest();
  else if (mode === "call") callTool(process.argv[3], process.argv[4], process.argv[5]);
  else if (mode === "mcp-call") {
    mcpCall(process.argv[3], process.argv[4], process.argv[5], process.argv[6]);
  } else if (mode !== undefined) requestFileMode(mode, process.argv[3]);
  else fail("usage: tool-broker.mjs <manifest|call|mcp-call|request.json> ...");
}

main().catch((error) => fail(describeError(error)));
`;
