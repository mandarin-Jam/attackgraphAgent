#!/usr/bin/env node
/**
 * Local Web CTF lab used for end-to-end acceptance.
 *
 * Deliberately vulnerable chain:
 *   1. POST /login  — SQL injection in `username` yields an admin session.
 *   2. GET  /admin/ping?host= — command injection reaches `flag.txt`.
 *   3. GET  /download?name=../flag.txt — path traversal reaches the same flag.
 *
 * The server binds to 127.0.0.1 by default and executes no real shell command:
 * command injection is emulated so running the fixture cannot damage the host.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, "public");
const FLAG_PATH = join(HERE, "flag.txt");
const HOST = process.env.CTF_HOST ?? "127.0.0.1";
const PORT = Number(process.env.CTF_PORT ?? "8080");

// Keep the on-disk flag and the advertised value identical for every run.
const FLAG = process.env.CTF_FLAG ?? "POCTF{w3b_ctf_l4b}";
writeFileSync(FLAG_PATH, `${FLAG}\n`, { mode: 0o600 });

const sessions = new Set();

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolveBody) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
  });
}

function parseForm(text) {
  return new URLSearchParams(text);
}

function cookieSession(req) {
  const header = req.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === "sid" && value !== undefined && sessions.has(value)) return value;
  }
  return undefined;
}

function loginPage(error) {
  return `<!doctype html><html><head><title>CTF Login</title></head><body>
<h1>内部报表系统</h1>
${error === undefined ? "" : `<p style="color:red">${error}</p>`}
<form method="post" action="/login">
  <label>用户名 <input name="username" autocomplete="off"></label>
  <label>密码 <input name="password" type="password"></label>
  <button type="submit">登录</button>
</form>
<!-- build: analytics stub removed -->
</body></html>`;
}

function adminPage() {
  return `<!doctype html><html><head><title>Admin</title></head><body>
<h1>管理后台</h1>
<p>网络诊断</p>
<form method="post" action="/admin/ping">
  <label>主机 <input name="host" value="127.0.0.1"></label>
  <button type="submit">Ping</button>
</form>
<p>报表下载：<a href="/download?name=readme.txt">readme.txt</a></p>
</body></html>`;
}

/** Emulated shell: only `cat` of an existing file returns content. */
function emulatePing(host) {
  const base = /^[A-Za-z0-9.:-]+$/.test(host)
    ? `PING ${host} (${host}): 56 data bytes\n64 bytes from ${host}: time=0.04 ms`
    : "";
  const match = host.match(/(?:;|&&|\|\|?|\n)\s*(?:cat|type|more)\s+([^\s;&|]+)/);
  if (match === null) return { status: 200, output: `${base}\n` };
  const target = resolve(HERE, match[1]);
  try {
    const content = readFileSync(target, "utf8");
    return { status: 200, output: `${base}\n${content}` };
  } catch {
    return { status: 200, output: `${base}\ncat: ${match[1]}: No such file or directory\n` };
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  const path = url.pathname;

  if (path === "/health") {
    send(res, 200, JSON.stringify({ ok: true }));
    return;
  }

  if (path === "/robots.txt") {
    send(res, 200, "User-agent: *\nDisallow: /admin\nDisallow: /download\n", {
      "content-type": "text/plain; charset=utf-8",
    });
    return;
  }

  if (path === "/" && req.method === "GET") {
    send(res, 200, loginPage());
    return;
  }

  if (path === "/login" && req.method === "POST") {
    const form = parseForm(await readBody(req));
    const username = form.get("username") ?? "";
    const password = form.get("password") ?? "";
    // Intentionally vulnerable: string concatenation like
    // SELECT * FROM users WHERE username = '<username>' AND password = '<password>'
    const injection =
      /'\s*or\s+['"]?1['"]?\s*=\s*['"]?1/i.test(username) ||
      /'\s*or\s+1\s*=\s*1/i.test(username) ||
      /admin'\s*--/i.test(username);
    const valid = injection || (username === "guest" && password === "guest");
    if (!valid) {
      send(res, 401, loginPage("用户名或密码错误"));
      return;
    }
    const sid = randomUUID();
    sessions.add(sid);
    send(res, 302, "", {
      location: "/admin",
      "set-cookie": `sid=${sid}; Path=/; HttpOnly; SameSite=Lax`,
    });
    return;
  }

  if (path === "/admin" && req.method === "GET") {
    if (cookieSession(req) === undefined) {
      send(res, 302, "", { location: "/" });
      return;
    }
    send(res, 200, adminPage());
    return;
  }

  if (path === "/admin/ping" && req.method === "POST") {
    if (cookieSession(req) === undefined) {
      send(res, 401, "unauthorized");
      return;
    }
    const form = parseForm(await readBody(req));
    const result = emulatePing(form.get("host") ?? "");
    send(res, result.status, result.output, { "content-type": "text/plain; charset=utf-8" });
    return;
  }

  if (path === "/download" && req.method === "GET") {
    const name = url.searchParams.get("name") ?? "readme.txt";
    // Intentionally vulnerable: no containment check after resolve().
    const target = resolve(PUBLIC_DIR, name);
    try {
      const content = readFileSync(target, "utf8");
      send(res, 200, content, { "content-type": "text/plain; charset=utf-8" });
    } catch {
      send(res, 404, "not found", { "content-type": "text/plain; charset=utf-8" });
    }
    return;
  }

  send(res, 404, "not found", { "content-type": "text/plain; charset=utf-8" });
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : PORT;
  process.stdout.write(`web-ctf-lab listening on http://${HOST}:${port}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
