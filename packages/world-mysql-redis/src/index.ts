import type { HealthCheckable } from '@fantasticfour/shared';
import type { World } from '@workflow/world';
import { mintedSpecVersion, reenqueueActiveRuns, SPEC_VERSION_CURRENT } from '@workflow/world';
import { drizzle } from 'drizzle-orm/mysql2';
import { Redis } from 'ioredis';
import mysql from 'mysql2/promise';
import type { MysqlRedisWorldConfig } from './config.js';
import { getHealth, type MysqlRedisHealthResult } from './health.js';
import { createQueue } from './queue.js';
import * as schema from './schema.js';
import { createStorage, startPurgeBackstop } from './storage.js';
import { createStreamer } from './streamer.js';

export type MysqlRedisWorld = World &
  HealthCheckable & {
    start(): Promise<void>;
    stop(): void;
    close(): Promise<void>;
  };

export function createWorld(
  config: MysqlRedisWorldConfig = {
    databaseUrl:
      process.env.WORKFLOW_MYSQL_URL ||
      process.env.DATABASE_URL ||
      'mysql://root:root@localhost:3306/world',
    redis: process.env.WORKFLOW_REDIS_URL || process.env.REDIS_URL || 'redis://localhost:6379',
    jobPrefix: process.env.WORKFLOW_MYSQL_JOB_PREFIX,
    queueConcurrency:
      Number.parseInt(process.env.WORKFLOW_MYSQL_WORKER_CONCURRENCY || '10', 10) || 10,
  },
): MysqlRedisWorld {
  const requestedSpec = Number(process.env.WORKFLOW_SPEC_VERSION);
  if (Number.isInteger(requestedSpec) && requestedSpec > SPEC_VERSION_CURRENT) {
    throw new Error(`MySQL + Redis World cannot mint Workflow spec ${requestedSpec}`);
  }

  // Create Redis client for queue
  // Batches commands issued in the same event-loop tick into one write;
  // a win under concurrency, neutral for a single serial caller. Blocking
  // worker connections opt out where they are duplicated.
  const autoPipelining = config.enableAutoPipelining ?? true;
  const redis =
    typeof config.redis === 'string'
      ? new Redis(config.redis, { enableAutoPipelining: autoPipelining })
      : new Redis({ enableAutoPipelining: autoPipelining, ...config.redis });

  // Create MySQL connection pool. Sized above the default worker concurrency
  // so queue dispatches do not queue behind the mysql2 default of 10.
  const pool = mysql.createPool({
    uri: config.databaseUrl,
    connectionLimit: config.connectionLimit ?? 25,
    waitForConnections: true,
  });
  const db = drizzle(pool, { schema, mode: 'default' });

  const queue = createQueue(redis, config);
  const storage = createStorage(db, { maxEventsPerRun: config.maxEventsPerRun });
  const streamer = createStreamer(db);

  let stopPurgeBackstop: (() => Promise<void>) | undefined;

  return {
    specVersion: mintedSpecVersion(),
    capabilities: {
      // tokenRetentionUntil is enforced end to end (hook create guard,
      // terminal-run cleanup, read availability), so retained hooks work.
      hookRetention: { active: true },
      hookForceClaim: true,
      dynamicWorkflowCode: true,
    },
    ...storage,
    ...streamer,
    ...queue,
    async health(): Promise<MysqlRedisHealthResult> {
      return getHealth(db, redis);
    },
    async start() {
      await queue.start();
      stopPurgeBackstop ??= startPurgeBackstop(db);
      await reenqueueActiveRuns(storage.runs, queue.queue, 'world-mysql-redis');
    },
    stop() {
      queue.stop();
      const stop = stopPurgeBackstop;
      stopPurgeBackstop = undefined;
      void stop?.();
    },
    async close() {
      queue.stop();
      await stopPurgeBackstop?.();
      stopPurgeBackstop = undefined;
      await pool.end();
      redis.disconnect();
    },
  };
}

// Re-export schema for users who want to extend or inspect the database schema
export type { MysqlRedisWorldConfig } from './config.js';
export type { MysqlRedisHealthResult } from './health.js';
export { getHealth } from './health.js';
export * from './schema.js';
