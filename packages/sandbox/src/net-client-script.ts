/**
 * Container-side TCP client used by `port_scan` and `tcp_request`. It connects
 * to the task SOCKS5 egress proxy, so arbitrary TCP protocols never get a
 * direct route out of the sandbox. Mounted read-only like the HTTP helper.
 *
 * Protocol: `node net-client.mjs <request.json> <response.json>`.
 */
export const NET_CLIENT_SCRIPT = `import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";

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

const proxy = spec.proxy;
if (!proxy || typeof proxy.host !== "string" || typeof proxy.port !== "number") {
  fail("missing SOCKS5 proxy");
}

function socksError(message, socksCode) {
  const error = new Error(message);
  error.socksCode = socksCode;
  return error;
}

function socksConnect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let stage = "greeting";
    let buffer = Buffer.alloc(0);
    let settled = false;

    const failWith = (message, socksCode) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(socksError(message, socksCode));
    };

    socket.setTimeout(timeoutMs, () => failWith("connect timeout"));
    socket.on("error", (error) => failWith(error.message));
    socket.on("close", () => failWith("proxy closed connection"));

    const sendAuth = () => {
      const user = Buffer.from(proxy.username || "", "utf8");
      const pass = Buffer.from(proxy.password || "", "utf8");
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    };

    const sendConnect = () => {
      const target = Buffer.from(host, "utf8");
      socket.write(
        Buffer.concat([
          Buffer.from([5, 1, 0, 3, target.length]),
          target,
          Buffer.from([(port >> 8) & 0xff, port & 0xff]),
        ]),
      );
    };

    socket.on("connect", () => socket.write(Buffer.from([5, 1, 2])));
    socket.on("data", (chunk) => {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === "greeting") {
        if (buffer.length < 2) return;
        if (buffer[0] !== 5 || buffer[1] !== 2) {
          failWith("proxy rejected authentication method");
          return;
        }
        buffer = buffer.subarray(2);
        stage = "auth";
        sendAuth();
      }
      if (stage === "auth") {
        if (buffer.length < 2) return;
        const status = buffer[1];
        buffer = buffer.subarray(2);
        if (status !== 0) {
          failWith("proxy authentication failed", 2);
          return;
        }
        stage = "request";
        sendConnect();
      }
      if (stage === "request") {
        if (buffer.length < 10) return;
        const code = buffer[1];
        buffer = buffer.subarray(10);
        if (code !== 0) {
          failWith("socks connect failed with code " + code, code);
          return;
        }
        settled = true;
        socket.setTimeout(0);
        resolve({ socket, leftover: buffer });
      }
    });
  });
}

async function scan() {
  const started = Date.now();
  const ports = Array.isArray(spec.ports) ? spec.ports : [];
  const results = new Array(ports.length);
  const concurrency = Math.max(1, Math.min(Number(spec.concurrency) || 32, ports.length || 1));
  let next = 0;

  const worker = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= ports.length) return;
      const port = ports[index];
      const portStarted = Date.now();
      try {
        const connection = await socksConnect(spec.target.host, port, spec.timeoutMs);
        connection.socket.destroy();
        results[index] = { port, status: "open", durationMs: Date.now() - portStarted };
      } catch (error) {
        const code = error && error.socksCode;
        results[index] = {
          port,
          status: code === 5 ? "closed" : "filtered",
          durationMs: Date.now() - portStarted,
        };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
  finish(
    {
      host: spec.target.host,
      results,
      durationMs: Date.now() - started,
    },
    0,
  );
}

async function exchange() {
  const started = Date.now();
  let connection;
  try {
    connection = await socksConnect(spec.target.host, spec.target.port, spec.timeoutMs);
  } catch (error) {
    finish(
      {
        connected: false,
        status: error && error.socksCode === 5 ? "closed" : "filtered",
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
      },
      0,
    );
    return;
  }

  const socket = connection.socket;
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  let done = false;
  let idleTimer;

  const complete = () => {
    if (done) return;
    done = true;
    clearTimeout(idleTimer);
    finish(
      {
        connected: true,
        responseBase64: Buffer.concat(chunks).toString("base64"),
        truncated,
        durationMs: Date.now() - started,
      },
      0,
    );
  };

  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(complete, spec.idleTimeoutMs);
  };

  const append = (chunk) => {
    if (chunk.length === 0 || truncated) return;
    const remaining = spec.maxBytes - bytes;
    if (chunk.length > remaining) {
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
      bytes = spec.maxBytes;
      truncated = true;
      socket.destroy();
      complete();
      return;
    }
    chunks.push(chunk);
    bytes += chunk.length;
    if (bytes >= spec.maxBytes) {
      truncated = true;
      socket.destroy();
      complete();
    }
  };

  socket.on("data", (chunk) => {
    append(chunk);
    if (!done) armIdle();
  });
  socket.on("end", complete);
  socket.on("close", complete);
  socket.on("error", complete);

  if (connection.leftover.length > 0) append(connection.leftover);
  if (!done && spec.payloadBase64) socket.write(Buffer.from(spec.payloadBase64, "base64"));
  if (!done) armIdle();
}

if (spec.action === "scan") {
  scan().catch((error) => fail(error instanceof Error ? error.message : String(error)));
} else if (spec.action === "exchange") {
  exchange().catch((error) => fail(error instanceof Error ? error.message : String(error)));
} else {
  fail("unknown action");
}
`;
