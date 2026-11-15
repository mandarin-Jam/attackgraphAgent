import {
  fail,
  limitArray,
  main,
  optionalBoolean,
  optionalInteger,
  optionalString,
  readInput,
  requireString,
  runCommand,
  writeResponse,
} from "./common.mjs";

const TOOL = "nmap_scan";
const MAX_PORTS = 2048;

function validatePorts(value) {
  if (!/^[0-9,-]+$/.test(value)) fail("ports 只允许数字、逗号和连字符");
  for (const part of value.split(",")) {
    if (part.length === 0) fail("ports 格式非法");
    const range = part.split("-");
    if (range.length > 2) fail(`端口段非法：${part}`);
    const numbers = range.map((entry) => Number(entry));
    if (numbers.some((entry) => !Number.isInteger(entry) || entry < 1 || entry > 65535)) {
      fail(`端口必须在 1..65535 之间：${part}`);
    }
    if (numbers.length === 2 && numbers[0] > numbers[1]) {
      fail(`端口范围起止颠倒：${part}`);
    }
  }
}

function parseGreppable(stdout, target) {
  const ports = [];
  const addresses = [];
  for (const line of stdout.split(/\r?\n/)) {
    const host = line.match(/^Host:\s+(\S+)\s+\(([^)]*)\)/);
    if (host !== null && host[2].length > 0) addresses.push(host[2]);
    const marker = "Ports: ";
    const index = line.indexOf(marker);
    if (index < 0) continue;
    const section = line.slice(index + marker.length).split("\t")[0];
    for (const entry of section.split(", ")) {
      const fields = entry.split("/");
      if (fields.length < 5) continue;
      ports.push({
        port: Number(fields[0]),
        state: fields[1],
        protocol: fields[2],
        service: fields[4],
        ...(fields[6] === undefined || fields[6] === "" ? {} : { version: fields[6] }),
      });
      if (ports.length >= MAX_PORTS) break;
    }
  }
  const limited = limitArray(ports, MAX_PORTS);
  return {
    target,
    addresses: [...new Set(addresses)],
    ports: limited.items,
    truncated: limited.truncated,
  };
}

main(async () => {
  const [requestPath, responsePath] = process.argv.slice(2);
  if (!requestPath || !responsePath) fail("usage: nmap-scan.mjs <request> <response>");
  const input = readInput(requestPath, TOOL);

  const target = requireString(input, "target", { maxLength: 253 });
  const ports = optionalString(input, "ports", { maxLength: 512 });
  const topPorts = optionalInteger(input, "topPorts", { min: 1, max: 65535 });
  if (ports !== undefined && topPorts !== undefined) {
    fail("ports 与 topPorts 只能提供一个");
  }
  if (ports !== undefined) validatePorts(ports);

  const timeoutMs = optionalInteger(input, "timeoutMs", { min: 1000, max: 120000 }) ?? 120000;
  const args = ["-Pn", "-T4", "--max-retries", "2", "-oG", "-"];
  args.push(optionalBoolean(input, "syn") === true ? "-sS" : "-sT");
  if (optionalBoolean(input, "serviceDetection") === true) args.push("-sV");
  if (optionalBoolean(input, "scripts") === true) args.push("-sC");
  if (ports !== undefined) args.push("-p", ports);
  else args.push("--top-ports", String(topPorts ?? 100));
  args.push("--host-timeout", `${Math.max(1000, timeoutMs - 5000)}ms`, target);

  const result = await runCommand("nmap", args, { timeoutMs });
  if (result.timedOut) fail(`nmap 超时（${timeoutMs}ms）`);
  if (result.code !== 0 && !result.stdout.includes("Host:")) {
    fail(`nmap 执行失败：${result.stderr.trim() || `退出码 ${result.code}`}`);
  }
  writeResponse(responsePath, parseGreppable(result.stdout, target));
});
