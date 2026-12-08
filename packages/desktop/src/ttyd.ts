import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { connect, createServer } from "node:net";

/**
 * 宿主侧终端桥：用成熟的 ttyd 提供 PTY + WebSocket + xterm 前端。
 *
 * 每个任务一个 ttyd 进程：
 *   ttyd -i 127.0.0.1 -p <随机端口> -b /<随机 token> -W -o \
 *        docker exec -it <container> bash
 * 渲染进程用 `<webview>` 打开 `http://127.0.0.1:<port>/<token>/`，键盘输入、
 * 尺寸、粘贴全部由 ttyd 自带前端处理；关闭面板即结束进程。
 */

export interface TtydOptions {
  /** Bundled ttyd binary path. */
  binaryPath: string;
  /** Docker CLI used to exec into the container; defaults to `docker`. */
  dockerCli?: string;
  /** How long to wait for the loopback listener. */
  timeoutMs?: number;
}

interface Session {
  proc: ChildProcess;
  url: string;
  stderr: string;
}

export function ttydArgs(input: {
  port: number;
  token: string;
  containerId: string;
  dockerCli?: string;
}): string[] {
  return [
    "-i",
    "127.0.0.1",
    "-p",
    String(input.port),
    "-b",
    `/${input.token}`,
    "-W",
    "-o",
    "-t",
    "disableLeaveAlert=true",
    input.dockerCli ?? "docker",
    "exec",
    "-it",
    input.containerId,
    "bash",
  ];
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("无法分配本地端口"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
      socket.setTimeout(500, () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    if (Date.now() > deadline) throw new Error("ttyd 启动超时");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export class TtydManager {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly options: TtydOptions) {}

  async open(taskId: string, containerId: string): Promise<{ url: string }> {
    const existing = this.sessions.get(taskId);
    if (existing !== undefined) return { url: existing.url };

    if (!existsSync(this.options.binaryPath)) {
      throw new Error(`ttyd 二进制不存在：${this.options.binaryPath}`);
    }

    const port = await freePort();
    const token = randomBytes(16).toString("hex");
    const proc = spawn(
      this.options.binaryPath,
      ttydArgs({
        port,
        token,
        containerId,
        ...(this.options.dockerCli === undefined ? {} : { dockerCli: this.options.dockerCli }),
      }),
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );

    const session: Session = {
      proc,
      url: `http://127.0.0.1:${port}/${token}/`,
      stderr: "",
    };
    const remember = (chunk: Buffer): void => {
      session.stderr = `${session.stderr}${chunk.toString("utf8")}`.slice(-4000);
    };
    proc.stderr?.on("data", remember);
    proc.stdout?.on("data", remember);

    const exited = new Promise<never>((_resolve, reject) => {
      proc.once("error", (error) => reject(error));
      proc.once("exit", (code, signal) => {
        reject(new Error(`ttyd 退出（code=${code ?? "null"}, signal=${signal ?? "null"}）`));
      });
    });

    try {
      await Promise.race([waitForPort(port, this.options.timeoutMs ?? 8000), exited]);
    } catch (error) {
      proc.kill();
      const detail = session.stderr.trim();
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}${detail === "" ? "" : `：${detail}`}`,
      );
    }

    this.sessions.set(taskId, session);
    proc.once("exit", () => {
      if (this.sessions.get(taskId) === session) this.sessions.delete(taskId);
    });
    return { url: session.url };
  }

  close(taskId: string): boolean {
    const session = this.sessions.get(taskId);
    if (session === undefined) return false;
    this.sessions.delete(taskId);
    session.proc.kill();
    return true;
  }

  closeAll(): void {
    for (const taskId of [...this.sessions.keys()]) this.close(taskId);
  }
}
