import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";

/**
 * AGT-3: command execution tool. The runtime stays decoupled from Docker: the
 * server injects a port that resolves scope, audit, and the sandbox container.
 */

export interface ShellToolResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

export interface ShellToolPort {
  run(input: {
    command: string;
    workingDir?: string;
    timeoutMs?: number;
  }): Promise<ShellToolResult>;
}

export interface FileReadToolPort {
  readFile(input: {
    path: string;
    maxBytes?: number;
  }): Promise<{ path: string; size: number; truncated: boolean; text: string }>;
}

export interface SandboxToolPort extends ShellToolPort {
  readFile?: FileReadToolPort["readFile"];
}

export const SHELL_TOOL = "run_command";
export const FILE_READ_TOOL = "read_file";

const ShellInputSchema = z.strictObject({
  command: z.string().min(1).max(65_536).describe("要在沙箱内执行的 shell 命令（/bin/sh -lc）"),
  workingDir: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("可选：命令的工作目录，必须是绝对路径"),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(600_000)
    .optional()
    .describe("可选：超时时间（毫秒），默认 120000"),
});

const FileReadInputSchema = z.strictObject({
  path: z.string().min(1).max(1024).describe("沙箱内的绝对文件路径"),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(8 * 1024 * 1024)
    .optional()
    .describe("可选：最多读取的字节数"),
});

export type ShellTool = FunctionTool<unknown, ToolInputParameters, unknown>;

export function createShellTools(port: SandboxToolPort): ShellTool[] {
  const tools: ShellTool[] = [
    tool({
      name: SHELL_TOOL,
      description:
        "在任务隔离沙箱内执行一条 shell 命令，返回退出码、stdout、stderr 与耗时。命令只能作用于任务授权范围；长输出会被截断，敏感凭据不要写入图节点。",
      parameters: ShellInputSchema,
      execute: async (input) => JSON.stringify(await port.run(input)),
    }),
  ];

  if (port.readFile !== undefined) {
    tools.push(
      tool({
        name: FILE_READ_TOOL,
        description:
          "从任务隔离沙箱读取一个文件的文本内容，返回大小、是否截断与文本。用于回传命令输出文件或证据；不要读取凭据文件。",
        parameters: FileReadInputSchema,
        execute: async (input) => JSON.stringify(await port.readFile?.(input)),
      }),
    );
  }
  return tools;
}
