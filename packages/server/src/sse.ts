/** Minimal SSE contract (DESIGN §8.4): revision notifications plus heartbeat. */
export const SSE_HEARTBEAT_MS = 15_000;

/** Slow clients drop updates once this many notifications are pending. */
export const MAX_PENDING_SSE_EVENTS = 16;

export interface SseSink {
  /** Mirrors Node's `ServerResponse.write`; false means apply backpressure. */
  write(chunk: string): boolean;
  onDrain?(listener: () => void): void;
  close?(): void;
}

interface Subscription {
  chain: string;
  sink: SseSink;
  blocked: boolean;
  queue: string[];
}

export function formatRevisionEvent(chain: string, revision: number): string {
  return `event: revision\nid: ${revision}\ndata: ${JSON.stringify({ chain, revision })}\n\n`;
}

export function formatHeartbeat(): string {
  return ": heartbeat\n\n";
}

/**
 * In-process SSE fan-out. The hub never buffers revisions for later replay;
 * clients reconnect and fetch a snapshot, matching DESIGN §8.4.
 */
export class SseHub {
  private readonly subscriptions = new Map<string, Set<Subscription>>();
  private readonly lastSequence = new Map<string, number>();

  subscribe(chain: string, sink: SseSink, initialRevision?: number): () => void {
    const subscription: Subscription = { chain, sink, blocked: false, queue: [] };
    const forChain = this.subscriptions.get(chain) ?? new Set<Subscription>();
    forChain.add(subscription);
    this.subscriptions.set(chain, forChain);

    if (initialRevision !== undefined) {
      this.deliver(subscription, formatRevisionEvent(chain, initialRevision));
      this.lastSequence.set(chain, initialRevision);
    }

    return () => {
      forChain.delete(subscription);
      if (forChain.size === 0) this.subscriptions.delete(chain);
    };
  }

  /** Publish a revision notification; returns how many clients accepted it. */
  publish(chain: string, revision: number): number {
    return this.publishChunk(chain, revision, formatRevisionEvent(chain, revision));
  }

  /**
   * Publish a preformatted SSE chunk. `sequence` must increase per channel;
   * task streams use their own counter because several event kinds share one
   * channel (DESIGN/IMPLEMENTATION §3.2).
   */
  publishChunk(chain: string, sequence: number, chunk: string): number {
    const previous = this.lastSequence.get(chain) ?? 0;
    if (sequence <= previous) return 0;
    this.lastSequence.set(chain, sequence);

    const forChain = this.subscriptions.get(chain);
    if (forChain === undefined) return 0;

    let delivered = 0;
    for (const subscription of [...forChain]) {
      if (this.deliver(subscription, chunk)) delivered += 1;
    }
    return delivered;
  }

  heartbeat(chain?: string): void {
    const groups =
      chain === undefined
        ? [...this.subscriptions.values()]
        : [this.subscriptions.get(chain) ?? new Set<Subscription>()];

    for (const group of groups) {
      for (const subscription of [...group]) {
        this.deliver(subscription, formatHeartbeat());
      }
    }
  }

  subscriberCount(chain?: string): number {
    if (chain !== undefined) return this.subscriptions.get(chain)?.size ?? 0;
    let total = 0;
    for (const group of this.subscriptions.values()) total += group.size;
    return total;
  }

  closeAll(): void {
    for (const group of this.subscriptions.values()) {
      for (const subscription of group) subscription.sink.close?.();
    }
    this.subscriptions.clear();
  }

  private deliver(subscription: Subscription, chunk: string): boolean {
    if (subscription.blocked) {
      if (subscription.queue.length >= MAX_PENDING_SSE_EVENTS) return false;
      subscription.queue.push(chunk);
      return true;
    }

    let accepted = false;
    try {
      accepted = subscription.sink.write(chunk);
    } catch {
      this.drop(subscription);
      return false;
    }

    if (!accepted) {
      subscription.blocked = true;
      subscription.sink.onDrain?.(() => this.flush(subscription));
    }
    return true;
  }

  private flush(subscription: Subscription): void {
    subscription.blocked = false;

    while (subscription.queue.length > 0) {
      const chunk = subscription.queue.shift();
      if (chunk === undefined) break;
      try {
        if (!subscription.sink.write(chunk)) {
          subscription.blocked = true;
          subscription.sink.onDrain?.(() => this.flush(subscription));
          return;
        }
      } catch {
        this.drop(subscription);
        return;
      }
    }
  }

  private drop(subscription: Subscription): void {
    const forChain = this.subscriptions.get(subscription.chain);
    forChain?.delete(subscription);
    if (forChain?.size === 0) this.subscriptions.delete(subscription.chain);
    subscription.sink.close?.();
  }
}
