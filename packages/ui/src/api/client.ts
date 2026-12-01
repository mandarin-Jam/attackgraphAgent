import type { ChainSummary } from "@attackgraph/core";
import type { LayoutResult } from "@attackgraph/layout";
import type { Vulnerability } from "@attackgraph/reports";
import type {
  GlobalConfigUpdate,
  GlobalConfigView,
  GraphNode,
  GraphProjection,
  ModelCatalog,
  TaskConfigFile,
  TaskRecord,
} from "@attackgraph/shared";

/** UI-1: typed HTTP client for the local task service. */

export interface ApiErrorPayload {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiErrorBody {
  error: ApiErrorPayload;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, payload: ApiErrorPayload) {
    super(payload.message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = payload.code;
    this.details = payload.details;
  }
}

export interface ArtifactEntry {
  kind: string;
  name: string;
  bytes: number;
  modifiedAt: string;
}

export interface TaskReports {
  summary: string | null;
  vulnerabilities: Vulnerability[];
}

export interface IndexedVulnerability {
  uid: string;
  taskId: string;
  taskName: string;
  targets: string[];
  runsRoot: string;
  runDir: string;
  vulnerability: Vulnerability;
  indexedAt: string;
}

export interface VulnListResult {
  total: number;
  items: IndexedVulnerability[];
}

export interface IndexedTaskSummary {
  taskId: string;
  taskName: string;
  targets: string[];
  runsRoot: string;
  runDir: string;
  vulnerabilityCount: number;
}

export interface VulnStats {
  total: number;
  bySeverity: Record<string, number>;
  tasks: IndexedTaskSummary[];
}

export interface VulnQuery {
  q?: string;
  severity?: string;
  taskId?: string;
  runDir?: string;
  /** `current` limits results to tasks in the backend's working directory. */
  scope?: "current" | "all";
  limit?: number;
  offset?: number;
}

export interface UserNodeResult {
  chain: string;
  revision: number;
  node: GraphNode;
}

export interface UserNodePositionResult {
  chain: string;
  node: string;
  position: { x: number; y: number };
}

export interface ApiClientOptions {
  /** Base URL of the service; empty means same origin. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

const JSON_HEADERS = { "content-type": "application/json" };

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

async function parseError(response: Response): Promise<ApiClientError> {
  try {
    const body = (await response.json()) as Partial<ApiErrorBody>;
    const payload = body.error;
    if (payload !== undefined && typeof payload.message === "string") {
      return new ApiClientError(response.status, {
        code: typeof payload.code === "string" ? payload.code : "HTTP_ERROR",
        message: payload.message,
        ...(payload.details === undefined ? {} : { details: payload.details }),
      });
    }
  } catch {
    // Fall through to the status-based message.
  }
  return new ApiClientError(response.status, {
    code: "HTTP_ERROR",
    message: `请求失败（HTTP ${response.status}）`,
  });
}

export class AttackgraphApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = trimBase(options.baseUrl ?? "");
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  health(): Promise<{ status: string }> {
    return this.request("/api/health");
  }

  listModels(): Promise<ModelCatalog> {
    return this.request("/api/models");
  }

  /** 读取配置（密钥已脱敏，只有 has_api_key）。 */
  getConfig(): Promise<GlobalConfigView> {
    return this.request("/api/config");
  }

  /** 写入配置；`api_key` 留空表示保留原值。 */
  updateConfig(patch: GlobalConfigUpdate): Promise<GlobalConfigView> {
    return this.request("/api/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    });
  }

  listTasks(): Promise<TaskRecord[]> {
    return this.request<{ tasks: TaskRecord[] }>("/api/tasks").then((body) => body.tasks);
  }

  getTask(taskId: string): Promise<TaskRecord> {
    return this.request(`/api/tasks/${encodeURIComponent(taskId)}`);
  }

  createTask(config: TaskConfigFile): Promise<TaskRecord> {
    return this.request("/api/tasks", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(config),
    });
  }

  deleteTask(taskId: string): Promise<void> {
    return this.request<void>(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: "DELETE",
    });
  }

