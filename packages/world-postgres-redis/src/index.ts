import { capabilities } from './capabilities.js';
import type { Storage, World } from '@workflow/world';
import { mintedSpecVersion, reenqueueActiveRuns, SPEC_VERSION_RATE_LIMITS } from '@workflow/world';
import { Redis } from 'ioredis';
import createPostgres from 'postgres';
import type { PostgresWorldConfig } from './config.js';
import { createClient, type Drizzle } from './drizzle/index.js';
import { createHealthCheck, type PostgresRedisHealthResult } from './health.js';
import {
  createRunUpdateSubscriber,
  type RunStatusWaiter,
  type RunUpdateListener,
} from './notify.js';
import { createQueue, resolveVisibilityMs } from './queue.js';
import {
  createEventsStorage,
  type EventsStorageOptions,
  createHooksStorage,
  createRunsStorage,
  createStepsStorage,
  createSnapshotsStorage,
  startPurgeBackstop,
} from './storage.js';
import { createStreamer } from './streamer.js';

function createStorage(
  drizzle: Drizzle,
  options: EventsStorageOptions,
  runStatusWaiter: RunStatusWaiter,
): Storage {
  return {
    runs: createRunsStorage(drizzle, runStatusWaiter),
    experimental_snapshots: createSnapshotsStorage(drizzle),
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
  const requestedSpec = Number(process.env.WORKFLOW_SPEC_VERSION);
  if (Number.isInteger(requestedSpec) && requestedSpec > SPEC_VERSION_RATE_LIMITS) {
    throw new Error(`Postgres + Redis World cannot mint Workflow spec ${requestedSpec}`);
  }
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

  // LISTEN/NOTIFY subscription for real-time run updates; also the wake
  // behind runs.waitForTerminalStatus.
  const runUpdateSubscriber = createRunUpdateSubscriber(postgres);

  const storage = createStorage(
    drizzle,
    { maxEventsPerRun: config.maxEventsPerRun, rateLimitScope: config.jobPrefix },
    runUpdateSubscriber,
  );
  const streamer = createStreamer(postgres, drizzle);

  // Health check (Enhancement 3)
  const getHealth = createHealthCheck(drizzle, redis, queue.outboxRelay);

  let stopPurgeBackstop: (() => Promise<void>) | undefined;

  return {
    // Event ids are slot-numbered and allocated at the commit inside the
    // INSERT, so this World is current-spec compliant by construction (no
    // pre-assigned positions, no noop sealing needed).
    specVersion: mintedSpecVersion(process.env, capabilities),
    capabilities,
    ...storage,
    ...streamer,
    ...queue,
    getHealth,
    subscribeToRunUpdates: (listener: RunUpdateListener) => runUpdateSubscriber.subscribe(listener),
    async start() {
      await queue.start();
      stopPurgeBackstop ??= startPurgeBackstop(drizzle);
      await reenqueueActiveRuns(storage.runs, queue.queue, 'world-postgres-redis');
    },
    async close() {
      await queue.close();
      await stopPurgeBackstop?.();
      stopPurgeBackstop = undefined;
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
export type { RunStatusWaiter, RunUpdateListener, RunUpdateNotification } from './notify.js';
export * from './drizzle/schema.js';
