import type { FlagRecord } from "@attackgraph/reports";
import { FlagCaptureSchema } from "@attackgraph/reports";
import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";

/**
 * AGT-11: explicit flag capture. The runtime persists the flag, records a
 * graph milestone, and includes it in the task summary. Flags are
 * deliverables, so they are stored verbatim rather than redacted.
 */

export const CAPTURE_FLAG_TOOL = "capture_flag";

export interface FlagToolResult {
  captured: boolean;
  duplicate: boolean;
  flag: FlagRecord;
  node_id?: string;
}

export interface FlagToolPort {
  capture(input: z.input<typeof FlagCaptureSchema>): Promise<FlagToolResult>;
}

const CaptureInputSchema = z.strictObject({
  flag: FlagCaptureSchema.shape.flag,
  source: FlagCaptureSchema.shape.source,
  evidence: FlagCaptureSchema.shape.evidence,
  node_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("可选：将 flag 里程碑连接到已有攻击图节点的 id"),
});

export type FlagTool = FunctionTool<unknown, ToolInputParameters, unknown>;

export function createFlagTools(port: FlagToolPort): FlagTool[] {
  return [
    tool({
      name: CAPTURE_FLAG_TOOL,
      description:
        "记录一个已实际获取的 flag。调用后服务端会写入 flags.json、创建 flag 里程碑并纳入任务总结。只在真正拿到 flag 后调用；source 写明来源 URL/接口/文件，evidence 提供可核对的最小片段。",
      parameters: CaptureInputSchema,
      execute: async (input) => JSON.stringify(await port.capture(input)),
    }),
  ];
}