  listVulnerabilities(query: VulnQuery = {}): Promise<VulnListResult> {
    const params = new URLSearchParams();
    if (query.q !== undefined && query.q !== "") params.set("q", query.q);
    if (query.severity !== undefined) params.set("severity", query.severity);
    if (query.taskId !== undefined) params.set("taskId", query.taskId);
    if (query.runDir !== undefined) params.set("runDir", query.runDir);
    if (query.scope !== undefined) params.set("scope", query.scope);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    const suffix = params.size === 0 ? "" : `?${params.toString()}`;
    return this.request<VulnListResult>(`/api/vulnerabilities${suffix}`);
  }

  vulnerabilityStats(scope: "current" | "all" = "all"): Promise<VulnStats> {
    return this.request<VulnStats>(`/api/vulnerabilities/stats?scope=${scope}`);
  }

  pauseTask(taskId: string): Promise<TaskRecord> {
    return this.taskAction(taskId, "pause");
  }

  resumeTask(taskId: string): Promise<TaskRecord> {
    return this.taskAction(taskId, "resume");
  }

  cancelTask(taskId: string): Promise<TaskRecord> {
    return this.taskAction(taskId, "cancel");
  }

  chains(taskId: string): Promise<ChainSummary[]> {
    return this.request<{ chains: ChainSummary[] }>(
      `/api/tasks/${encodeURIComponent(taskId)}/chains`,
    ).then((body) => body.chains);
  }

  graph(taskId: string, chain: string): Promise<GraphProjection> {
    return this.request(
      `/api/tasks/${encodeURIComponent(taskId)}/chains/${encodeURIComponent(chain)}/graph`,
    );
  }

  layout(taskId: string, chain: string): Promise<LayoutResult> {
    return this.request(
      `/api/tasks/${encodeURIComponent(taskId)}/chains/${encodeURIComponent(chain)}/layout`,
    );
  }

  setUserNodePosition(
    taskId: string,
    chain: string,
    nodeId: string,
    position: { x: number; y: number },
  ): Promise<UserNodePositionResult> {
    return this.request(
      `/api/tasks/${encodeURIComponent(taskId)}/chains/${encodeURIComponent(chain)}/nodes/${encodeURIComponent(nodeId)}/position`,
      { method: "PUT", headers: JSON_HEADERS, body: JSON.stringify(position) },
    );
  }

  /** Derived asset view for the task asset page. */
  assets(taskId: string): Promise<unknown> {
    return this.request(`/api/tasks/${encodeURIComponent(taskId)}/assets`);
  }

  /** Inter-agent mailbox history for the persistent chat panel. */
  messages(taskId: string, agent?: string): Promise<{ taskId: string; messages: unknown[] }> {
    const query = agent === undefined ? "" : `?agent=${encodeURIComponent(agent)}`;
    return this.request(`/api/tasks/${encodeURIComponent(taskId)}/messages${query}`);
  }

  /** Post a message from the user agent. */
  postMessage(
    taskId: string,
    input: { from: string; to: string; kind: string; body: string; refs?: string[] },
  ): Promise<unknown> {
    return this.request(`/api/tasks/${encodeURIComponent(taskId)}/messages`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(input),
    });
  }

  /** `<img>`-friendly SVG revision URL; the service rejects stale revisions. */
  svgUrl(taskId: string, chain: string, revision?: number): string {
    const path = `/api/tasks/${encodeURIComponent(taskId)}/chains/${encodeURIComponent(chain)}/svg`;
    return revision === undefined ? this.url(path) : this.url(`${path}?rev=${revision}`);
  }

  artifacts(taskId: string): Promise<{ taskId: string; artifacts: ArtifactEntry[] }> {
    return this.request(`/api/tasks/${encodeURIComponent(taskId)}/artifacts`);
  }

  reports(taskId: string): Promise<TaskReports> {
    return this.request(`/api/tasks/${encodeURIComponent(taskId)}/reports`);
  }

  taskStreamUrl(taskId: string): string {
    return this.url(`/api/tasks/${encodeURIComponent(taskId)}/stream`);
  }

  private taskAction(taskId: string, action: "pause" | "resume" | "cancel"): Promise<TaskRecord> {
    return this.request(`/api/tasks/${encodeURIComponent(taskId)}/${action}`, {
      method: "POST",
    });
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(this.url(path), {
      ...init,
      headers: { accept: "application/json", ...init.headers },
    });
    if (!response.ok) {
      throw await parseError(response);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  }
}
