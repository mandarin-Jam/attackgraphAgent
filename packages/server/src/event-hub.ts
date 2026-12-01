/** 单个订阅者最多积压多少条待发消息；超出的直接丢弃，避免拖垮发布方。 */
export const MAX_PENDING_EVENTS = 16;

export interface EventSink<T> {
  /** 写入一条事件；返回 false 表示需要等待背压解除。 */
  write(event: T): boolean;
  onDrain?(listener: () => void): void;
  close?(): void;
}

interface Subscription<T> {
  channel: string;
  sink: EventSink<T>;
  blocked: boolean;
  queue: T[];
}

/**
 * 进程内事件总线：按频道（任务 id）向订阅者扇出结构化事件。
 *
 * 桌面端通过 IPC 桥接订阅它，因此这里只做纯内存分发，
 * 不涉及任何传输协议。
 *
 * 不缓存历史消息（DESIGN §8.4）：新订阅者自己拉一次快照即可。
 */
export class EventHub<T> {
  private readonly subscriptions = new Map<string, Set<Subscription<T>>>();
  private readonly lastSequence = new Map<string, number>();

  subscribe(channel: string, sink: EventSink<T>, initialSequence?: number): () => void {
    const subscription: Subscription<T> = { channel, sink, blocked: false, queue: [] };
    const forChannel = this.subscriptions.get(channel) ?? new Set<Subscription<T>>();
    forChannel.add(subscription);
    this.subscriptions.set(channel, forChannel);

    if (initialSequence !== undefined) {
      this.lastSequence.set(channel, initialSequence);
    }

    return () => {
      forChannel.delete(subscription);
      if (forChannel.size === 0) this.subscriptions.delete(channel);
    };
  }

  /**
   * 发布一条事件。`sequence` 必须按频道递增，重复或回退的事件会被丢弃
   * （多个事件类型共用同一频道时，序列号由调用方统一维护）。
   */
  publish(channel: string, sequence: number, event: T): number {
    const previous = this.lastSequence.get(channel) ?? 0;
    if (sequence <= previous) return 0;
    this.lastSequence.set(channel, sequence);

    const forChannel = this.subscriptions.get(channel);
    if (forChannel === undefined) return 0;

    let delivered = 0;
    for (const subscription of [...forChannel]) {
      if (this.deliver(subscription, event)) delivered += 1;
    }
    return delivered;
  }

  subscriberCount(channel?: string): number {
    if (channel !== undefined) return this.subscriptions.get(channel)?.size ?? 0;
    let total = 0;
    for (const group of this.subscriptions.values()) total += group.size;
    return total;
  }

  closeAll(): void {
    for (const group of this.subscriptions.values()) {
      for (const subscription of group) subscription.sink.close?.();
    }
    this.subscriptions.clear();
    this.lastSequence.clear();
  }

  private deliver(subscription: Subscription<T>, event: T): boolean {
    if (subscription.blocked) {
      if (subscription.queue.length >= MAX_PENDING_EVENTS) return false;
      subscription.queue.push(event);
      return true;
    }

    let accepted = false;
    try {
      accepted = subscription.sink.write(event);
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

  private flush(subscription: Subscription<T>): void {
    subscription.blocked = false;

    while (subscription.queue.length > 0) {
      const event = subscription.queue.shift();
      if (event === undefined) break;
      try {
        if (!subscription.sink.write(event)) {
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

  private drop(subscription: Subscription<T>): void {
    const forChannel = this.subscriptions.get(subscription.channel);
    forChannel?.delete(subscription);
    if (forChannel?.size === 0) this.subscriptions.delete(subscription.channel);
    subscription.sink.close?.();
  }
}
