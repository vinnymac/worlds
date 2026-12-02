import path from 'node:path';
import { AzureCosmosDbEmulatorContainer } from '@testcontainers/azure-cosmosdb-emulator';
import { test } from 'vitest';
import { REPO_ROOT } from './harness.js';
import { defineE2eSuite } from './suite.js';

// Skip on Windows since the suite relies on a docker container.
if (process.platform === 'win32') {
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  defineE2eSuite({
    world: '@fantasticfour/world-azure',
    entry: path.join(REPO_ROOT, 'packages/world-azure/dist/index.js'),
    // Matches the conformance spec's emulator budget.
    bootTimeoutMs: 420_000,
    boot: async () => {
      // Cosmos DB Linux emulator: ~2GB image, minutes to become ready.
      const container = await new AzureCosmosDbEmulatorContainer(
        'mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview',
      ).start();
      return {
        // No SERVICE_BUS_CONNECTION_STRING: the queue stays embedded and
        // dispatches to the local flow route, as in the conformance spec.
        env: {
          COSMOS_ENDPOINT: container.getEndpoint(),
          COSMOS_KEY: container.getKey(),
          COSMOS_DATABASE: 'workflow-e2e',
        },
        teardown: async () => {
          await container.stop();
        },
      };
    },
  });
}
