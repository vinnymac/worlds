import path from 'node:path';
import { FirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { test } from 'vitest';
import { FIRESTORE_EMULATOR_IMAGE } from '../../packages/world-firestore-tasks/test/emulator-image.js';
import { REPO_ROOT } from './harness.js';
import { defineE2eSuite } from './suite.js';

// Skip on Windows since the suite relies on a docker container.
if (process.platform === 'win32') {
  test.skip('skipped on Windows since it relies on a docker container', () => {});
} else {
  defineE2eSuite({
    world: '@fantasticfour/world-firestore-tasks',
    entry: path.join(REPO_ROOT, 'packages/world-firestore-tasks/dist/index.js'),
    boot: async () => {
      const container = await new FirestoreEmulatorContainer(FIRESTORE_EMULATOR_IMAGE).start();
      return {
        // No CLOUD_TASKS_* vars: the queue runs its embedded scheduler and
        // dispatches to the local flow route, as in the conformance spec.
        env: {
          FIRESTORE_EMULATOR_HOST: container.getEmulatorEndpoint(),
          FIRESTORE_PROJECT_ID: 'test-project',
        },
        teardown: async () => {
          await container.stop();
        },
      };
    },
  });
}
