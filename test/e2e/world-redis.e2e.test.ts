import path from 'node:path';
import { RedisContainer } from '@testcontainers/redis';
import { test } from 'vitest';
import { REPO_ROOT } from './harness.js';
import { defineE2eSuite } from './suite.js';

// Skip on Windows since the suite relies on docker containers.
if (process.platform === 'win32') {
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  defineE2eSuite({
    world: '@fantasticfour/world-redis',
    entry: path.join(REPO_ROOT, 'packages/world-redis/dist/index.js'),
    boot: async () => {
      const container = await new RedisContainer('redis:8-alpine').start();
      const redisUrl = `redis://${container.getHost()}:${container.getFirstMappedPort()}`;
      return {
        env: { WORKFLOW_REDIS_URL: redisUrl, REDIS_URL: redisUrl },
        teardown: async () => {
          await container.stop();
        },
      };
    },
  });
}
