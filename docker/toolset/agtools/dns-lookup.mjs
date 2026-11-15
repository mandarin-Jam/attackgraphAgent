import { lookup, Resolver } from "node:dns/promises";
import {
  enumValue,
  fail,
  main,
  optionalInteger,
  readInput,
  requireString,
  writeResponse,
} from "./common.mjs";

const TOOL = "dns_lookup";
const TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "ALL"];
const IGNORED_CODES = new Set(["ENODATA", "ENOTFOUND", "ENOTIMP", "ESERVFAIL", "EREFUSED"]);

async function withTimeout(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`DNS 查询超时（${timeoutMs}ms）`);
          error.code = "ETIMEOUT";
          reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function settle(promise) {
  try {
    return await promise;
  } catch (error) {
    if (IGNORED_CODES.has(error.code)) return undefined;
    throw error;
  }
}

async function lookupAddresses(host, family, timeoutMs) {
  const addresses = await settle(
    withTimeout(lookup(host, { all: true, verbatim: true }), timeoutMs),
  );
  return (addresses ?? []).filter((entry) => entry.family === family).map((entry) => entry.address);
}

async function queryType(resolver, host, type, timeoutMs) {
  switch (type) {
    case "A":
      return lookupAddresses(host, 4, timeoutMs);
    case "AAAA":
      return lookupAddresses(host, 6, timeoutMs);
    case "CNAME":
      return (await settle(withTimeout(resolver.resolveCname(host), timeoutMs))) ?? [];
    case "MX": {
      const records = (await settle(withTimeout(resolver.resolveMx(host), timeoutMs))) ?? [];
      return records.map((entry) => ({ priority: entry.priority, exchange: entry.exchange }));
    }
    case "TXT": {
      const records = (await settle(withTimeout(resolver.resolveTxt(host), timeoutMs))) ?? [];
      return records.map((chunks) => chunks.join(""));
    }
    case "NS":
      return (await settle(withTimeout(resolver.resolveNs(host), timeoutMs))) ?? [];
    default:
      fail(`不支持的类型: ${type}`);
  }
}

main(async () => {
  const [requestPath, responsePath] = process.argv.slice(2);
  if (!requestPath || !responsePath) fail("usage: dns-lookup.mjs <request> <response>");
  const input = readInput(requestPath, TOOL);

  const host = requireString(input, "host", { maxLength: 253 });
  if (/\s/.test(host)) fail("host 不能包含空白字符");
  const type = enumValue(input, "type", TYPES, "A");
  const timeoutMs = optionalInteger(input, "timeoutMs", { min: 500, max: 30000 }) ?? 5000;
  const resolver = new Resolver({ timeout: Math.min(timeoutMs, 10000), tries: 2 });

  if (type === "ALL") {
    const [a, aaaa, cname, mx, txt, ns] = await Promise.all([
      queryType(resolver, host, "A", timeoutMs),
      queryType(resolver, host, "AAAA", timeoutMs),
      queryType(resolver, host, "CNAME", timeoutMs),
      queryType(resolver, host, "MX", timeoutMs),
      queryType(resolver, host, "TXT", timeoutMs),
      queryType(resolver, host, "NS", timeoutMs),
    ]);
    writeResponse(responsePath, {
      host,
      type,
      records: { A: a, AAAA: aaaa, CNAME: cname, MX: mx, TXT: txt, NS: ns },
    });
    return;
  }

  writeResponse(responsePath, {
    host,
    type,
    records: await queryType(resolver, host, type, timeoutMs),
  });
});
