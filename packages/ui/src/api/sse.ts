import type { TaskState } from "@attackgraph/shared";

/** UI-1/UI-7: SSE client with controlled exponential reconnect. */

export interface TaskStatusEvent {
  id: string;
  status: TaskState;
  pauseReason?: string;
  outcome?: string;
}

export interface GraphRevisionEvent {
  chain: string;
  revision: number;
}

export interface ArtifactReadyEvent {
  kind: string;
  path: string;
}

export interface MessageEventLike {
  data: string;
  lastEventId?: string;
}

export interface EventSourceLike {
  addEventListener(type: string, listener: (event: MessageEventLike) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export type TaskStreamState = "connecting" | "open" | "reconnecting" | "stopped";

export interface TaskStreamOptions {
  baseUrl?: string;
  /** Absolute stream URL; overrides `baseUrl + /api/tasks/:id/stream`. */
  streamUrl?: string;
  eventSourceFactory?: EventSourceFactory;
  onStatus: (event: TaskStatusEvent) => void;
  onGraphRevision?: (event: GraphRevisionEvent) => void;
  onArtifactReady?: (event: ArtifactReadyEvent) => void;
  onStateChange?: (state: TaskStreamState) => void;
  onError?: (error: unknown) => void;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

function defaultEventSourceFactory(url: string): EventSourceLike {
  if (typeof EventSource === "undefined") {
    throw new Error("EventSource 在当前环境不可用");
  }
  return new EventSource(url);
}

function isTaskStatusEvent(value: unknown): value is TaskStatusEvent {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.id === "string" && typeof candidate.status === "string";
}

function isGraphRevisionEvent(value: unknown): value is GraphRevisionEvent {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.chain === "string" && typeof candidate.revision === "number";
}

function isArtifactReadyEvent(value: unknown): value is ArtifactReadyEvent {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.kind === "string" && typeof candidate.path === "string";
}

export class TaskStatusStream {
  private readonly baseUrl: string;
  private readonly createEventSource: EventSourceFactory;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private source: EventSourceLike | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private stopped = false;
  private state: TaskStreamState = "stopped";

  constructor(
    private readonly taskId: string,
    private readonly options: TaskStreamOptions,
  ) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
    this.createEventSource = options.eventSourceFactory ?? defaultEventSourceFactory;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
  }

  get currentState(): TaskStreamState {
    return this.state;
  }

  start(): void {
    if (!this.stopped && this.source !== null) return;
    this.stopped = false;
    this.attempts = 0;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.source?.close();
    this.source = null;
    this.setState("stopped");
  }

  private connect(): void {
    this.setState(this.attempts === 0 ? "connecting" : "reconnecting");
    const url =
      this.options.streamUrl ??
      `${this.baseUrl}/api/tasks/${encodeURIComponent(this.taskId)}/stream`;
    let source: EventSourceLike;
    try {
      source = this.createEventSource(url);
    } catch (error) {
      this.options.onError?.(error);
      this.scheduleReconnect();
      return;
    }
    this.source = source;

    source.addEventListener("open", () => {
      this.attempts = 0;
      this.setState("open");
    });
    source.addEventListener("task.status", (event) => {
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (!isTaskStatusEvent(parsed)) {
          this.options.onError?.(new Error("task.status 事件缺少 id/status"));
          return;
        }
        this.options.onStatus(parsed);
      } catch (error) {
        this.options.onError?.(error);
      }
    });
    source.addEventListener("graph.revision", (event) => {
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (!isGraphRevisionEvent(parsed)) {
          this.options.onError?.(new Error("graph.revision 事件缺少 chain/revision"));
          return;
        }
        this.options.onGraphRevision?.(parsed);
      } catch (error) {
        this.options.onError?.(error);
      }
    });
    source.addEventListener("artifact.ready", (event) => {
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (!isArtifactReadyEvent(parsed)) {
          this.options.onError?.(new Error("artifact.ready 事件缺少 kind/path"));
          return;
        }
        this.options.onArtifactReady?.(parsed);
      } catch (error) {
        this.options.onError?.(error);
      }
    });

    source.addEventListener("error", () => {
      source.close();
      if (this.source === source) this.source = null;
      if (this.stopped) return;
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer !== null) return;
    this.setState("reconnecting");
    const delay = Math.min(this.reconnectDelayMs * 2 ** this.attempts, this.maxReconnectDelayMs);
    this.attempts += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.stopped) this.connect();
    }, delay);
  }

  private setState(state: TaskStreamState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onStateChange?.(state);
  }
}
