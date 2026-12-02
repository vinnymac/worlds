import type { Storage, World } from '@workflow/world';
import { capabilities } from './capabilities.js';
import { mintedSpecVersion } from '@workflow/world';
import { Redis } from '@upstash/redis';
import type { UpstashWorldConfig } from './config.js';
import { createQueue } from './queue.js';
import { createQueueAuthKeyStore } from './queue-auth.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createSnapshotsStorage,
  createStepsStorage,
} from './storage.js';
import { createStreamer } from './streamer.js';
import { instrumentRedis } from './util.js';

function createStorage(
  redis: Redis,
  keyPrefix: string,
  specVersion: number,
  maxEventsPerRun?: number,
): Storage {
  const config = { redis, keyPrefix, specVersion, maxEventsPerRun };
  return {
    runs: createRunsStorage(config),
    events: createEventsStorage(config),
    hooks: createHooksStorage(config),
    steps: createStepsStorage(config),
    experimental_snapshots: createSnapshotsStorage(config),
  };
}

export function createWorld(config: UpstashWorldConfig = {}): World {
  const redisUrl = config.redisUrl || process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = config.redisToken || process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!redisUrl || !redisToken) {
    throw new Error(
      'Upstash Redis credentials are required. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN environment variables.',
    );
  }

  const rawRedis = new Redis({
    url: redisUrl,
    token: redisToken,
  });

  // Enhancement 4: Instrument Redis client for HTTP request budget monitoring
  const storageRedis = instrumentRedis(rawRedis, 'storage');
  const streamerRedis = instrumentRedis(rawRedis, 'streamer');

  const keyPrefix = config.keyPrefix || 'workflow:';

  const queue = createQueue({
    token: config.qstashToken,
    targetUrl: config.qstashTargetUrl,
    currentSigningKey: config.qstashCurrentSigningKey,
    nextSigningKey: config.qstashNextSigningKey,
    dangerouslyAcceptUnsignedDeliveries: config.dangerouslyAcceptUnsignedDeliveries,
    queueAuthKeys: createQueueAuthKeyStore(rawRedis, `${keyPrefix}queue-auth-key`),
    enableDeduplication: config.enableDeduplication,
    retries: config.qstashRetries,
    queueMode: config.queueMode,
    loopbackConcurrency: config.loopbackConcurrency,
  });

  const specVersion = mintedSpecVersion(process.env, capabilities);
  const storage = createStorage(storageRedis, keyPrefix, specVersion, config.maxEventsPerRun);
  const streamer = createStreamer({ redis: streamerRedis, keyPrefix });

  return {
    // Event ids are slot-numbered and allocated at the commit inside the Lua
    // scripts. The queue transport uses the tagged-JSON codec, so Uint8Array
    // payloads survive.
    specVersion,
    capabilities,
    ...storage,
    ...streamer,
    ...queue,
  };
}

export { getRequestStats, resetRequestStats } from './util.js';
export type { UpstashWorldConfig } from './config.js';
