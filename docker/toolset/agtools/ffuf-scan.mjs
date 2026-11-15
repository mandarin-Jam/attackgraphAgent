import { readFileSync } from "node:fs";
import {
  enumValue,
  fail,
  limitArray,
  main,
  optionalBoolean,
  optionalHeaders,
  optionalInteger,
  optionalIntegerArray,
  optionalStringArray,
  readInput,
  removeQuietly,
  requireHttpUrl,
  runCommand,
  tempPath,
  writeResponse,
} from "./common.mjs";

const TOOL = "ffuf_scan";
const MAX_RESULTS = 500;
const WORDLISTS = {
  common: "/opt/attackgraph/wordlists/common.txt",
  api: "/opt/attackgraph/wordlists/api.txt",
  params: "/opt/attackgraph/wordlists/params.txt",
};
const METHODS = ["GET", "POST", "PUT", "DELETE", "HEAD", "OPTIONS"];
const EXTENSIONS = ["php", "html", "htm", "js", "json", "txt", "bak", "zip", "xml"];

function normalizeResults(rawResults) {
  return rawResults.map((entry) => {
    const input = entry.input;
    const path = typeof input?.FUZZ === "string" ? input.FUZZ : "";
    const contentType = entry["content-type"] ?? entry.content_type;
    return {
      path,
      status: entry.status,
      length: entry.length,
      words: entry.words,
      lines: entry.lines,
      url: entry.url,
      ...(typeof entry.redirectlocation === "string" && entry.redirectlocation.length > 0
        ? { redirect: entry.redirectlocation }
        : {}),
      ...(typeof contentType === "string" && contentType.length > 0 ? { contentType } : {}),
      ...(typeof entry.duration === "number"
        ? { durationMs: Math.round(entry.duration / 1e6) }
        : {}),
    };
  });
}

main(async () => {
  const [requestPath, responsePath] = process.argv.slice(2);
  if (!requestPath || !responsePath) fail("usage: ffuf-scan.mjs <request> <response>");
  const input = readInput(requestPath, TOOL);

  const url = requireHttpUrl(input, "url");
  if (!url.includes("FUZZ")) fail("url 必须包含 FUZZ 占位符");
  const wordlist = enumValue(input, "wordlist", Object.keys(WORDLISTS), "common");
  const method = enumValue(input, "method", METHODS, "GET");
  const threads = optionalInteger(input, "threads", { min: 1, max: 100 }) ?? 20;
  const timeoutMs = optionalInteger(input, "timeoutMs", { min: 1000, max: 120000 }) ?? 120000;
  const matchStatus = optionalIntegerArray(input, "matchStatus", { min: 100, max: 599 });
  const filterStatus = optionalIntegerArray(input, "filterStatus", { min: 100, max: 599 });
  const extensions = optionalStringArray(input, "extensions", {
    maxItems: EXTENSIONS.length,
    allowed: EXTENSIONS,
  });
  const headers = optionalHeaders(input, "headers");
  const followRedirects = optionalBoolean(input, "followRedirects") === true;

  const outputPath = tempPath("attackgraph-ffuf", ".json");
  const args = [
    "-u",
    url,
    "-w",
    WORDLISTS[wordlist],
    "-of",
    "json",
    "-o",
    outputPath,
    "-noninteractive",
    "-s",
    "-t",
    String(threads),
    "-timeout",
    "10",
    "-X",
    method,
  ];
  if (matchStatus !== undefined) args.push("-mc", matchStatus.join(","));
  if (filterStatus !== undefined) args.push("-fc", filterStatus.join(","));
  if (extensions !== undefined) args.push("-e", extensions.map((entry) => `.${entry}`).join(","));
  if (followRedirects) args.push("-r");
  for (const header of headers) args.push("-H", header);

  const result = await runCommand("ffuf", args, { timeoutMs });
  let payload;
  try {
    payload = JSON.parse(readFileSync(outputPath, "utf8"));
  } catch {
    payload = undefined;
  } finally {
    removeQuietly(outputPath);
  }

  if (payload === undefined) {
    if (result.timedOut) fail(`ffuf 超时（${timeoutMs}ms）`);
    fail(`ffuf 未产生可解析结果：${result.stderr.trim() || `退出码 ${result.code}`}`);
  }
  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  const normalized = normalizeResults(rawResults);
  if (result.code !== 0 && normalized.length === 0) {
    fail(`ffuf 执行失败：${result.stderr.trim() || `退出码 ${result.code}`}`);
  }
  const limited = limitArray(normalized, MAX_RESULTS);
  writeResponse(responsePath, {
    url,
    wordlist,
    count: normalized.length,
    results: limited.items,
    truncated: limited.truncated || result.truncated,
  });
});
