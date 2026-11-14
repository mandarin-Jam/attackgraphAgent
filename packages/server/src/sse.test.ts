import { describe, expect, it } from "vitest";
import {
  formatHeartbeat,
  formatRevisionEvent,
  MAX_PENDING_SSE_EVENTS,
  SseHub,
  type SseSink,
} from "./sse.js";

class FakeSink implements SseSink {
  readonly chunks: string[] = [];
  accepted = true;
  closed = false;
  private drainListener: (() => void) | undefined;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return this.accepted;
  }

  onDrain(listener: () => void): void {
    this.drainListener = listener;
  }

  close(): void {
    this.closed = true;
  }

  drain(): void {
    this.accepted = true;
    this.drainListener?.();
  }
}

describe("SSE formatting", () => {
  it("formats a revision notification", () => {
    expect(formatRevisionEvent("levitation", 42)).toBe(
      'event: revision\nid: 42\ndata: {"chain":"levitation","revision":42}\n\n',
    );
  });

  it("formats a heartbeat comment", () => {
    expect(formatHeartbeat()).toBe(": heartbeat\n\n");
  });
});

describe("SseHub", () => {
  it("sends the initial revision on subscribe", () => {
    const hub = new SseHub();
    const sink = new FakeSink();
    const unsubscribe = hub.subscribe("root", sink, 7);

    expect(sink.chunks).toEqual([formatRevisionEvent("root", 7)]);
    unsubscribe();
    expect(hub.subscriberCount("root")).toBe(0);
  });

  it("publishes increasing revisions only to the matching chain", () => {
    const hub = new SseHub();
    const root = new FakeSink();
    const other = new FakeSink();
    hub.subscribe("root", root);
    hub.subscribe("other", other);

    expect(hub.publish("root", 3)).toBe(1);
    expect(hub.publish("root", 3)).toBe(0);
    expect(hub.publish("root", 2)).toBe(0);
    expect(hub.publish("root", 4)).toBe(1);

    expect(root.chunks).toEqual([formatRevisionEvent("root", 3), formatRevisionEvent("root", 4)]);
    expect(other.chunks).toEqual([]);
  });

  it("delivers heartbeats to every subscriber", () => {
    const hub = new SseHub();
    const root = new FakeSink();
    const other = new FakeSink();
    hub.subscribe("root", root);
    hub.subscribe("other", other);

    hub.heartbeat();
    expect(root.chunks).toEqual([formatHeartbeat()]);
    expect(other.chunks).toEqual([formatHeartbeat()]);

    hub.heartbeat("root");
    expect(root.chunks).toHaveLength(2);
    expect(other.chunks).toHaveLength(1);
  });

  it("queues updates for a slow client and drops beyond the limit", () => {
    const hub = new SseHub();
    const sink = new FakeSink();
    sink.accepted = false;
    hub.subscribe("root", sink);

    for (let revision = 1; revision <= MAX_PENDING_SSE_EVENTS + 5; revision += 1) {
      hub.publish("root", revision);
    }

    // First blocked write, then at most MAX_PENDING_SSE_EVENTS queued.
    expect(sink.chunks).toHaveLength(1);
    expect(hub.subscriberCount("root")).toBe(1);

    sink.drain();
    expect(sink.chunks).toHaveLength(1 + MAX_PENDING_SSE_EVENTS);
  });

  it("closes every client and clears subscriptions", () => {
    const hub = new SseHub();
    const root = new FakeSink();
    const other = new FakeSink();
    hub.subscribe("root", root);
    hub.subscribe("other", other);

    hub.closeAll();
    expect(root.closed).toBe(true);
    expect(other.closed).toBe(true);
    expect(hub.subscriberCount()).toBe(0);
  });

  it("drops a client whose write throws", () => {
    const hub = new SseHub();
    const sink: SseSink = {
      write: () => {
        throw new Error("socket closed");
      },
      close: () => undefined,
    };
    hub.subscribe("root", sink);

    expect(hub.publish("root", 1)).toBe(0);
    expect(hub.subscriberCount("root")).toBe(0);
  });
});
