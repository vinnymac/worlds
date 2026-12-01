import type { Redis } from 'ioredis';

/** A channel listener: `onMessage` on each publish, `onLost` once if the
 * subscriber connection drops, after which it is never called again. */
interface FeedListener {
  onMessage(): void;
  onLost(error: Error): void;
}

export interface EventFeed {
  /** Listen on `channel`; resolves once SUBSCRIBE is acknowledged. */
  listen(channel: string, listener: FeedListener): { ready: Promise<void>; stop(): void };
  close(): Promise<void>;
}

/**
 * One shared pub/sub connection for every `events.subscribe` caller. The
 * append scripts PUBLISH each committed slot on the run's index key name, so
 * a wake-up costs no extra round trip on the write path.
 */
export function createEventFeed(redis: Redis): EventFeed {
  let subscriber: Redis | undefined;
  let closed = false;
  const listeners = new Map<string, { set: Set<FeedListener>; ready: Promise<void> }>();

  function dropAll(error: Error) {
    const lost = [...listeners.values()].flatMap(({ set }) => [...set]);
    listeners.clear();
    // A reconnect would resubscribe, but anything published meanwhile is
    // gone, so every listener is told it stopped instead.
    const connection = subscriber;
    subscriber = undefined;
    connection?.disconnect();
    for (const listener of lost) listener.onLost(error);
  }

  function connection(): Redis {
    if (subscriber) return subscriber;
    const created = redis.duplicate({ enableAutoPipelining: false, autoResubscribe: false });
    created.on('message', (channel: string) => {
      for (const listener of listeners.get(channel)?.set ?? []) listener.onMessage();
    });
    created.on('close', () => {
      if (subscriber === created) dropAll(new Error('Event feed connection closed'));
    });
    // Errors surface through 'close'; an unhandled 'error' would crash.
    created.on('error', () => {});
    subscriber = created;
    return created;
  }

  return {
    listen(channel, listener) {
      if (closed) throw new Error('Event feed is closed');
      const sub = connection();
      let entry = listeners.get(channel);
      if (!entry) {
        entry = { set: new Set(), ready: sub.subscribe(channel).then(() => {}) };
        listeners.set(channel, entry);
      }
      entry.set.add(listener);
      return {
        ready: entry.ready,
        stop() {
          const current = listeners.get(channel);
          if (!current?.set.delete(listener) || current.set.size > 0) return;
          listeners.delete(channel);
          subscriber?.unsubscribe(channel).catch(() => {
            // The connection is gone; dropAll already released everyone.
          });
        },
      };
    },
    async close() {
      closed = true;
      const connection = subscriber;
      subscriber = undefined;
      listeners.clear();
      if (!connection) return;
      try {
        await connection.quit();
      } catch {
        connection.disconnect();
      }
    },
  };
}
