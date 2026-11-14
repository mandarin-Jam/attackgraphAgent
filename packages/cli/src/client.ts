import type { TaskConfigFile, TaskRecord } from "@attackgraph/shared";

export const DEFAULT_SERVER_URL = "http://127.0.0.1:8787";
const REQUEST_TIMEOUT_MS = 5000;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function parseError(response: Response): Promise<ApiError> {
  let code = "HTTP_ERROR";
  let message = `服务返回 HTTP ${response.status}`;
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const error = (body as { error?: unknown }).error;
      if (typeof error === "object" && error !== null) {
        const shape = error as { code?: unknown; message?: unknown };
        if (typeof shape.code === "string") code = shape.code;
        if (typeof shape.message === "string") message = shape.message;
      }
    }
  } catch {
    // Keep the generic HTTP message when the body is not JSON.
  }
  return new ApiError(response.status, code, message);
}

/** Minimal control-plane client used by the CLI. */
export class ApiClient {
  readonly baseUrl: string;

  constructor(baseUrl: string = DEFAULT_SERVER_URL) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async health(): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/health`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw await parseError(response);
  }

  async createTask(config: TaskConfigFile): Promise<TaskRecord> {
    const response = await fetch(`${this.baseUrl}/api/tasks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(config),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw await parseError(response);
    return (await response.json()) as TaskRecord;
  }
}

export function connectionHint(baseUrl: string): string {
  return `无法连接到 AttackGraph 服务（${baseUrl}）。请先运行 \`attackgraph serve\`，或通过 ATTACKGRAPH_SERVER_URL 指定服务地址。`;
}

/** Turn transport failures into a message a CLI user can act on. */
export function describeTransportError(error: unknown, baseUrl: string): string {
  const cause = (error as { cause?: { code?: string } }).cause;
  const code = cause?.code;
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EHOSTUNREACH") {
    return connectionHint(baseUrl);
  }
  if (code === "ETIMEDOUT" || (error instanceof Error && error.name === "TimeoutError")) {
    return `请求 AttackGraph 服务超时（${baseUrl}）。`;
  }
  return error instanceof Error ? error.message : String(error);
}
