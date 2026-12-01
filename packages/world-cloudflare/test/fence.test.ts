import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import { createWorld } from '../src/index.js';
import { createMockEnv } from '../src/test-mocks.js';

const env = createMockEnv();
const world = createWorld({ env });
inBandFenceConformance({
  name: 'Cloudflare',
  events: () => world.events,
  capabilities: () => world.capabilities,
  newRunId: () => null,
  atRunCreation: 1,
  secondEvents: () => createWorld({ env }).events,
});
