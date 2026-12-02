import { createWorld as createCloudflareWorld } from '../src/index.js';
import { createMockEnv } from '../src/test-mocks.js';

export function createWorld() {
  return createCloudflareWorld({ env: createMockEnv() });
}
