import { type FunctionTool, type ToolInputParameters, tool } from "@openai/agents";
import { z } from "zod";

/**
 * AGT-10: TCP network tools. Both run inside the sandbox and reach targets
 * only through the task SOCKS5 egress proxy, so port scans and non-HTTP
 * protocols stay on the audited, allowlisted path.
 */

export const PORT_SCAN_TOOL = "port_scan";
export const TCP_REQUEST_TOOL = "tcp_request";
export const MAX_SCAN_PORTS = 2048;

export type PortState = "open" | "closed" | "filtered";

export interface PortScanResult {
  host: string;
  results: Array<{ port: number; status: PortState; durationMs?: number }>;
  durationMs: number;
}

export interface TcpRequestResult {
  connected: boolean;
  status?: PortState;
  responseBase64?: string;
  truncated?: boolean;
  error?: string;
  durationMs: number;
}

export interface NetworkToolPort {
  scan(request: {
    host: string;
    ports: number[];
    timeoutMs?: number;
    concurrency?: number;
  }): Promise<PortScanResult>;
  exchange(request: {
    host: string;
    port: number;
    payloadBase64?: string;
    idleTimeoutMs?: number;
    timeoutMs?: number;
    maxBytes?: number;
  }): Promise<TcpRequestResult>;
}

/** Expand `22,80,8000-8100` into a deduplicated ascending port list. */
export function parsePortSpec(spec: string): number[] {
  const ports = new Set<number>();
  for (const rawEntry of spec.split(",")) {
    const entry = rawEntry.trim();
    if (entry.length === 0) throw new Error("端口列表不能包含空项");
    const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(entry);
    if (match === null) throw new Error(`无效端口项：${entry}`);
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (start < 1 || start > 65_535 || end < 1 || end > 65_535) {
      throw new Error(`端口超出范围：${entry}`);
    }
    if (end < start) throw new Error(`端口范围倒置：${entry}`);
    for (let port = start; port <= end; port += 1) {
      ports.add(port);
      if (ports.size > MAX_SCAN_PORTS) {
        throw new Error(`一次最多扫描 ${MAX_SCAN_PORTS} 个端口`);
      }
    }
  }
  if (ports.size === 0) throw new Error("端口列表不能为空");
  return [...ports].sort((left, right) => left - right);
}

const HostSchema = z.string().min(1).max(253).describe("目标主机名或 IP，必须位于任务授权范围内");

const PortScanInputSchema = z.strictObject({
  host: HostSchema,
  ports: z
    .string()
    .min(1)
    .max(4096)
    .describe("端口列表，支持逗号与范围，例如 22,80,443,8000-8100；单次最多 2048 个"),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .optional()
    .describe("单个端口的连接超时毫秒数，默认 3000"),
  concurrency: z.number().int().min(1).max(128).optional().describe("并发连接数，默认 32"),
});

const TcpRequestInputSchema = z.strictObject({
  host: HostSchema,
  port: z.number().int().min(1).max(65_535),
  payloadBase64: z
    .string()
    .max(2 * 1024 * 1024)
    .optional()
    .describe("可选：发送给目标的原始字节（base64），例如协议探测报文"),
  idleTimeoutMs: z
    .number()
    .int()
    .min(50)
    .max(60_000)
    .optional()
    .describe("无新数据后等待多久结束读取，默认 3000"),
  timeoutMs: z.number().int().min(1).max(60_000).optional().describe("连接超时，默认 5000"),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024)
    .optional()
    .describe("最多读取的响应字节数，默认 65536"),
});

export type NetworkTool = FunctionTool<unknown, ToolInputParameters, unknown>;

export function createNetworkTools(port: NetworkToolPort): NetworkTool[] {
  return [
    tool({
      name: PORT_SCAN_TOOL,
      description:
        "通过任务 SOCKS5 出口代理对授权目标执行 TCP 连接端口扫描，返回每个端口 open/closed/filtered。仅做 connect 扫描，不支持 SYN/UDP；结果会受目标授权范围限制。",
      parameters: PortScanInputSchema,
      execute: async (input) =>
        JSON.stringify(
          await port.scan({
            host: input.host,
            ports: parsePortSpec(input.ports),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            ...(input.concurrency === undefined ? {} : { concurrency: input.concurrency }),
          }),
        ),
    }),
    tool({
      name: TCP_REQUEST_TOOL,
      description:
        "通过任务 SOCKS5 出口代理建立一条原始 TCP 连接，可发送任意协议载荷并读取响应（base64）。用于 banner 抓取、SMTP/FTP/Redis 等非 HTTP 协议探测。",
      parameters: TcpRequestInputSchema,
      execute: async (input) =>
        JSON.stringify(
          await port.exchange({
            host: input.host,
            port: input.port,
            ...(input.payloadBase64 === undefined ? {} : { payloadBase64: input.payloadBase64 }),
            ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
          }),
        ),
    }),
  ];
}
