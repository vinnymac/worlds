import type { Storage, World } from '@workflow/world';
import { capabilities } from './capabilities.js';
import { mintedSpecVersion } from '@workflow/world';
import { Redis } from 'ioredis';
import type { RedisWorldConfig } from './config.js';
import { createQueue, type QueueStats } from './queue.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createSnapshotsStorage,
  createStepsStorage,
} from './storage.js';
import { createEventFeed, type EventFeed } from './event-feed.js';
import { createStreamer } from './streamer.js';

function createStorage(
  redis: Redis,
  keyPrefix: string,
  specVersion: number,
  maxEventsPerRun: number | undefined,
  feed: EventFeed,
): Storage {
  const config = { redis, keyPrefix, maxEventsPerRun, specVersion, feed };
  return {
    runs: createRunsStorage(config),
    events: createEventsStorage(config),
    hooks: createHooksStorage(config),
    steps: createStepsStorage(config),
    experimental_snapshots: createSnapshotsStorage(config),
  };
}

export interface RedisBullmqWorld extends World {
  /** Start the background BullMQ worker */
  start(): Promise<void>;
  /** Stop the worker and release all Redis connections */
  close(): Promise<void>;
  /** Get queue depth and health metrics for observability */
  getQueueStats(): Promise<QueueStats>;
}

export function createWorld(
  config: RedisWorldConfig = {
    redis: process.env.WORKFLOW_REDIS_URL || process.env.REDIS_URL || 'redis://localhost:6379',
    jobPrefix: process.env.WORKFLOW_REDIS_JOB_PREFIX,
    queueConcurrency:
      Number.parseInt(process.env.WORKFLOW_REDIS_WORKER_CONCURRENCY || '10', 10) || 10,
    keyPrefix: process.env.WORKFLOW_REDIS_KEY_PREFIX || 'workflow:',
  },
): RedisBullmqWorld {
  // Batches commands issued in the same event-loop tick into one write. Does
  // nothing for a single serial run, but collapses syscalls under concurrency:
  // measured 1.75x at 256 concurrent invocations, 1.15x at 32, a slight loss
  // at 1. BullMQ's blocking worker connections opt out in queue.ts.
  const autoPipelining = config.enableAutoPipelining ?? true;
  const redis =
    typeof config.redis === 'string'
      ? new Redis(config.redis, { enableAutoPipelining: autoPipelining })
      : new Redis({ enableAutoPipelining: autoPipelining, ...config.redis });

  const specVersion = mintedSpecVersion(process.env, capabilities);
  const keyPrefix = config.keyPrefix || 'workflow:';

  const queue = createQueue(redis, config);
  const feed = createEventFeed(redis);
  const storage = createStorage(redis, keyPrefix, specVersion, config.maxEventsPerRun, feed);
  const streamer = createStreamer({ redis, keyPrefix });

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
      await queue.close();
      await streamer.closeStreamer();
      await feed.close();
      try {
        await redis.quit();
      } catch {
        redis.disconnect();
      }
    },
  };
}

// Re-export config and queue types for consumers
export type { RedisWorldConfig } from './config.js';
export type { QueueStats } from './queue.js';
