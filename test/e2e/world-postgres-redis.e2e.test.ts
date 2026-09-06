import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import { test } from 'vitest';
import { REPO_ROOT } from './harness.js';
import { defineE2eSuite } from './suite.js';

const PKG_DIR = path.join(REPO_ROOT, 'packages/world-postgres-redis');

// Skip on Windows since the suite relies on docker containers.
if (process.platform === 'win32') {
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  defineE2eSuite({
    world: '@fantasticfour/world-postgres-redis',
    entry: path.join(PKG_DIR, 'dist/index.js'),
    boot: async () => {
      const postgres = await new PostgreSqlContainer('postgres:15-alpine').start();
      const redis = await new RedisContainer('redis:7-alpine').start();
      const dbUrl = postgres.getConnectionUri();
      const redisUrl = `redis://${redis.getHost()}:${redis.getFirstMappedPort()}`;
      const env = {
        WORKFLOW_POSTGRES_URL: dbUrl,
        DATABASE_URL: dbUrl,
        WORKFLOW_REDIS_URL: redisUrl,
        REDIS_URL: redisUrl,
      };
      // Same migration path the conformance spec uses (pnpm db:push).
      execFileSync(process.execPath, [path.join(PKG_DIR, 'dist/cli.js')], {
        cwd: PKG_DIR,
        stdio: 'inherit',
        env: { ...process.env, ...env },
      });
      return {
        env,
        teardown: async () => {
          await postgres.stop();
          await redis.stop();
        },
      };
    },
  });
}
