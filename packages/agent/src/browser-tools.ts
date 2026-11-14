import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";

/**
 * AGT-10: browser tools for client-side Web targets. Scope checks, redirect
 * re-validation, auditing, and artifact storage stay behind the port.
 */

export const BROWSER_NAVIGATE_TOOL = "browser_navigate";
export const BROWSER_CLICK_TOOL = "browser_click";
export const BROWSER_TYPE_TOOL = "browser_type";
export const BROWSER_CONTENT_TOOL = "browser_content";
export const BROWSER_SCREENSHOT_TOOL = "browser_screenshot";

export interface BrowserToolSnapshot {
  url: string;
  title: string;
  content: string;
  truncated: boolean;
  durationMs: number;
}

export interface BrowserNavigateInput {
  url: string;
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  timeoutMs?: number;
  maxContentBytes?: number;
}

export interface BrowserClickInput {
  selector: string;
  timeoutMs?: number;
  waitAfterMs?: number;
}

export interface BrowserTypeInput {
  selector: string;
  text: string;
  submit?: boolean;
  timeoutMs?: number;
  waitAfterMs?: number;
}

export interface BrowserContentInput {
  maxContentBytes?: number;
}

export interface BrowserScreenshotInput {
  fullPage?: boolean;
}

export interface BrowserScreenshotResult {
  /** Path relative to the task run directory. */
  path: string;
  size: number;
  fullPage: boolean;
}

export interface BrowserToolPort {
  navigate(input: BrowserNavigateInput): Promise<BrowserToolSnapshot>;
  click(input: BrowserClickInput): Promise<BrowserToolSnapshot>;
  type(input: BrowserTypeInput): Promise<BrowserToolSnapshot>;
  content(input?: BrowserContentInput): Promise<BrowserToolSnapshot>;
  screenshot(input?: BrowserScreenshotInput): Promise<BrowserScreenshotResult>;
}

const WaitUntilSchema = z
  .enum(["load", "domcontentloaded", "networkidle"])
  .describe("页面加载完成的判定条件，默认 load");

const NavigateInputSchema = z.strictObject({
  url: z.string().min(1).max(2048).describe("完整 http/https URL，必须位于任务授权范围内"),
  waitUntil: WaitUntilSchema.optional(),
  timeoutMs: z.number().int().min(1).max(120_000).optional().describe("导航超时毫秒数"),
  maxContentBytes: z
    .number()
    .int()
    .min(1)
    .max(8 * 1024 * 1024)
    .optional()
    .describe("返回 HTML 的最大字节数"),
});

const ClickInputSchema = z.strictObject({
  selector: z.string().min(1).max(2048).describe("CSS 选择器，例如 #login 或 button[type=submit]"),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
  waitAfterMs: z
    .number()
    .int()
    .min(0)
    .max(30_000)
    .optional()
    .describe("点击后等待客户端跳转/请求的毫秒数，默认 250"),
});

const TypeInputSchema = z.strictObject({
  selector: z.string().min(1).max(2048).describe("输入框的 CSS 选择器；会先聚焦再输入"),
  text: z.string().max(65_536).describe("要输入的文本"),
  submit: z.boolean().optional().describe("输入后按 Enter 提交表单，默认 false"),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
  waitAfterMs: z.number().int().min(0).max(30_000).optional(),
});

const ContentInputSchema = z.strictObject({
  maxContentBytes: z
    .number()
    .int()
    .min(1)
    .max(8 * 1024 * 1024)
    .optional(),
});

const ScreenshotInputSchema = z.strictObject({
  fullPage: z.boolean().optional().describe("是否截取整页，默认 false（仅视口）"),
});

export type BrowserTool = FunctionTool<unknown, ToolInputParameters, unknown>;

export function createBrowserTools(port: BrowserToolPort): BrowserTool[] {
  return [
    tool({
      name: BROWSER_NAVIGATE_TOOL,
      description:
        "在沙箱浏览器中打开一个 http/https 页面，返回最终 URL、标题与 HTML。每次导航（含重定向）都会重新校验任务范围。需要执行 JavaScript 或提交表单时优先使用浏览器而不是 http_request。",
      parameters: NavigateInputSchema,
      execute: async (input) => JSON.stringify(await port.navigate(input)),
    }),
    tool({
      name: BROWSER_CLICK_TOOL,
      description:
        "点击当前页面中匹配 CSS 选择器的元素，等待客户端跳转后返回新的 URL、标题与 HTML。点击导致的越界跳转会被拒绝并记录审计。",
      parameters: ClickInputSchema,
      execute: async (input) => JSON.stringify(await port.click(input)),
    }),
    tool({
      name: BROWSER_TYPE_TOOL,
      description:
        "聚焦匹配 CSS 选择器的输入框并输入文本；submit=true 时按 Enter。用于登录、搜索与提交 payload。",
      parameters: TypeInputSchema,
      execute: async (input) => JSON.stringify(await port.type(input)),
    }),
    tool({
      name: BROWSER_CONTENT_TOOL,
      description: "读取当前页面的 URL、标题与 HTML，不触发导航。",
      parameters: ContentInputSchema,
      execute: async (input) => JSON.stringify(await port.content(input)),
    }),
    tool({
      name: BROWSER_SCREENSHOT_TOOL,
      description:
        "截取当前页面并保存为任务运行目录中的 PNG 证据，返回相对路径与字节数。用于可视化验证或记录关键页面。",
      parameters: ScreenshotInputSchema,
      execute: async (input) => JSON.stringify(await port.screenshot(input)),
    }),
  ];
}
