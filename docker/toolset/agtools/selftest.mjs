import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MANIFEST = "/opt/attackgraph/tools.json";
const EXPECTED_TOOLS = ["nmap_scan", "ffuf_scan", "nuclei_scan", "encode_decode", "dns_lookup"];
const workDir = mkdtempSync(join(tmpdir(), "attackgraph-selftest-"));
let counter = 0;

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function fail(message) {
  process.stderr.write(`fail: ${message}\n`);
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Best effort.
  }
  process.exit(1);
}

function check(condition, message) {
  if (!condition) fail(message);
}

function ok(name) {
  process.stdout.write(`ok ${name}\n`);
}

function readManifest() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(MANIFEST, "utf8"));
  } catch (error) {
    fail(`无法读取 ${MANIFEST}: ${describeError(error)}`);
  }
  check(parsed !== null && typeof parsed === "object", "tools.json 必须是对象");
  check(Array.isArray(parsed.tools), "tools.json 缺少 tools 数组");
  return parsed;
}

async function callTool(tools, name, input, timeoutMs) {
  const tool = tools.find((entry) => entry.name === name);
  check(tool !== undefined, `tools.json 未声明 ${name}`);
  check(Array.isArray(tool.command) && tool.command.length >= 2, `${name}.command 非法`);
  const script = tool.command[tool.command.length - 1];
  accessSync(script, constants.R_OK);

  counter += 1;
  const requestPath = join(workDir, `request-${counter}.json`);
  const responsePath = join(workDir, `response-${counter}.json`);
  writeFileSync(requestPath, JSON.stringify({ action: "call", tool: name, input }), "utf8");

  try {
    await execFileAsync(process.execPath, [script, requestPath, responsePath], {
      encoding: "utf8",
      timeout: timeoutMs,
      env: { ...process.env, HOME: process.env.HOME ?? workDir },
    });
  } catch (error) {
    const failure = error ?? {};
    if (failure.killed === true) fail(`${name} 超时（${timeoutMs}ms）`);
    fail(`${name} 执行失败: ${(failure.stderr ?? "").trim() || describeError(error)}`);
  }

  let payload;
  try {
    payload = JSON.parse(readFileSync(responsePath, "utf8"));
  } catch (error) {
    fail(`${name} 未写出合法响应: ${describeError(error)}`);
  }
  if (payload !== null && typeof payload === "object" && typeof payload.error === "string") {
    fail(`${name} 返回错误: ${payload.error}`);
  }
  return payload;
}

async function withHttpServer(run) {
  const server = createServer((request, response) => {
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      Server: "nginx",
      "X-Selftest": "attackgraph",
    });
    response.end(
      `<html><head><title>AttackGraph selftest</title></head><body>${request.url}</body></html>`,
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    check(address !== null && typeof address === "object", "本地 HTTP 服务未监听");
    return await run(address.port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function main() {
  // 1. Base runtime contract.
  check(
    typeof process.versions.node === "string" && process.versions.node.length > 0,
    "node 不可用",
  );
  ok(`node ${process.versions.node}`);
  check(process.getuid?.() !== 0, "不应以 root 运行");
  ok(`uid ${String(process.getuid?.())}`);
  const probe = join("/workspace", `.attackgraph-selftest-${process.pid}`);
  writeFileSync(probe, "ok", "utf8");
  unlinkSync(probe);
  ok("/workspace writable");

  // 2. Manifest and wrapper executability.
  const manifest = readManifest();
  const names = manifest.tools.map((tool) => tool.name);
  for (const name of EXPECTED_TOOLS) {
    check(names.includes(name), `tools.json 缺少 ${name}`);
    const tool = manifest.tools.find((entry) => entry.name === name);
    check(Array.isArray(tool.command) && tool.command.length >= 2, `${name}.command 非法`);
    accessSync(tool.command[tool.command.length - 1], constants.R_OK);
  }
  check(new Set(names).size === names.length, "tools.json 中存在重名工具");
  ok(`manifest ${EXPECTED_TOOLS.length} tools`);

  // 3. Pure Node wrapper round-trip.
  const encoded = await callTool(
    manifest.tools,
    "encode_decode",
    {
      action: "encode",
      scheme: "base64",
      text: "attackgraph selftest",
    },
    15000,
  );
  const decoded = await callTool(
    manifest.tools,
    "encode_decode",
    {
      action: "decode",
      scheme: "base64",
      text: encoded.result,
    },
    15000,
  );
  check(decoded.result === "attackgraph selftest", "encode_decode base64 往返失败");
  ok("encode_decode");

  // 4. DNS resolution (localhost comes from /etc/hosts).
  const dns = await callTool(manifest.tools, "dns_lookup", { host: "localhost", type: "A" }, 15000);
  check(Array.isArray(dns.records) && dns.records.length > 0, "dns_lookup 未返回 A 记录");
  ok("dns_lookup");

  await withHttpServer(async (port) => {
    const target = `http://127.0.0.1:${port}`;

    // 5. nmap against the local listener.
    const nmap = await callTool(
      manifest.tools,
      "nmap_scan",
      { target: "127.0.0.1", ports: String(port), timeoutMs: 30000 },
      60000,
    );
    check(Array.isArray(nmap.ports), "nmap_scan 未返回 ports 数组");
    check(
      nmap.ports.some((entry) => entry.port === port && entry.state === "open"),
      `nmap_scan 未发现本地端口 ${port}`,
    );
    ok("nmap_scan");

    // 6. ffuf against the local listener. Every path returns 200, so the
    // first wordlist entry must show up.
    const ffuf = await callTool(
      manifest.tools,
      "ffuf_scan",
      { url: `${target}/FUZZ`, wordlist: "common", threads: 10, timeoutMs: 30000 },
      60000,
    );
    check(Array.isArray(ffuf.results) && ffuf.results.length > 0, "ffuf_scan 未返回结果");
    ok(`ffuf_scan (${ffuf.results.length} results)`);

    // 7. nuclei against the local listener. Zero findings is acceptable; the
    // point is that templates load and output parsing works offline.
    const nuclei = await callTool(
      manifest.tools,
      "nuclei_scan",
      { target, severity: ["info"], tags: ["tech"], timeoutMs: 120000 },
      150000,
    );
    check(Array.isArray(nuclei.findings), "nuclei_scan 未返回 findings 数组");
    ok(`nuclei_scan (${nuclei.findings.length} findings)`);
  });

  rmSync(workDir, { recursive: true, force: true });
  process.stdout.write("selftest passed\n");
}

main().catch((error) => fail(describeError(error)));
