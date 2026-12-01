import type { Storage, World, WorldCapabilities } from '@workflow/world';
import {
  mintedSpecVersion,
  SPEC_VERSION_ENV_VAR,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { Redis } from 'ioredis';
import type { RedisWorldConfig } from './config.js';
import { createQueue, type QueueStats } from './queue.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createStepsStorage,
} from './storage.js';
import { createStreamer, type StreamStats } from './streamer.js';

function createStorage(
  redis: Redis,
  keyPrefix: string,
  specVersion: number,
  maxEventsPerRun?: number,
): Storage {
  const config = { redis, keyPrefix, maxEventsPerRun, specVersion };
  return {
    runs: createRunsStorage(config),
    events: createEventsStorage(config),
    hooks: createHooksStorage(config),
    steps: createStepsStorage(config),
  };
}

/**
 * The spec version new runs are stamped with. Spec 9 and later need the
 * in-band writer fence, which this World does not implement, so asking for
 * one fails at startup rather than quietly minting spec 8 runs.
 */
function specVersionFor(env: Record<string, string | undefined>) {
  const requested = env[SPEC_VERSION_ENV_VAR]?.trim();
  if (
    requested &&
    /^\d+$/.test(requested) &&
    Number(requested) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
  ) {
    throw new Error(
      `${SPEC_VERSION_ENV_VAR}=${requested} is not supported by @fantasticfour/world-redis: spec ${SPEC_VERSION_SINGLE_ORCHESTRATOR} and later need the in-band writer fence, which this World does not implement.`,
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

export interface RedisWorld extends World {
  /** Start background queue workers */
  start(): Promise<void>;
  /** Stop background workers and release all Redis connections */
  close(): Promise<void>;
  /** Get queue depth and health metrics for observability */
  getQueueStats(): Promise<QueueStats>;
  /** Get stream health metrics for a specific stream */
  getStreamStats(name: string): Promise<StreamStats>;
}

export function createWorld(
  config: RedisWorldConfig = {
    redis: process.env.WORKFLOW_REDIS_URL || process.env.REDIS_URL || 'redis://localhost:6379',
    jobPrefix: process.env.WORKFLOW_REDIS_JOB_PREFIX,
    queueConcurrency:
      Number.parseInt(process.env.WORKFLOW_REDIS_WORKER_CONCURRENCY || '10', 10) || 10,
    keyPrefix: process.env.WORKFLOW_REDIS_KEY_PREFIX || 'workflow:',
  },
): RedisWorld {
  // Batches commands issued in the same event-loop tick into one write. Does
  // nothing for a single serial run but collapses syscalls under concurrency
  // (measured 1.75x at 256 concurrent invocations). Blocking connections opt
  // out explicitly where they are duplicated.
  const autoPipelining = config.enableAutoPipelining ?? true;
  const redis =
    typeof config.redis === 'string'
      ? new Redis(config.redis, { enableAutoPipelining: autoPipelining })
      : new Redis({ enableAutoPipelining: autoPipelining, ...config.redis });

  const specVersion = specVersionFor(process.env);
  const keyPrefix = config.keyPrefix || 'workflow:';

  const storage = createStorage(redis, keyPrefix, specVersion, config.maxEventsPerRun);
  const streamer = createStreamer({ redis, keyPrefix });

  const queue = createQueue(redis, config);

  return {
    ...storage,
    ...streamer,
    ...queue,
    // Event ids are slot-numbered and allocated at the commit inside the Lua
    // scripts, so no position is ever abandoned and no noop sealing is needed.
    specVersion,
    capabilities,
    async start() {
      await queue.start();
    },
    async close() {
      await queue.stop();
      await streamer.closeStreamer();
      try {
        await redis.quit();
      } catch {
        redis.disconnect();
      }
    },
  };
}

// Re-export config and stats types for users
export type { RedisWorldConfig } from './config.js';
export type { QueueStats } from './queue.js';
export type { StreamStats } from './streamer.js';
