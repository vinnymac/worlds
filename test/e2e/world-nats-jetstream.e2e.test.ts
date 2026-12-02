import path from 'node:path';
import { GenericContainer, Wait } from 'testcontainers';
import { test } from 'vitest';
import { REPO_ROOT } from './harness.js';
import { defineE2eSuite } from './suite.js';

// Skip on Windows since the suite relies on docker containers.
if (process.platform === 'win32') {
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  defineE2eSuite({
    world: '@fantasticfour/world-nats-jetstream',
    entry: path.join(REPO_ROOT, 'packages/world-nats-jetstream/dist/index.js'),
    boot: async () => {
      const container = await new GenericContainer('nats:2.10-alpine')
        .withCommand(['-js', '-m', '8222'])
        .withExposedPorts(4222, 8222)
        .withWaitStrategy(Wait.forLogMessage('Server is ready'))
        .start();
      const natsUrl = `nats://${container.getHost()}:${container.getMappedPort(4222)}`;
      return {
        env: { WORKFLOW_NATS_URL: natsUrl, NATS_URL: natsUrl },
        teardown: async () => {
          await container.stop();
        },
      };
    },
  });
}
