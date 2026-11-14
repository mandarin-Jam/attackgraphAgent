import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";

/**
 * AGT-8: structured HTTP client for web assessments. Scope checks, cookie
 * handling, redirect validation, and auditing stay behind the port so this
 * package remains independent of the server and Docker.
 */

export const HTTP_TOOL = "http_request";

export interface HttpToolRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  followRedirects?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface HttpToolResponse {
  status: number;
  statusText: string;
  finalUrl: string;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  durationMs: number;
}

export interface HttpToolPort {
  request(input: HttpToolRequest): Promise<HttpToolResponse>;
}

const MethodSchema = z
  .string()
  .min(1)
  .max(16)
  .regex(/^[A-Za-z]+$/, "method 只能包含字母")
  .describe("HTTP 方法，例如 GET / POST / PUT / PATCH / DELETE");

const HeadersSchema = z
  .record(z.string().min(1).max(256), z.string().max(8192))
  .describe("请求头键值对；Cookie 由任务会话自动维护");

const HttpInputSchema = z.strictObject({
  method: MethodSchema,
  url: z.string().min(1).max(2048).describe("完整 URL，必须位于任务授权范围内"),
  headers: HeadersSchema.optional(),
  body: z.string().max(1_048_576).optional().describe("请求体原文"),
  followRedirects: z.boolean().optional().describe("是否跟随 3xx 重定向，默认 true"),
  timeoutMs: z.number().int().min(1).max(120_000).optional().describe("超时毫秒数，默认 30000"),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(8 * 1024 * 1024)
    .optional()
    .describe("响应体上限"),
});

export type HttpTool = FunctionTool<unknown, ToolInputParameters, unknown>;

export function createHttpTools(port: HttpToolPort): HttpTool[] {
  return [
    tool({
      name: HTTP_TOOL,
      description:
        "发起一次 HTTP 请求并返回状态码、响应头、响应体与最终 URL。自动维护任务级 Cookie；每次跳转都会重新校验任务范围。用于登录、枚举端点、提交 payload 与读取证据。",
      parameters: HttpInputSchema,
      execute: async (input) => JSON.stringify(await port.request(input)),
    }),
  ];
}
