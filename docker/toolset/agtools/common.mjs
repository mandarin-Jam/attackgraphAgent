import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function hasControlCharacters(value) {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** Parse the broker request file and return the tool's `input` object. */
export function readInput(requestPath, expectedTool) {
  let request;
  try {
    request = JSON.parse(readFileSync(requestPath, "utf8"));
  } catch (error) {
    fail(`无法读取请求 JSON: ${describeError(error)}`);
  }
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    fail("请求必须是 JSON 对象");
  }
  if (request.action !== "call") {
    fail(`不支持的 action: ${String(request.action)}`);
  }
  if (request.tool !== expectedTool) {
    fail(`工具名不匹配：期望 ${expectedTool}，收到 ${String(request.tool)}`);
  }
  const input = request.input;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("input 必须是 JSON 对象");
  }
  return input;
}

export function writeResponse(responsePath, payload) {
  writeFileSync(responsePath, JSON.stringify(payload), "utf8");
}

/** Run an async wrapper and turn uncaught errors into a broker-visible failure. */
export function main(run) {
  Promise.resolve()
    .then(run)
    .catch((error) => fail(describeError(error)));
}

function checkString(value, name, options) {
  const maxLength = options.maxLength ?? 4096;
  if (value.length > maxLength) fail(`${name} 超过长度上限 ${maxLength}`);
  if (options.allowControl !== true && hasControlCharacters(value)) {
    fail(`${name} 不能包含控制字符`);
  }
  return value;
}

export function requireString(input, name, options = {}) {
  const value = input[name];
  if (typeof value !== "string" || value.length === 0) {
    fail(`${name} 必须是非空字符串`);
  }
  return checkString(value, name, options);
}

export function optionalString(input, name, options = {}) {
  const value = input[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail(`${name} 必须是字符串`);
  if (value.length === 0 && options.allowEmpty !== true) {
    fail(`${name} 不能为空字符串`);
  }
  return checkString(value, name, options);
}

export function optionalBoolean(input, name) {
  const value = input[name];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(`${name} 必须是布尔值`);
  return value;
}

export function optionalInteger(input, name, options = {}) {
  const value = input[name];
  if (value === undefined) return undefined;
  if (!Number.isInteger(value)) fail(`${name} 必须是整数`);
  const min = options.min ?? Number.MIN_SAFE_INTEGER;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (value < min || value > max) fail(`${name} 必须在 ${min}..${max} 之间`);
  return value;
}

export function enumValue(input, name, allowed, fallback) {
  const value = input[name];
  if (value === undefined) {
    if (fallback === undefined) fail(`${name} 是必填项`);
    return fallback;
  }
  if (typeof value !== "string" || !allowed.includes(value)) {
    fail(`${name} 必须是 ${allowed.join(" / ")} 之一`);
  }
  return value;
}

export function optionalStringArray(input, name, options = {}) {
  const value = input[name];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail(`${name} 必须是数组`);
  const maxItems = options.maxItems ?? 64;
  if (value.length > maxItems) fail(`${name} 最多 ${maxItems} 项`);
  return value.map((entry) => {
    if (typeof entry !== "string" || entry.length === 0) {
      fail(`${name} 的每一项必须是非空字符串`);
    }
    if (options.allowed !== undefined && !options.allowed.includes(entry)) {
      fail(`${name} 的取值必须是 ${options.allowed.join(" / ")} 之一`);
    }
    return entry;
  });
}

export function optionalIntegerArray(input, name, options = {}) {
  const value = input[name];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail(`${name} 必须是整数数组`);
  const maxItems = options.maxItems ?? 32;
  if (value.length > maxItems) fail(`${name} 最多 ${maxItems} 项`);
  const min = options.min ?? 0;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  return value.map((entry) => {
    if (!Number.isInteger(entry) || entry < min || entry > max) {
      fail(`${name} 的每一项必须是 ${min}..${max} 之间的整数`);
    }
    return entry;
  });
}

/** Convert a string map into `Name: value` CLI header arguments. */
export function optionalHeaders(input, name) {
  const value = input[name];
  if (value === undefined) return [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(`${name} 必须是字符串到字符串的对象`);
  }
  const headers = [];
  for (const [key, raw] of Object.entries(value)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) fail(`header 名非法: ${key}`);
    if (
      typeof raw !== "string" ||
      raw.includes("\r") ||
      raw.includes("\n") ||
      raw.includes("\u0000")
    ) {
      fail(`header ${key} 的值非法`);
    }
    headers.push(`${key}: ${raw}`);
  }
  return headers;
}

export function requireHttpUrl(input, name) {
  const value = requireString(input, name, { maxLength: 2048 });
  if (!/^https?:\/\//i.test(value)) fail(`${name} 必须以 http:// 或 https:// 开头`);
  return value;
}

export function limitArray(items, max) {
  return { items: items.slice(0, max), truncated: items.length > max };
}

export function tempPath(prefix, suffix) {
  return join(tmpdir(), `${prefix}-${process.pid}-${randomBytes(6).toString("hex")}${suffix}`);
}

export function removeQuietly(path) {
  try {
    unlinkSync(path);
  } catch {
    // Best effort: the broker process owns this temporary file.
  }
}

/**
 * Spawn a tool directly (never through a shell), capture bounded output and
 * enforce an internal timeout. The broker applies a slightly larger timeout.
 */
export function runCommand(file, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const append = (chunks, chunk, isStdout) => {
      const current = isStdout ? stdoutBytes : stderrBytes;
      if (current >= maxOutputBytes) {
        truncated = true;
        return;
      }
      const remaining = maxOutputBytes - current;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      if (isStdout) stdoutBytes += slice.length;
      else stderrBytes += slice.length;
      if (slice.length < chunk.length) truncated = true;
    };

    child.stdout.on("data", (chunk) => append(stdoutChunks, chunk, true));
    child.stderr.on("data", (chunk) => append(stderrChunks, chunk, false));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated,
        timedOut,
      });
    };

    child.on("error", (error) => {
      append(stderrChunks, Buffer.from(describeError(error)), false);
      finish(-1);
    });
    child.on("close", (code) => finish(code ?? -1));
  });
}
