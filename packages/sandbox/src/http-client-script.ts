/**
 * Container-side HTTP client used by `http_request`. It is written to a
 * read-only host path and mounted into the sandbox, so every request is made
 * directly from the container.
 *
 * Protocol: `node http-client.mjs <request.json> <response.json>`.
 */
export const HTTP_CLIENT_SCRIPT = `import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const inputPath = process.argv[2];
const outputPath = process.argv[3];

function finish(payload, code) {
  try {
    writeFileSync(outputPath, JSON.stringify(payload), "utf8");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  process.exit(code);
}

function fail(message) {
  finish({ error: String(message) }, 1);
}

let spec;
try {
  spec = JSON.parse(readFileSync(inputPath, "utf8"));
} catch (error) {
  fail("invalid request: " + (error instanceof Error ? error.message : String(error)));
}
try {
  unlinkSync(inputPath);
} catch {}

let target;
try {
  target = new URL(spec.url);
} catch (error) {
  fail("invalid URL: " + (error instanceof Error ? error.message : String(error)));
}

const headers = Object.assign({}, spec.headers || {});
headers.Host = target.host;

const body = spec.bodyBase64 === undefined ? undefined : Buffer.from(spec.bodyBase64, "base64");
let settled = false;

function headerPairs(rawHeaders) {
  const pairs = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    pairs.push([rawHeaders[index], rawHeaders[index + 1]]);
  }
  return pairs;
}

function onResponse(response) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  let done = false;

  function complete() {
    if (done) return;
    done = true;
    settled = true;
    finish(
      {
        status: response.statusCode || 0,
        statusText: response.statusMessage || "",
        headers: headerPairs(response.rawHeaders),
        bodyBase64: Buffer.concat(chunks).toString("base64"),
        truncated,
      },
      0,
    );
  }

  response.on("data", (chunk) => {
    if (truncated) return;
    const remaining = spec.maxBytes - bytes;
    if (chunk.length > remaining) {
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      bytes = spec.maxBytes;
      truncated = true;
      response.destroy();
      complete();
      return;
    }
    chunks.push(chunk);
    bytes += chunk.length;
  });
  response.on("end", complete);
  response.on("error", (error) => {
    if (!truncated) fail("response error: " + error.message);
  });
  response.on("close", () => {
    if (!done && truncated) complete();
  });
}

function sendRequest(request) {
  request.setTimeout(spec.timeoutMs, () => {
    request.destroy(new Error("request timeout"));
  });
  request.on("error", (error) => {
    if (!settled) fail("request error: " + error.message);
  });
  if (body !== undefined) request.write(body);
  request.end();
}

function sendDirect() {
  const secure = target.protocol === "https:";
  const options = {
    host: target.hostname,
    port: target.port ? Number(target.port) : secure ? 443 : 80,
    method: spec.method,
    path: target.pathname + target.search,
    headers,
    ...(secure ? { servername: target.hostname } : {}),
  };
  sendRequest((secure ? https : http).request(options, onResponse));
}

sendDirect();
`;
