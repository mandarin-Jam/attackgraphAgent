import { AttackgraphError } from "@attackgraph/shared";
import type { DockerPort } from "./docker.js";
import { describeDockerFailure } from "./manager.js";
import { collectStream, demuxDockerOutput } from "./stream.js";

export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_COMMAND_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MAX_COMMAND_CHARS = 65_536;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface ShellRequest {
  containerId: string;
  command: string;
  workingDir?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  user?: string;
}

export interface ShellResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

export interface ShellRunnerOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
}

function validateRequest(request: ShellRequest, timeoutMs: number, maxOutputBytes: number): void {
  if (request.containerId.trim().length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "containerId 不能为空");
  }
  if (request.command.trim().length === 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "命令不能为空");
  }
  if (request.command.length > MAX_COMMAND_CHARS) {
    throw new AttackgraphError("VALIDATION_ERROR", `命令长度不得超过 ${MAX_COMMAND_CHARS} 字符`);
  }
  if (request.command.includes("\0")) {
    throw new AttackgraphError("VALIDATION_ERROR", "命令不得包含 NUL 字符");
  }
  if (request.workingDir !== undefined && !request.workingDir.startsWith("/")) {
    throw new AttackgraphError("VALIDATION_ERROR", "工作目录必须是绝对路径", {
      workingDir: request.workingDir,
    });
  }
  for (const key of Object.keys(request.env ?? {})) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new AttackgraphError("VALIDATION_ERROR", `非法环境变量名: ${key}`);
    }
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_COMMAND_TIMEOUT_MS) {
    throw new AttackgraphError(
      "VALIDATION_ERROR",
      `timeoutMs 必须在 1..${MAX_COMMAND_TIMEOUT_MS} 之间`,
    );
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new AttackgraphError("VALIDATION_ERROR", "maxOutputBytes 必须为正整数");
  }
}

/**
 * SBX-2: run a shell command inside one sandbox container. Commands execute
 * through `/bin/sh -lc`, with bounded output and a hard timeout.
 */
export class ShellRunner {
  constructor(
    private readonly docker: DockerPort,
    private readonly defaults: ShellRunnerOptions = {},
  ) {}

  async run(request: ShellRequest): Promise<ShellResult> {
    const timeoutMs = request.timeoutMs ?? this.defaults.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const maxOutputBytes =
      request.maxOutputBytes ?? this.defaults.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    validateRequest(request, timeoutMs, maxOutputBytes);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    const env = Object.entries(request.env ?? {}).map(([key, value]) => `${key}=${value}`);

    try {
      const container = this.docker.getContainer(request.containerId);
      const exec = await container.exec({
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: ["/bin/sh", "-lc", request.command],
        ...(env.length === 0 ? {} : { Env: env }),
        ...(request.workingDir === undefined ? {} : { WorkingDir: request.workingDir }),
        ...(request.user === undefined ? {} : { User: request.user }),
        abortSignal: controller.signal,
      });
      const stream = await exec.start({
        hijack: true,
        stdin: false,
        abortSignal: controller.signal,
      });
      const collected = await collectStream(stream, maxOutputBytes);
      const output = demuxDockerOutput(collected.buffer);
      const info = await exec.inspect();
      return {
        exitCode: info.ExitCode ?? -1,
        stdout: output.stdout,
        stderr: output.stderr,
        truncated: collected.truncated,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      if (controller.signal.aborted) {
        throw new AttackgraphError("SANDBOX_ERROR", `命令执行超时（${timeoutMs}ms）`, {
          containerId: request.containerId,
          timeoutMs,
        });
      }
      throw describeDockerFailure("执行命令", error);
    } finally {
      clearTimeout(timer);
    }
  }
}
