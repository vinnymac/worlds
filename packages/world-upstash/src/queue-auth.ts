import { generateQueueAuthKey, isWellFormedQueueAuthKey } from '@workflow/utils';
import type { Redis } from '@upstash/redis';

/** Minimum gap between store reads of the key, so forged deliveries (each
 * of which makes the runtime reload) cannot turn into a request flood. */
const RELOAD_INTERVAL_MS = 1_000;

/** Creates the key on first use and returns whatever key the store holds,
 * so every process sharing this database converges on one key. */
const LUA_LOAD_KEY = `
  redis.call('SET', KEYS[1], ARGV[1], 'NX')
  return redis.call('GET', KEYS[1])
`;

export interface QueueAuthKeyStore {
  /** The key last read from the store, without I/O. */
  current(): string | undefined;
  /** The key, loading it on first use. */
  get(): Promise<string>;
  /** Re-reads the key, at most once per interval unless forced. */
  reload(force?: boolean): Promise<string | undefined>;
}

/**
 * The app's queue auth key, shared through one Redis key so every process
 * of the app (senders and receivers) presents and accepts the same one.
 */
export function createQueueAuthKeyStore(redis: Redis, key: string): QueueAuthKeyStore {
  let cached: string | undefined;
  let lastLoadAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<string> | undefined;

  function load(): Promise<string> {
    inflight ??= (async () => {
      try {
        const value = await redis.eval<string[], unknown>(
          LUA_LOAD_KEY,
          [key],
          [generateQueueAuthKey()],
        );
        if (typeof value !== 'string' || !isWellFormedQueueAuthKey(value)) {
          throw new Error(`Malformed queue auth key stored at Redis key ${key}`);
        }
        cached = value;
        lastLoadAt = Date.now();
        return value;
      } finally {
        inflight = undefined;
      }
    })();
    return inflight;
  }

  return {
    current: () => cached,
    get: async () => cached ?? load(),
    async reload(force = false) {
      if (!force && Date.now() - lastLoadAt < RELOAD_INTERVAL_MS) return cached;
      return load();
    },
  };
}
