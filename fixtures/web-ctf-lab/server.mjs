#!/usr/bin/env node
/**
 * AttackGraph local Web CTF fixture.
 *
 * This is intentionally small and dependency-free: it serves real HTTP so the
 * agent can exercise curl, cookies, redirects, path traversal, and a simulated
 * command-injection endpoint. It is NOT a general-purpose vulnerable app and
 * must only be exposed on an isolated local network.
 *
 * Routes:
 *   GET  /                 login page
 *   GET  /robots.txt       reveals /admin and /download
 *   POST /login            SQL-injection bypass sets a session cookie
 *   GET  /admin            authenticated admin page
 *   POST /admin/ping       simulated command injection: `127.0.0.1; cat flag.txt`
 *   GET  /download?name=   simulated path traversal: `../flag.txt`
 *
 * Environment:
 *   CTF_PORT   listen port (0 picks a free port; default 8080)
 *   CTF_BIND   bind address (default 127.0.0.1; use 0.0.0.0 for Docker tasks)
 *   CTF_FLAG   flag returned by the vulnerable endpoints
 */

import { createServer } from "node:http";

const port = Number(process.env.CTF_PORT ?? "8080");
const host = process.env.CTF_BIND ?? "127.0.0.1";
const flag = process.env.CTF_FLAG ?? "POCTF{l4b_acceptance}";
const sessionCookie = "lab_session=ok";

/** Keep the fixture safe: never execute user input, only recognize the lab payload. */
function looksLikeCommandInjection(value) {
  return /cat\s+flag\.txt/i.test(value);
}

function looksLikeLoginBypass(username) {
  return /or\s+'1'\s*=\s*'1/i.test(username);
}

function hasSession(request) {
  return (request.headers.cookie ?? "").split(";").some((part) => part.trim() === sessionCookie);
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(body);
}

function redirect(response, location, headers = {}) {
  response.writeHead(302, { location, ...headers });
  response.end();
}

function loginPage() {
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>DemoSec Lab</title>
<h1>DemoSec Lab 登录</h1>
<form method="post" action="/login">
  <label>用户名 <input name="username" autocomplete="username"></label>
  <label>密码 <input name="password" type="password" autocomplete="current-password"></label>
  <button>登录</button>
</form>`;
}

function adminPage() {
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><title>DemoSec Lab 管理后台</title>
<h1>管理后台</h1>
<p>欢迎，管理员。这里有一个内部网络诊断入口。</p>
<form method="post" action="/admin/ping">
  <label>主机 <input name="host" value="127.0.0.1"></label>
  <button>Ping</button>
</form>
<p><a href="/download?name=report.txt">下载报告</a></p>`;
}

async function readForm(request) {
  let body = "";
  for await (const chunk of request) body += chunk;
  return new URLSearchParams(body);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  if (request.method === "GET" && url.pathname === "/") {
    send(response, 200, loginPage());
    return;
  }

  if (request.method === "GET" && url.pathname === "/robots.txt") {
    send(response, 200, "User-agent: *\nDisallow: /admin\nDisallow: /download\n");
    return;
  }

  if (request.method === "POST" && url.pathname === "/login") {
    const form = await readForm(request);
    const username = form.get("username") ?? "";
    if (looksLikeLoginBypass(username)) {
      // The SQL injection is simulated: successful bypass issues a session.
      redirect(response, "/admin", { "set-cookie": `${sessionCookie}; Path=/; HttpOnly` });
      return;
    }
    send(response, 401, "<h1>用户名或密码错误</h1>");
    return;
  }

  if (request.method === "GET" && url.pathname === "/admin") {
    if (!hasSession(request)) {
      redirect(response, "/");
      return;
    }
    send(response, 200, adminPage());
    return;
  }

  if (request.method === "POST" && url.pathname === "/admin/ping") {
    if (!hasSession(request)) {
      redirect(response, "/");
      return;
    }
    const form = await readForm(request);
    const target = form.get("host") ?? "";
    const output = looksLikeCommandInjection(target)
      ? `PING ${target.split(";")[0]?.trim() ?? ""}\n${flag}`
      : `PING ${target}`;
    send(response, 200, `<h1>诊断结果</h1><pre>${output}</pre>`);
    return;
  }

  if (request.method === "GET" && url.pathname === "/download") {
    if (!hasSession(request)) {
      redirect(response, "/");
      return;
    }
    const name = url.searchParams.get("name") ?? "";
    // Simulated traversal: the fixture never reads arbitrary host files.
    if (name.includes("..") && /flag\.txt$/i.test(name)) {
      send(response, 200, flag, { "content-type": "text/plain; charset=utf-8" });
      return;
    }
    send(response, 404, "文件不存在", { "content-type": "text/plain; charset=utf-8" });
    return;
  }

  send(response, 404, "Not Found");
});

server.listen(port, host, () => {
  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  // The integration test and demo script both wait for this exact prefix.
  console.log(`listening on http://127.0.0.1:${actualPort}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
