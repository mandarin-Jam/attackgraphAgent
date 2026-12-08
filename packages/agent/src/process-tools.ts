import type {
  ProcessExecResult,
  ProcessReadResult,
  ProcessStopResult,
  ProcessWriteResult,
  StartProcessRequest,
} from "@attackgraph/sandbox";
import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";

/**
 * AGT-9: interactive process tools. They expose the sandbox PTY session
 * manager without leaking Docker details into the agent runtime.
 */

export const EXEC_TOOL = "exec_command";
export const WRITE_STDIN_TOOL = "write_stdin";
export const READ_OUTPUT_TOOL = "read_output";
export const STOP_PROCESS_TOOL = "stop_process";

export type ProcessStartInput = Omit<StartProcessRequest, "containerId">;

export interface ProcessToolPort {
  start(input: ProcessStartInput): Promise<ProcessExecResult>;
  write(sessionId: string, chars: string): Promise<ProcessWriteResult>;
  read(sessionId: string, maxBytes?: number): Promise<ProcessReadResult>;
  stop(sessionId: string): Promise<ProcessStopResult>;
}

const ExecInputSchema = z.strictObject({
  command: z.string().min(1).max(65_536).describe("在沙箱内执行的 shell 命令"),
  workingDir: z.string().min(1).max(1024).optional().describe("绝对工作目录；默认 /workspace"),
  env: z.record(z.string().min(1).max(256), z.string().max(8192)).optional(),
  background: z
    .boolean()
    .optional()
    .describe("为 true 时立即返回 session_id，适合监听器与长任务；默认 false 等待退出"),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(600_000)
    .optional()
    .describe("等待退出的超时毫秒数，默认 30000；超时后进程继续运行"),
  maxBufferBytes: z
    .number()
    .int()
    .min(1)
    .max(64 * 1024 * 1024)
    .optional(),
});

const WriteInputSchema = z.strictObject({
  sessionId: z.string().min(1).max(64),
  chars: z.string().min(1).max(65_536).describe("写入进程 stdin 的内容，可包含换行"),
});

const ReadInputSchema = z.strictObject({
  sessionId: z.string().min(1).max(64),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(32 * 1024 * 1024)
    .optional(),
});

const StopInputSchema = z.strictObject({
  sessionId: z.string().min(1).max(64),
});

export type ProcessTool = FunctionTool<unknown, ToolInputParameters, unknown>;

export function createProcessTools(port: ProcessToolPort): ProcessTool[] {
  return [
    tool({
      name: EXEC_TOOL,
      description:
        "启动一个持久 PTY 进程。background=true 时立即返回 session_id，适合启动监听器、HTTP 服务或交互式 shell；默认等待进程退出并返回输出。超时不会杀死进程。",
      parameters: ExecInputSchema,
      execute: async (input) =>
        JSON.stringify(
          await port.start({
            command: input.command,
            ...(input.workingDir === undefined ? {} : { workingDir: input.workingDir }),
            ...(input.env === undefined ? {} : { env: input.env }),
            wait: input.background !== true,
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            ...(input.maxBufferBytes === undefined ? {} : { maxBufferBytes: input.maxBufferBytes }),
          }),
        ),
    }),
    tool({
      name: WRITE_STDIN_TOOL,
      description: "向未退出的会话写入 stdin，例如回答 REPL 提示或发送 Ctrl-C（\\u0003）。",
      parameters: WriteInputSchema,
      execute: async (input) => JSON.stringify(await port.write(input.sessionId, input.chars)),
    }),
    tool({
      name: READ_OUTPUT_TOOL,
      description: "读取会话自上次读取以来的新输出；running=false 表示进程已退出。输出按字节截断。",
      parameters: ReadInputSchema,
      execute: async (input) => JSON.stringify(await port.read(input.sessionId, input.maxBytes)),
    }),
    tool({
      name: STOP_PROCESS_TOOL,
      description: "停止会话：发送 Ctrl-C 并关闭流，返回最终状态。",
      parameters: StopInputSchema,
      execute: async (input) => JSON.stringify(await port.stop(input.sessionId)),
    }),
  ];
}
