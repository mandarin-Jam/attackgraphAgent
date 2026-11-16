/**
 * Container-side Tool Broker. The image (or a task-provided manifest) declares
 * typed tools; the broker validates the manifest and executes declared tools
 * with a JSON request/response contract. The host never interpolates tool
 * arguments into a shell command.
 *
 * Usage:
 *   node tool-broker.mjs manifest
 *   node tool-broker.mjs call <tool> <request.json> <response.json>
 *   node tool-broker.mjs <request.json> <response.json>
 *
 * The final form is the host's helper contract: the request's `action` field
 * selects `call`, so no tool name needs to be interpolated into a shell
 * command.
 *
 * `tools.json` defaults to `/opt/attackgraph/tools.json` and can be overridden
 * with `ATTACKGRAPH_TOOLS_MANIFEST` (used by tests).
 */
export const TOOL_BROKER_SCRIPT = `import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const DEFAULT_MANIFEST = "/opt/attackgraph/tools.json";
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 600000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TOOLS = 128;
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
  if (raw.mcpServers !== undefined) {
    fail("mcpServers is no longer supported; declare a typed tool instead");
  }
  const tools = raw.tools === undefined ? [] : raw.tools;
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) fail("invalid tools list");
  const names = new Set();
  return tools.map((entry) => {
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
}

function readConfig() {
  const path = process.env.ATTACKGRAPH_TOOLS_MANIFEST || DEFAULT_MANIFEST;
  if (!existsSync(path)) return [];
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    fail("invalid tools manifest: " + (error instanceof Error ? error.message : String(error)));
  }
  return normalizeConfig(raw);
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

function manifest() {
  const tools = readConfig();
  process.stdout.write(
    JSON.stringify({
      protocol: 1,
      node: process.version,
      tools,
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
  const descriptor = readConfig().find((entry) => entry.name === toolName);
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
  const child = spawn(
    descriptor.command[0],
    descriptor.command.slice(1).concat([requestPath, responsePath]),
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    },
  );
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
  writeResponse(responsePath, { error: "unsupported broker action: " + String(request.action) });
  process.exit(1);
}

async function main() {
  const mode = process.argv[2];
  if (mode === "manifest") await manifest();
  else if (mode === "call") callTool(process.argv[3], process.argv[4], process.argv[5]);
  else if (mode !== undefined) requestFileMode(mode, process.argv[3]);
  else fail("usage: tool-broker.mjs <manifest|call|request.json> ...");
}

main().catch((error) => fail(describeError(error)));
`;
