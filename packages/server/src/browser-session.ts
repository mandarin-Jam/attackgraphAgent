import type {
  BrowserPage,
  BrowserPort,
  ProcessExecResult,
  ProcessReadResult,
  ProcessStopResult,
  ProcessWriteResult,
} from "@attackgraph/sandbox";
import { AttackgraphError } from "@attackgraph/shared";
import { BROWSER_AGENT_SCRIPT } from "./browser-agent-script.js";

/**
 * SBX-3 concrete browser port. It writes a dependency-free Chromium daemon
 * into the task container and exchanges newline-delimited JSON over the
 * existing PTY process transport. All scope and audit decisions remain in the
 * sandbox `BrowserSession`; this class only moves bytes.
 */

export interface BrowserDaemonTransport {
  writeFile(input: {
    containerId: string;
    path: string;
    content: string;
    mode?: number;
  }): Promise<{ path: string; size: number }>;
  start(input: {
    containerId: string;
    command: string;
    wait?: boolean;
    env?: Record<string, string>;
    maxBufferBytes?: number;
  }): Promise<ProcessExecResult>;
  write(sessionId: string, chars: string): ProcessWriteResult | Promise<ProcessWriteResult>;
  read(sessionId: string, maxBytes?: number): ProcessReadResult | Promise<ProcessReadResult>;
  stop(sessionId: string): Promise<ProcessStopResult>;
}

export interface CdpBrowserPortOptions {
  transport: BrowserDaemonTransport;
  containerId: () => Promise<string>;
  /** Path inside the container for the daemon script. */
  scriptPath?: string;
  /** Override the launch command, e.g. an absolute node path. */
  launchCommand?: string;
  requestTimeoutMs?: number;
  now?: () => Date;
}

interface PageInfo {
  url: string;
  title: string;
  content: string;
}

const DEFAULT_SCRIPT_PATH = "/tmp/.attackgraph/browser-agent.mjs";
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const READ_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_PROTOCOL_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_SCREENSHOT_BASE64 = 32 * 1024 * 1024;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ProtocolResponse {
  id?: number;
  ok?: boolean;
  result?: unknown;
  error?: string;
  event?: string;
}

