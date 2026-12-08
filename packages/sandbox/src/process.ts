import { randomBytes } from "node:crypto";
import { AttackgraphError } from "@attackgraph/shared";
import type { DockerPort, SandboxExec, SandboxExecStream } from "./docker.js";
import { describeDockerFailure } from "./manager.js";

/**
 * SBX-6: persistent PTY sessions for interactive command execution. A session
 * keeps a bounded output ring and accepts stdin until stopped or the process
 * exits. All sessions are scoped to a container and closed with the task.
 */

export const DEFAULT_SESSION_BUFFER_BYTES = 8 * 1024 * 1024;
export const DEFAULT_SESSION_TIMEOUT_MS = 30_000;

export interface StartProcessRequest {
  containerId: string;
  command: string;
  workingDir?: string;
  env?: Record<string, string>;
  maxBufferBytes?: number;
  /** Wait for the process to exit before returning (default false). */
  wait?: boolean;
  /** Wait timeout; only used when `wait` is true (default 30s). */
  timeoutMs?: number;
}

export interface ProcessSession {
  sessionId: string;
  command: string;
  running: boolean;
  startedAt: string;
}

export interface ProcessExecResult extends ProcessSession {
  output: string;
  truncated: boolean;
  exitCode?: number;
}

export interface ProcessReadResult {
  sessionId: string;
  running: boolean;
  output: string;
  truncated: boolean;
  exitCode?: number;
}

export interface ProcessWriteResult {
  sessionId: string;
  written: number;
  running: boolean;
}

export interface ProcessStopResult {
  sessionId: string;
  stopped: boolean;
  exitCode?: number;
}

interface InternalSession {
  id: string;
  command: string;
  containerId: string;
  exec: SandboxExec;
  stream: SandboxExecStream;
  chunks: Buffer[];
  bytes: number;
  droppedBytes: number;
  readOffset: number;
  running: boolean;
  exitCode?: number;
  startedAt: string;
  waiters: Array<() => void>;
  maxBufferBytes: number;
}

function validateCommand(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "命令不能为空");
  }
  if (trimmed.length > 65_536) {
    throw new AttackgraphError("VALIDATION_ERROR", "命令过长", { length: trimmed.length });
  }
  return command;
}

function validateWorkingDir(value: string | undefined): void {
  if (value !== undefined && (!value.startsWith("/") || value.includes("\0"))) {
    throw new AttackgraphError("VALIDATION_ERROR", "工作目录必须是以 / 开头的绝对路径", {
      workingDir: value,
    });
  }
}

function validateBufferSize(value: number | undefined): number {
  const size = value ?? DEFAULT_SESSION_BUFFER_BYTES;
  if (!Number.isInteger(size) || size <= 0 || size > 64 * 1024 * 1024) {
    throw new AttackgraphError("VALIDATION_ERROR", "maxBufferBytes 必须为合理的正整数", {
      maxBufferBytes: value,
    });
  }
  return size;
}

function sessionError(sessionId: string): AttackgraphError {
  return new AttackgraphError("NOT_FOUND", `进程会话不存在: ${sessionId}`, { sessionId });
}

export class ShellProcessManager {
  private readonly sessions = new Map<string, InternalSession>();

  constructor(private readonly docker: DockerPort) {}

  async start(request: StartProcessRequest): Promise<ProcessExecResult> {
    if (request.containerId.trim().length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "containerId 不能为空");
    }
    const command = validateCommand(request.command);
    validateWorkingDir(request.workingDir);
    const maxBufferBytes = validateBufferSize(request.maxBufferBytes);
    const env = Object.entries(request.env ?? {}).map(([key, value]) => `${key}=${value}`);

    let exec: SandboxExec;
    let stream: SandboxExecStream;
    try {
      const container = this.docker.getContainer(request.containerId);
      exec = await container.exec({
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
        Cmd: ["/bin/sh", "-lc", command],
        ...(env.length === 0 ? {} : { Env: env }),
        ...(request.workingDir === undefined ? {} : { WorkingDir: request.workingDir }),
      });
      stream = await exec.start({ hijack: true, stdin: true });
    } catch (error) {
      throw describeDockerFailure("启动进程", error);
    }

