import { mintedSpecVersion, type Storage, type World } from '@workflow/world';
import { Redis } from 'ioredis';
import type { RedisWorldConfig } from './config.js';
import { createQueue, type QueueStats } from './queue.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createStepsStorage,
} from './storage.js';
import { createStreamer } from './streamer.js';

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

export function createWorld(
  config: RedisWorldConfig = {
    redis: process.env.WORKFLOW_REDIS_URL || process.env.REDIS_URL || 'redis://localhost:6379',
    jobPrefix: process.env.WORKFLOW_REDIS_JOB_PREFIX,
    queueConcurrency:
      Number.parseInt(process.env.WORKFLOW_REDIS_WORKER_CONCURRENCY || '10', 10) || 10,
    keyPrefix: process.env.WORKFLOW_REDIS_KEY_PREFIX || 'workflow:',
  },
): World & { start(): Promise<void>; getQueueStats(): Promise<QueueStats> } {
  // Batches commands issued in the same event-loop tick into one write. Does
  // nothing for a single serial run, but collapses syscalls under concurrency:
  // measured 1.75x at 256 concurrent invocations, 1.15x at 32, a slight loss
  // at 1. Workers default to 10 and go higher under load, so default on.
  const autoPipelining = config.enableAutoPipelining ?? true;
  const redis =
    typeof config.redis === 'string'
      ? new Redis(config.redis, { enableAutoPipelining: autoPipelining })
      : new Redis({ enableAutoPipelining: autoPipelining, ...config.redis });

  const keyPrefix = config.keyPrefix || 'workflow:';

  const queue = createQueue(redis, config);
  // The version stamped on new runs: 8 by default, or the version
  // WORKFLOW_SPEC_VERSION selects (6 to 8; with no in-band fence this World
  // never mints 9). Read per world, not at module load. Events are allocated at
  // commit, so no position is ever left empty and this World never writes a
  // `noop`.
  const specVersion = mintedSpecVersion();
  const storage = createStorage(redis, keyPrefix, specVersion, config.maxEventsPerRun);
  const streamer = createStreamer({ redis, keyPrefix });

  return {
    ...storage,
    ...streamer,
    ...queue,
    specVersion,
    async start() {
      await queue.start();
    },
    async close() {
      await queue.close();
      await streamer.close();
      await redis.quit();
    },
  };
}

// Re-export config and queue types for consumers
export type { RedisWorldConfig } from './config.js';
export type { QueueStats } from './queue.js';
