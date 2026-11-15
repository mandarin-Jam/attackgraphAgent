/**
 * Container-side TCP client used by `port_scan` and `tcp_request`. It connects
 * directly from the sandbox to the target. Mounted read-only like the HTTP
 * helper.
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

function connectDirect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let settled = false;

    const failWith = (error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };

    socket.setTimeout(timeoutMs, () => failWith(new Error("connect timeout")));
    socket.on("error", failWith);
    socket.on("connect", () => {
      settled = true;
      socket.setTimeout(0);
      resolve(socket);
    });
  });
}

function statusFor(error) {
  return error && error.code === "ECONNREFUSED" ? "closed" : "filtered";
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
        const socket = await connectDirect(spec.target.host, port, spec.timeoutMs);
        socket.destroy();
        results[index] = { port, status: "open", durationMs: Date.now() - portStarted };
      } catch (error) {
        results[index] = {
          port,
          status: statusFor(error),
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
  let socket;
  try {
    socket = await connectDirect(spec.target.host, spec.target.port, spec.timeoutMs);
  } catch (error) {
    finish(
      {
        connected: false,
        status: statusFor(error),
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
      },
      0,
    );
    return;
  }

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

  if (spec.payloadBase64) socket.write(Buffer.from(spec.payloadBase64, "base64"));
  armIdle();
}

if (spec.action === "scan") {
  scan().catch((error) => fail(error instanceof Error ? error.message : String(error)));
} else if (spec.action === "exchange") {
  exchange().catch((error) => fail(error instanceof Error ? error.message : String(error)));
} else {
  fail("unknown action");
}
`;
