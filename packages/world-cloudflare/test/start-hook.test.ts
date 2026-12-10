import { atomicStartHookConformance } from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { ulid } from 'ulid';
import { vi } from 'vitest';
import { createWorld } from '../src/index.js';
import { createMockEnv } from '../src/test-mocks.js';

const env = createMockEnv();
const world = createWorld({ env });
// The accepted-without-a-run fixture is skipped because admission commits the run row.
atomicStartHookConformance({
  name: 'Cloudflare',
  storage: () => world,
  capabilities: () => world.capabilities,
  newRunId: () => 'wrun_' + ulid(),
  secondEvents: () => createWorld({ env }).events,
  advanceClock(ms) {
    if (!ms) vi.useRealTimers();
    else {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + ms);
    }
  },
  retentionReadsAdvanceClock: true,
  async stageUnacknowledgedClaim(runId, token) {
    const stub = env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(runId));
    const apply = vi
      .spyOn(stub, 'applyEvent')
      .mockRejectedValueOnce(new Error('interrupted before admission'));
    try {
      await world.events
        .create(runId, {
          eventType: 'run_created',
          eventData: { workflowName: 'fault', deploymentId: 'd', input: [], startHook: { token } },
        })
        .then(
          () => {
            throw new Error('Expected interruption');
          },
          (err) => {
            if (!(err instanceof Error) || err.message !== 'interrupted before admission')
              throw err;
          },
        );
    } finally {
      apply.mockRestore();
    }
  },
});
