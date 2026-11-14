import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type EventSourceLike,
  type MessageEventLike,
  TaskStatusStream,
  type TaskStreamState,
} from "./sse.js";

class FakeEventSource implements EventSourceLike {
  readonly listeners = new Map<string, Array<(event: MessageEventLike) => void>>();
  closed = false;

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: MessageEventLike) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, event: MessageEventLike = { data: "" }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TaskStatusStream", () => {
  it("subscribes, forwards status events, and reconnects after errors", async () => {
    vi.useFakeTimers();
    const sources: FakeEventSource[] = [];
    const statuses: unknown[] = [];
    const revisions: unknown[] = [];
    const artifacts: unknown[] = [];
    const states: TaskStreamState[] = [];

    const stream = new TaskStatusStream("t 1", {
      eventSourceFactory: (url) => {
        const source = new FakeEventSource(url);
        sources.push(source);
        return source;
      },
      onStatus: (event) => statuses.push(event),
      onGraphRevision: (event) => revisions.push(event),
      onArtifactReady: (event) => artifacts.push(event),
      onStateChange: (state) => states.push(state),
      reconnectDelayMs: 100,
    });

    stream.start();
    expect(sources[0]?.url).toBe("/api/tasks/t%201/stream");

    sources[0]?.emit("open");
    sources[0]?.emit("task.status", {
      data: JSON.stringify({ id: "t-1", status: "paused", pauseReason: "user" }),
    });
    sources[0]?.emit("graph.revision", {
      data: JSON.stringify({ chain: "root", revision: 7 }),
    });
    sources[0]?.emit("artifact.ready", {
      data: JSON.stringify({ kind: "report", path: "vulnerabilities.json" }),
    });

    expect(statuses).toEqual([{ id: "t-1", status: "paused", pauseReason: "user" }]);
    expect(revisions).toEqual([{ chain: "root", revision: 7 }]);
    expect(artifacts).toEqual([{ kind: "report", path: "vulnerabilities.json" }]);
    expect(states).toEqual(["connecting", "open"]);

    sources[0]?.emit("error");
    expect(sources[0]?.closed).toBe(true);
    expect(states.at(-1)).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(100);
    expect(sources).toHaveLength(2);
    expect(sources[1]?.url).toBe("/api/tasks/t%201/stream");

    stream.stop();
    expect(sources[1]?.closed).toBe(true);
    expect(stream.currentState).toBe("stopped");
  });

  it("prefers an explicit stream URL", () => {
    let source: FakeEventSource | undefined;
    const stream = new TaskStatusStream("t-1", {
      streamUrl: "http://127.0.0.1:8787/api/tasks/t-1/stream",
      eventSourceFactory: (url) => {
        source = new FakeEventSource(url);
        return source;
      },
      onStatus: () => undefined,
    });

    stream.start();
    expect(source?.url).toBe("http://127.0.0.1:8787/api/tasks/t-1/stream");
    stream.stop();
  });

  it("backs off exponentially and stops reconnecting after stop", async () => {
    vi.useFakeTimers();
    const sources: FakeEventSource[] = [];
    const stream = new TaskStatusStream("t-1", {
      eventSourceFactory: (url) => {
        const source = new FakeEventSource(url);
        sources.push(source);
        return source;
      },
      onStatus: () => undefined,
      reconnectDelayMs: 100,
      maxReconnectDelayMs: 250,
    });

    stream.start();
    sources[0]?.emit("error");
    await vi.advanceTimersByTimeAsync(99);
    expect(sources).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sources).toHaveLength(2);

    sources[1]?.emit("error");
    await vi.advanceTimersByTimeAsync(199);
    expect(sources).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sources).toHaveLength(3);

    sources[2]?.emit("error");
    await vi.advanceTimersByTimeAsync(250);
    expect(sources).toHaveLength(4);

    stream.stop();
    sources[3]?.emit("error");
    await vi.advanceTimersByTimeAsync(1000);
    expect(sources).toHaveLength(4);
  });

  it("reports malformed payloads without interrupting the stream", () => {
    const errors: unknown[] = [];
    let source: FakeEventSource | undefined;
    const stream = new TaskStatusStream("t-1", {
      eventSourceFactory: (url) => {
        source = new FakeEventSource(url);
        return source;
      },
      onStatus: () => {
        throw new Error("should not be called");
      },
      onError: (error) => errors.push(error),
    });

    stream.start();
    source?.emit("task.status", { data: "not-json" });
    source?.emit("task.status", { data: JSON.stringify({ status: "running" }) });

    expect(errors).toHaveLength(2);
    stream.stop();
  });
});
