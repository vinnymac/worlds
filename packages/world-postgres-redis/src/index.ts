import type { Storage, World } from '@workflow/world';
import { mintedSpecVersion, reenqueueActiveRuns } from '@workflow/world';
import { Redis } from 'ioredis';
import createPostgres from 'postgres';
import type { PostgresWorldConfig } from './config.js';
import { createClient, type Drizzle } from './drizzle/index.js';
import { createHealthCheck, type PostgresRedisHealthResult } from './health.js';
import { createRunUpdateSubscriber, type RunUpdateListener } from './notify.js';
import { createQueue, resolveVisibilityMs } from './queue.js';
import {
  createEventsStorage,
  type EventsStorageOptions,
  createHooksStorage,
  createRunsStorage,
  createStepsStorage,
} from './storage.js';
import { createStreamer } from './streamer.js';

function createStorage(drizzle: Drizzle, options: EventsStorageOptions): Storage {
  return {
    runs: createRunsStorage(drizzle),
    events: createEventsStorage(drizzle, options),
    hooks: createHooksStorage(drizzle),
    steps: createStepsStorage(drizzle),
  };
}

export function createWorld(
  config: PostgresWorldConfig = {
    connectionString:
      process.env.WORKFLOW_POSTGRES_URL || 'postgres://world:world@localhost:5432/world',
    redis: process.env.WORKFLOW_REDIS_URL || process.env.REDIS_URL || 'redis://localhost:6379',
    jobPrefix: process.env.WORKFLOW_POSTGRES_JOB_PREFIX,
    queueConcurrency:
      Number.parseInt(process.env.WORKFLOW_POSTGRES_WORKER_CONCURRENCY || '10', 10) || 10,
  },
): World & {
  start(): Promise<void>;
  close(): Promise<void>;
  getHealth(): Promise<PostgresRedisHealthResult>;
  subscribeToRunUpdates(listener: RunUpdateListener): () => void;
} {
  // Throws on a bad config before any connection is opened.
  resolveVisibilityMs(config);

  // Create Redis client for queue
  // Batches commands issued in the same event-loop tick into one write;
  // a win under concurrency, neutral for a single serial caller. Blocking
  // worker connections opt out where they are duplicated.
  const autoPipelining = config.enableAutoPipelining ?? true;
  const redis =
    typeof config.redis === 'string'
      ? new Redis(config.redis, { enableAutoPipelining: autoPipelining })
      : new Redis({ enableAutoPipelining: autoPipelining, ...config.redis });

  const postgres = createPostgres(config.connectionString);
  const drizzle = createClient(postgres);
  const queue = createQueue(redis, drizzle, config);
  const storage = createStorage(drizzle, { maxEventsPerRun: config.maxEventsPerRun });
  const streamer = createStreamer(postgres, drizzle);

  // Health check (Enhancement 3)
  const getHealth = createHealthCheck(drizzle, redis, queue.outboxRelay);

  // LISTEN/NOTIFY subscription for real-time run updates (Enhancement 2)
  const runUpdateSubscriber = createRunUpdateSubscriber(postgres);

  return {
    // The version stamped on new runs: 8 by default, or the version
    // WORKFLOW_SPEC_VERSION selects (6 to 8; with no in-band fence this World
    // never mints 9), read per world rather than at module load. All are inside
    // the range the runtime accepts. Event slots are allocated at the commit,
    // so no position is ever left empty and this World never writes a `noop`.
    specVersion: mintedSpecVersion(),
    ...storage,
    ...streamer,
    ...queue,
    getHealth,
    subscribeToRunUpdates: (listener: RunUpdateListener) => runUpdateSubscriber.subscribe(listener),
    async start() {
      await queue.start();
      await reenqueueActiveRuns(storage.runs, queue.queue, 'world-postgres-redis');
    },
    async close() {
      await queue.close();
      await postgres.end({ timeout: 5 });
      await redis.quit().catch(() => {
        redis.disconnect();
      });
    },
  };
}

// Re-export schema for users who want to extend or inspect the database schema
export type { PostgresWorldConfig } from './config.js';
export type { PostgresRedisHealthResult } from './health.js';
export type { RunUpdateListener, RunUpdateNotification } from './notify.js';
export * from './drizzle/schema.js';
