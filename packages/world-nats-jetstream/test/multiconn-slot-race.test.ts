/**
 * True multi-connection slot race.
 *
 * The rest of the suite races events.create through one world instance
 * (a single NATS connection, where requests pipeline over one socket).
 * This races two independent world instances (two TCP connections) with
 * interleaved appends for the same run, half of them carrying a
 * deliberately stale eventCount, then checks the v5 density and
 * uniqueness rules: slots 1..N with no holes and no duplicates.
 */
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { eventIdToSlot } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it, test } from 'vitest';
import { createWorld } from '../src/index.js';

describe('Multi-connection slot allocation race', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedTestContainer;
  let worldA: ReturnType<typeof createWorld>;
  let worldB: ReturnType<typeof createWorld>;

  beforeAll(async () => {
    container = await new GenericContainer('nats:2.10-alpine')
      .withExposedPorts(4222)
      .withCommand(['-js'])
      .start();
    const natsUrl = `${container.getHost()}:${container.getMappedPort(4222)}`;
    worldA = createWorld({ nats: natsUrl, keyPrefix: 'mc_' });
    worldB = createWorld({ nats: natsUrl, keyPrefix: 'mc_' });
    await worldA.start();
    await worldB.start();
  }, 120_000);

  afterAll(async () => {
    await worldA?.close();
    await worldB?.close();
    await container?.stop();
  });

  it('two connections racing 24 appends leave a dense, duplicate-free log', async () => {
    const created = await worldA.events.create(null, {
      eventType: 'run_created',
      eventData: { deploymentId: 'test-deployment', workflowName: 'mc-race', input: [] },
    });
    const runId = created.run!.runId;
    await worldA.events.create(runId, { eventType: 'run_started' });

    const results = await Promise.allSettled(
      Array.from({ length: 24 }, (_, i) => {
        const w = i % 2 === 0 ? worldA : worldB;
        return w.events.create(
          runId,
          {
            eventType: 'step_created',
            correlationId: `mc-step-${i}`,
            eventData: { stepName: 'test-step', input: [i] },
          },
          i % 3 === 0 ? { eventCount: 2 } : undefined,
        );
      }),
    );
    const failures = results.filter((r) => r.status === 'rejected');
    expect(failures).toHaveLength(0);

    const events = await worldA.events.list({
      runId,
      pagination: { sortOrder: 'asc', limit: 100 },
    });
    const slots = events.data.map((e) => eventIdToSlot(e.eventId));
    // run_created + run_started + 24 step_created, dense from 1, no dupes.
    expect(slots).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));
  }, 60_000);
});
