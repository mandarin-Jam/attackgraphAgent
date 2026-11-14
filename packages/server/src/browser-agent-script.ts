/**
 * In-sandbox browser daemon. It is written into the task container and driven
 * over stdin/stdout with newline-delimited JSON. The daemon launches Chromium
 * with a private profile and talks raw Chrome DevTools Protocol, so the
 * sandbox image needs Chromium and Node but no Playwright dependency.
 *
 * Protocol:
 *   request  {"id":1,"cmd":"goto","url":"http://target/"}
 *   response {"id":1,"ok":true,"result":{...}}
 *   response {"id":1,"ok":false,"error":"..."}
 */
export const BROWSER_AGENT_SCRIPT = `import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\\n");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findChromium() {
  const candidates = [
    process.env.BROWSER_BIN,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
  ].filter((value) => typeof value === "string" && value.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const probe = spawnSync("sh", ["-c", "command -v chromium || command -v chromium-browser || command -v google-chrome || command -v google-chrome-stable"], { encoding: "utf8" });
  const found = (probe.stdout || "").trim().split("\\n")[0];
  if (found) return found;
  throw new Error("未找到 chromium；请在沙箱镜像中安装 Chromium 或设置 BROWSER_BIN");
}

function startChromium() {
  const binary = findChromium();
  const profileDir = join(tmpdir(), "attackgraph-browser-" + process.pid);
  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });
  const child = spawn(binary, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-software-rasterizer",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,800",
    "--remote-debugging-port=0",
    "--user-data-dir=" + profileDir,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore"] });
  return { child, profileDir };
}

async function waitForDevtools(profileDir, child) {
  const file = join(profileDir, "DevToolsActivePort");
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (existsSync(file)) {
      const lines = readFileSync(file, "utf8").trim().split("\\n");
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0 && lines[1]) {
        return { port, path: lines[1] };
      }
    }
    if (child.exitCode !== null) {
      throw new Error("Chromium 在启动阶段退出，退出码 " + child.exitCode);
    }
    await sleep(50);
  }
  throw new Error("等待 Chromium DevTools 端口超时");
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message || "CDP 调用失败"));
        else entry.resolve(message.result || {});
        return;
      }
      if (typeof message.method === "string") {
        for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
          const waiter = this.waiters[index];
          if (waiter.method === message.method && (waiter.sessionId === undefined || waiter.sessionId === message.sessionId)) {
            this.waiters.splice(index, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(message);
          }
        }
      }
    });
  }

  send(method, params, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params: params || {} };
    if (sessionId !== undefined) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  waitFor(method, sessionId, timeoutMs) {
    return new Promise((resolve, reject) => {
      const waiter = { method, sessionId, resolve, timer: undefined };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error("等待 " + method + " 超时"));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Already closed.
    }
  }
}

let browser = undefined;
let cdp = undefined;
let targetId = undefined;
let sessionId = undefined;

async function ensureBrowser() {
  if (cdp !== undefined && targetId !== undefined && sessionId !== undefined) return;
  const started = startChromium();
  browser = started;
  let devtools;
  try {
    devtools = await waitForDevtools(started.profileDir, started.child);
  } catch (error) {
    try { started.child.kill("SIGKILL"); } catch {}
    throw error;
  }
  const ws = new WebSocket("ws://127.0.0.1:" + devtools.port + devtools.path);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("连接 Chromium DevTools 超时")), 10000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("连接 Chromium DevTools 失败")); }, { once: true });
  });
  cdp = new Cdp(ws);
  const target = await cdp.send("Target.createTarget", { url: "about:blank" });
  targetId = target.targetId;
  const attached = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  sessionId = attached.sessionId;
  await cmd("Page.enable");
  await cmd("Runtime.enable");
  await cmd("Network.enable");
  await cmd("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
}

function cmd(method, params) {
  return cdp.send(method, params, sessionId);
}

async function evaluate(expression) {
  const result = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) {
    const text = result.exceptionDetails.exception && result.exceptionDetails.exception.description
      ? result.exceptionDetails.exception.description
      : "页面脚本执行失败";
    throw new Error(text);
  }
  return result.result ? result.result.value : undefined;
}

async function pageInfo() {
  return await evaluate("({url: location.href, title: document.title, content: document.documentElement ? document.documentElement.outerHTML : ''})");
}

async function settle(ms) {
  if (ms > 0) await sleep(ms);
}

async function goto(message) {
  await ensureBrowser();
  const timeoutMs = message.timeoutMs || 30000;
  const waitUntil = message.waitUntil || "load";
  const event = waitUntil === "domcontentloaded" ? "Page.domContentEventFired" : "Page.loadEventFired";
  const loaded = cdp.waitFor(event, sessionId, timeoutMs);
  const result = await cmd("Page.navigate", { url: message.url, timeout: timeoutMs });
  if (result.errorText) throw new Error("导航失败: " + result.errorText);
  await loaded;
  if (waitUntil === "networkidle") await settle(500);
  await settle(50);
  return await pageInfo();
}

async function click(message) {
  await ensureBrowser();
  const selector = message.selector;
  const expression = "(() => { const el = document.querySelector(" + JSON.stringify(selector) + "); if (!el) throw new Error('未找到元素: " + selector.replace(/["'\\\\]/g, "") + "'); el.scrollIntoView({block:'center'}); el.click(); return true; })()";
  await evaluate(expression);
  await settle(message.waitAfterMs === undefined ? 250 : message.waitAfterMs);
  return await pageInfo();
}

async function typeText(message) {
  await ensureBrowser();
  const selector = message.selector;
  const focus = "(() => { const el = document.querySelector(" + JSON.stringify(selector) + "); if (!el) throw new Error('未找到元素: " + selector.replace(/["'\\\\]/g, "") + "'); el.focus(); return true; })()";
  await evaluate(focus);
  await cmd("Input.insertText", { text: message.text });
  if (message.submit === true) {
    const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await cmd("Input.dispatchKeyEvent", { type: "keyDown", ...key });
    await cmd("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }
  await settle(message.waitAfterMs === undefined ? 250 : message.waitAfterMs);
  return await pageInfo();
}

async function screenshot(message) {
  await ensureBrowser();
  const result = await cmd("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: message.fullPage === true });
  if (!result.data) throw new Error("截图失败");
  return { base64: result.data };
}

async function closePage() {
  if (cdp === undefined || targetId === undefined) return { closed: true };
  try {
    await cdp.send("Target.closeTarget", { targetId });
  } catch {
    // Target may already be gone.
  }
  targetId = undefined;
  sessionId = undefined;
  return { closed: true };
}

async function dispatch(message) {
  switch (message.cmd) {
    case "open": {
      if (targetId !== undefined) await closePage();
      await ensureBrowser();
      return { url: "about:blank", title: "" };
    }
    case "goto": return await goto(message);
    case "click": return await click(message);
    case "type": return await typeText(message);
    case "content": return await pageInfo();
    case "screenshot": return await screenshot(message);
    case "closePage": return await closePage();
    default: throw new Error("未知浏览器命令: " + String(message.cmd));
  }
}

function shutdown() {
  try { if (cdp) cdp.close(); } catch {}
  try { if (browser) browser.child.kill("SIGTERM"); } catch {}
  try { if (browser) rmSync(browser.profileDir, { recursive: true, force: true }); } catch {}
}

let chain = Promise.resolve();
let stopping = false;

async function handleLine(line) {
  if (line.trim().length === 0) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return;
  if (message.cmd === "shutdown") {
    emit({ id: message.id, ok: true, result: { closed: true } });
    stopping = true;
    shutdown();
    setTimeout(() => process.exit(0), 50);
    return;
  }
  try {
    const result = await dispatch(message);
    emit({ id: message.id, ok: true, result });
  } catch (error) {
    emit({ id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

try {
  spawnSync("sh", ["-c", "stty -echo"], { stdio: "inherit" });
} catch {
  // Non-TTY stdin; no echo to disable.
}

process.on("SIGTERM", () => { shutdown(); process.exit(0); });
process.on("SIGINT", () => { shutdown(); process.exit(0); });

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
reader.on("line", (line) => {
  if (stopping) return;
  chain = chain.then(() => handleLine(line)).catch(() => undefined);
});
reader.on("close", () => {
  shutdown();
  process.exit(0);
});

emit({ event: "ready" });
`;
