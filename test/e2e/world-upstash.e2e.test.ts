import path from 'node:path';
import { RedisContainer } from '@testcontainers/redis';
import { GenericContainer, Network } from 'testcontainers';
import { test } from 'vitest';
import { REPO_ROOT } from './harness.js';
import { defineE2eSuite } from './suite.js';

const SRH_TOKEN = 'test-token';

// Skip on Windows since the suite relies on docker containers.
if (process.platform === 'win32') {
  test.skip('skipped on Windows since it relies on docker containers', () => {});
} else {
  defineE2eSuite({
    world: '@fantasticfour/world-upstash',
    entry: path.join(REPO_ROOT, 'packages/world-upstash/dist/index.js'),
    boot: async () => {
      // Redis + serverless-redis-http give the world a real Upstash-compatible
      // REST endpoint; same pair the conformance spec boots.
      const network = await new Network().start();
      const redis = await new RedisContainer('redis:8-alpine')
        .withNetwork(network)
        .withNetworkAliases('redis')
        .start();
      const srh = await new GenericContainer('ghcr.io/vinnymac/serverless-redis-http:latest')
        .withNetwork(network)
        .withEnvironment({
          SRH_MODE: 'env',
          SRH_TOKEN,
          SRH_CONNECTION_STRING: 'redis://redis:6379',
        })
        .withExposedPorts(80)
        .start();
      return {
        env: {
          UPSTASH_REDIS_REST_URL: `http://${srh.getHost()}:${srh.getMappedPort(80)}`,
          UPSTASH_REDIS_REST_TOKEN: SRH_TOKEN,
          // Hosted QStash cannot reach the e2e server, so the queue runs in
          // loopback mode and POSTs the wire body to the local flow route.
          WORKFLOW_UPSTASH_QUEUE_MODE: 'loopback',
        },
        teardown: async () => {
          await srh.stop();
          await redis.stop();
          await network.stop();
        },
      };
    },
  });
}