    const session: InternalSession = {
      id: randomBytes(6).toString("hex"),
      command,
      containerId: request.containerId,
      exec,
      stream,
      chunks: [],
      bytes: 0,
      droppedBytes: 0,
      readOffset: 0,
      running: true,
      startedAt: new Date().toISOString(),
      waiters: [],
      maxBufferBytes,
    };
    this.sessions.set(session.id, session);
    this.attach(session);

    if (request.wait !== true) {
      return this.result(session);
    }
    await this.waitForExit(session, request.timeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS);
    return this.result(session);
  }

  write(sessionId: string, chars: string): ProcessWriteResult {
    if (chars.length === 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "stdin 内容不能为空");
    }
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw sessionError(sessionId);
    if (!session.running) {
      throw new AttackgraphError("INVALID_STATE", "进程已退出，无法写入 stdin", { sessionId });
    }
    if (session.stream.write === undefined) {
      throw new AttackgraphError("SANDBOX_ERROR", "当前进程不支持 stdin", { sessionId });
    }
    session.stream.write(chars);
    return { sessionId, written: chars.length, running: session.running };
  }

  read(sessionId: string, maxBytes = DEFAULT_SESSION_BUFFER_BYTES): ProcessReadResult {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw sessionError(sessionId);
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new AttackgraphError("VALIDATION_ERROR", "maxBytes 必须为正整数");
    }

    const combined = Buffer.concat(session.chunks);
    const start = Math.max(0, session.readOffset - session.droppedBytes);
    const available = Math.max(0, combined.length - start);
    const length = Math.min(available, maxBytes);
    const output = combined.subarray(start, start + length).toString("utf8");
    session.readOffset = session.droppedBytes + start + length;
    return {
      sessionId,
      running: session.running,
      output,
      truncated: available > length || session.droppedBytes > 0,
      ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
    };
  }

  async stop(sessionId: string): Promise<ProcessStopResult> {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw sessionError(sessionId);
    if (!session.running) {
      return {
        sessionId,
        stopped: false,
        ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
      };
    }

    try {
      session.stream.write?.("\u0003");
    } catch {
      // The stream may already be gone; destroy below still cleans up.
    }
    try {
      session.stream.end?.();
      session.stream.destroy?.();
    } catch {
      // Best effort; the session is marked stopped regardless.
    }
    this.markExited(session);
    return {
      sessionId,
      stopped: true,
      ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
    };
  }

  list(): ProcessSession[] {
    return [...this.sessions.values()].map((session) => ({
      sessionId: session.id,
      command: session.command,
      running: session.running,
      startedAt: session.startedAt,
    }));
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      [...this.sessions.keys()].map(async (sessionId) => {
        await this.stop(sessionId).catch(() => undefined);
      }),
    );
    this.sessions.clear();
  }

  private attach(session: InternalSession): void {
    const append = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      session.chunks.push(buffer);
      session.bytes += buffer.length;
      this.trim(session);
    };

    session.stream.on("data", append);
    session.stream.on("end", () => this.markExited(session));
    session.stream.on("close", () => this.markExited(session));
    session.stream.on("error", (error: Error) => {
      append(`\n[stream error] ${error.message}\n`);
      this.markExited(session);
    });
  }

  private trim(session: InternalSession): void {
    if (session.bytes <= session.maxBufferBytes) return;
    const combined = Buffer.concat(session.chunks);
    const drop = session.bytes - session.maxBufferBytes;
    session.chunks = [combined.subarray(drop)];
    session.bytes = combined.length - drop;
    session.droppedBytes += drop;
  }

  private markExited(session: InternalSession): void {
    if (!session.running) return;
    session.running = false;
    void session.exec
      .inspect()
      .then((info) => {
        if (info.ExitCode !== null) session.exitCode = info.ExitCode;
      })
      .catch(() => undefined)
      .finally(() => {
        const waiters = session.waiters.splice(0);
        for (const resolve of waiters) resolve();
      });
  }

  private waitForExit(session: InternalSession, timeoutMs: number): Promise<void> {
    if (!session.running) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const index = session.waiters.indexOf(done);
        if (index >= 0) session.waiters.splice(index, 1);
        resolve();
      }, timeoutMs);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      session.waiters.push(done);
    });
  }

  private result(session: InternalSession): ProcessExecResult {
    const read = this.read(session.id);
    return {
      sessionId: session.id,
      command: session.command,
      running: session.running,
      startedAt: session.startedAt,
      output: read.output,
      truncated: read.truncated,
      ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
    };
  }
}