export class CdpBrowserPort implements BrowserPort {
  private readonly scriptPath: string;
  private readonly requestTimeoutMs: number;
  private sessionId: string | undefined;
  private starting: Promise<string> | undefined;
  private writtenContainer: string | undefined;
  private sequence = 0;
  private buffer = "";
  private currentPage: CdpBrowserPage | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: CdpBrowserPortOptions) {
    this.scriptPath = options.scriptPath ?? DEFAULT_SCRIPT_PATH;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async newPage(): Promise<BrowserPage> {
    await this.command({ cmd: "open" });
    const page = new CdpBrowserPage(this);
    this.currentPage = page;
    return page;
  }

  async close(): Promise<void> {
    const sessionId = this.sessionId;
    this.sessionId = undefined;
    this.currentPage = undefined;
    this.buffer = "";
    if (sessionId === undefined) return;
    await this.command({ cmd: "shutdown" }, 2_000, sessionId).catch(() => undefined);
    await this.options.transport.stop(sessionId).catch(() => undefined);
  }

  async closePage(page: CdpBrowserPage): Promise<void> {
    if (this.currentPage !== page) return;
    this.currentPage = undefined;
    await this.command({ cmd: "closePage" }).catch(() => undefined);
  }

  /** Serialize CDP requests: the daemon handles one command at a time. */
  async command(
    payload: Record<string, unknown>,
    timeoutMs?: number,
    overridden?: string,
  ): Promise<unknown> {
    const run = async (): Promise<unknown> => {
      const sessionId = overridden ?? (await this.ensureDaemon());
      return this.send(sessionId, payload, timeoutMs ?? this.requestTimeoutMs);
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async ensureDaemon(): Promise<string> {
    if (this.sessionId !== undefined) return this.sessionId;
    if (this.starting !== undefined) return this.starting;
    this.starting = this.startDaemon().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startDaemon(): Promise<string> {
    const containerId = await this.options.containerId();
    if (this.writtenContainer !== containerId) {
      await this.options.transport.writeFile({
        containerId,
        path: this.scriptPath,
        content: BROWSER_AGENT_SCRIPT,
        mode: 0o755,
      });
      this.writtenContainer = containerId;
    }
    const command = this.options.launchCommand ?? `node ${shellQuote(this.scriptPath)}`;
    const started = await this.options.transport.start({
      containerId,
      command,
      wait: false,
      maxBufferBytes: MAX_PROTOCOL_BUFFER_BYTES,
    });
    if (!started.running) {
      throw new AttackgraphError("SANDBOX_ERROR", "浏览器守护进程启动后立即退出", {
        output: started.output.slice(0, 2_000),
        exitCode: started.exitCode,
      });
    }
    this.sessionId = started.sessionId;
    this.buffer = started.output;
    return started.sessionId;
  }

  private async send(
    sessionId: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const id = ++this.sequence;
    try {
      await this.options.transport.write(sessionId, `${JSON.stringify({ id, ...payload })}\n`);
    } catch (error) {
      throw new AttackgraphError(
        "SANDBOX_ERROR",
        error instanceof Error ? error.message : "无法写入浏览器守护进程",
      );
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const read = await this.options.transport.read(sessionId, READ_CHUNK_BYTES);
      if (read.output.length > 0) this.buffer += read.output;
      if (this.buffer.length > MAX_PROTOCOL_BUFFER_BYTES) {
        throw new AttackgraphError("SANDBOX_ERROR", "浏览器协议缓冲区溢出");
      }
      const response = this.takeResponse(id);
      if (response !== undefined) {
        if (response.ok === true) return response.result;
        throw new AttackgraphError("SANDBOX_ERROR", response.error ?? "浏览器操作失败", { id });
      }
      if (!read.running) {
        this.sessionId = undefined;
        throw new AttackgraphError("SANDBOX_ERROR", "浏览器守护进程已退出", {
          exitCode: read.exitCode,
          tail: this.buffer.slice(-2_000),
        });
      }
      await sleep(10);
    }
    throw new AttackgraphError("SANDBOX_ERROR", "浏览器操作超时", { id, timeoutMs });
  }

  private takeResponse(id: number): ProtocolResponse | undefined {
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let parsed: ProtocolResponse;
      try {
        parsed = JSON.parse(trimmed) as ProtocolResponse;
      } catch {
        // PTY echo and partial frames are expected; only JSON responses matter.
        continue;
      }
      if (parsed.event === "fatal") {
        throw new AttackgraphError("SANDBOX_ERROR", parsed.error ?? "浏览器守护进程错误");
      }
      if (parsed.id === id && typeof parsed.ok === "boolean") return parsed;
    }
    return undefined;
  }
}

export class CdpBrowserPage implements BrowserPage {
  private currentUrl = "about:blank";

  constructor(private readonly port: CdpBrowserPort) {}

  async goto(
    url: string,
    options?: { timeoutMs?: number; waitUntil?: "load" | "domcontentloaded" | "networkidle" },
  ): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const info = (await this.port.command(
      {
        cmd: "goto",
        url,
        timeoutMs,
        ...(options?.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
      },
      timeoutMs + 5_000,
    )) as PageInfo;
    this.currentUrl = info.url;
  }

  url(): string {
    return this.currentUrl;
  }

  async title(): Promise<string> {
    const info = (await this.port.command({ cmd: "content" })) as PageInfo;
    this.currentUrl = info.url;
    return info.title;
  }

  async content(): Promise<string> {
    const info = (await this.port.command({ cmd: "content" })) as PageInfo;
    this.currentUrl = info.url;
    return info.content;
  }

  async click(selector: string): Promise<void> {
    const info = (await this.port.command({ cmd: "click", selector })) as PageInfo;
    this.currentUrl = info.url;
  }

  async type(selector: string, text: string, options?: { submit?: boolean }): Promise<void> {
    const info = (await this.port.command({
      cmd: "type",
      selector,
      text,
      ...(options?.submit === true ? { submit: true } : {}),
    })) as PageInfo;
    this.currentUrl = info.url;
  }

  async screenshot(options?: { fullPage?: boolean }): Promise<Uint8Array> {
    const result = (await this.port.command({
      cmd: "screenshot",
      fullPage: options?.fullPage === true,
    })) as { base64: string };
    if (typeof result.base64 !== "string" || result.base64.length > MAX_SCREENSHOT_BASE64) {
      throw new AttackgraphError("SANDBOX_ERROR", "截图数据无效或过大");
    }
    return Buffer.from(result.base64, "base64");
  }

  async close(): Promise<void> {
    await this.port.closePage(this);
  }
}
