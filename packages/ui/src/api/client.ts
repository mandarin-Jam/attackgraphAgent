import type { ChainSummary } from "@attackgraph/core";
import type { LayoutResult } from "@attackgraph/layout";
import type { Vulnerability } from "@attackgraph/reports";
import type {
  GraphNode,
  GraphProjection,
  ModelCatalog,
  NoteDiscussionReplyResult,
  NoteDiscussionStartResult,
  TaskConfigFile,
  TaskRecord,
  UserNodeAddInput,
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

/** Read-only, ephemeral annotation discussion (never writes the graph). */
export interface NoteDiscussionApi {
  startNoteDiscussion(
    taskId: string,
    chain: string,
    noteId: string,
    signal: AbortSignal,
  ): Promise<NoteDiscussionStartResult>;
  replyNoteDiscussion(
    taskId: string,
    chain: string,
    sessionId: string,
    content: string,
    signal: AbortSignal,
  ): Promise<NoteDiscussionReplyResult>;
  endNoteDiscussion(taskId: string, chain: string, sessionId: string): Promise<void>;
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

  createUserNode(taskId: string, chain: string, input: UserNodeAddInput): Promise<UserNodeResult> {
    return this.request(
      `/api/tasks/${encodeURIComponent(taskId)}/chains/${encodeURIComponent(chain)}/nodes`,
      { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(input) },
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

  startNoteDiscussion(
    taskId: string,
    chain: string,
    noteId: string,
    signal: AbortSignal,
  ): Promise<NoteDiscussionStartResult> {
    return this.request(this.noteDiscussionPath(taskId, chain), {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ noteId }),
      signal,
    });
  }

  replyNoteDiscussion(
    taskId: string,
    chain: string,
    sessionId: string,
    content: string,
    signal: AbortSignal,
  ): Promise<NoteDiscussionReplyResult> {
    return this.request(
      `${this.noteDiscussionPath(taskId, chain)}/${encodeURIComponent(sessionId)}/messages`,
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content }),
        signal,
      },
    );
  }

  endNoteDiscussion(taskId: string, chain: string, sessionId: string): Promise<void> {
    return this.request(
      `${this.noteDiscussionPath(taskId, chain)}/${encodeURIComponent(sessionId)}`,
      { method: "DELETE" },
    );
  }

  private noteDiscussionPath(taskId: string, chain: string): string {
    return `/api/tasks/${encodeURIComponent(taskId)}/chains/${encodeURIComponent(chain)}/note-discussions`;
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
