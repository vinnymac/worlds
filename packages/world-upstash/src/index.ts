import type { Storage, World, WorldCapabilities } from '@workflow/world';
import {
  mintedSpecVersion,
  SPEC_VERSION_ENV_VAR,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { Redis } from '@upstash/redis';
import type { UpstashWorldConfig } from './config.js';
import { createQueue } from './queue.js';
import { createQueueAuthKeyStore } from './queue-auth.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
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
  };
}

/**
 * `mintedSpecVersion` falls back to the current spec with a warning when a
 * newer one is requested without the fence it needs; refuse loudly instead.
 */
function specVersionFor(env: Record<string, string | undefined>) {
  const requested = env[SPEC_VERSION_ENV_VAR]?.trim();
  if (
    requested &&
    /^\d+$/.test(requested) &&
    Number(requested) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
  ) {
    throw new Error(
      `${SPEC_VERSION_ENV_VAR}=${requested} is not supported by @fantasticfour/world-upstash: spec ${SPEC_VERSION_SINGLE_ORCHESTRATOR} and later need the in-band writer fence, which this World does not implement.`,
    );
  }
  return mintedSpecVersion(env);
}

/** Only what this World enforces; every absent capability fails closed. */
const capabilities: WorldCapabilities = {
  // run_created and the resilient run_started store the code on the run.
  dynamicWorkflowCode: true,
  // The token transfer, the owner's disposal and the claimer's creation
  // commit in one script; a delivery commits only while its hook exists.
  hookForceClaim: true,
  // A run's end keeps a hook whose retention runs on, expiring it then.
  hookRetention: { active: true },
};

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

  const specVersion = specVersionFor(process.env);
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
