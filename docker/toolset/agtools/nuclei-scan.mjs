import { existsSync, readFileSync } from "node:fs";
import {
  fail,
  limitArray,
  main,
  optionalInteger,
  optionalStringArray,
  readInput,
  removeQuietly,
  requireString,
  runCommand,
  tempPath,
  writeResponse,
} from "./common.mjs";

const TOOL = "nuclei_scan";
const MAX_FINDINGS = 500;
const TEMPLATES = "/opt/attackgraph/nuclei-templates";
const SEVERITIES = ["info", "low", "medium", "high", "critical"];

function normalizeFinding(entry) {
  const info = entry.info;
  return {
    ...(typeof entry["template-id"] === "string" ? { template: entry["template-id"] } : {}),
    ...(typeof info?.name === "string" ? { name: info.name } : {}),
    ...(typeof info?.severity === "string" ? { severity: info.severity } : {}),
    ...(typeof entry.type === "string" ? { type: entry.type } : {}),
    ...(typeof entry.host === "string" ? { host: entry.host } : {}),
    ...(typeof entry["matched-at"] === "string" ? { matchedAt: entry["matched-at"] } : {}),
    ...(typeof entry["matcher-name"] === "string" ? { matcher: entry["matcher-name"] } : {}),
  };
}

main(async () => {
  const [requestPath, responsePath] = process.argv.slice(2);
  if (!requestPath || !responsePath) fail("usage: nuclei-scan.mjs <request> <response>");
  const input = readInput(requestPath, TOOL);

  const target = requireString(input, "target", { maxLength: 2048 });
  const severity = optionalStringArray(input, "severity", {
    maxItems: SEVERITIES.length,
    allowed: SEVERITIES,
  });
  const tags = optionalStringArray(input, "tags", { maxItems: 20 });
  const rateLimit = optionalInteger(input, "rateLimit", { min: 1, max: 500 }) ?? 50;
  const timeoutMs = optionalInteger(input, "timeoutMs", { min: 1000, max: 300000 }) ?? 300000;

  if (!existsSync(TEMPLATES)) {
    fail(`nuclei 模板不存在：${TEMPLATES}（镜像构建时未成功下载模板）`);
  }

  const outputPath = tempPath("attackgraph-nuclei", ".jsonl");
  const args = [
    "-u",
    target,
    "-jsonl",
    "-o",
    outputPath,
    "-nc",
    "-silent",
    "-duc",
    "-ni",
    "-t",
    TEMPLATES,
    "-rl",
    String(rateLimit),
    "-retries",
    "1",
    "-timeout",
    "10",
  ];
  if (severity !== undefined) args.push("-severity", severity.join(","));
  if (tags !== undefined) args.push("-tags", tags.join(","));

  const result = await runCommand("nuclei", args, { timeoutMs });
  let text = "";
  try {
    text = readFileSync(outputPath, "utf8");
  } catch {
    text = "";
  } finally {
    removeQuietly(outputPath);
  }

  if (text.length === 0) {
    if (result.timedOut) fail(`nuclei 超时（${timeoutMs}ms）`);
    // nuclei exits non-zero in some versions when nothing matched; an empty
    // result file is still a valid "no findings" answer.
    if (result.code !== 0 && result.stderr.trim().length > 0) {
      fail(`nuclei 执行失败：${result.stderr.trim()}`);
    }
    writeResponse(responsePath, { target, count: 0, findings: [], truncated: false });
    return;
  }

  const findings = [];
  let malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    try {
      findings.push(normalizeFinding(JSON.parse(line)));
    } catch {
      malformed += 1;
    }
  }
  if (findings.length === 0) {
    fail(result.stderr.trim() || `nuclei 输出无法解析（${malformed} 行）`);
  }
  const limited = limitArray(findings, MAX_FINDINGS);
  writeResponse(responsePath, {
    target,
    count: findings.length,
    findings: limited.items,
    truncated: limited.truncated || result.truncated,
  });
});
