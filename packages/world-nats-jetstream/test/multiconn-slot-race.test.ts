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
import { EntityConflictError, HookNotFoundError, RunExpiredError } from '@workflow/errors';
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

  it('racing hook_received against run_completed never lands a delivery behind the terminal event', async () => {
    for (let i = 0; i < 10; i++) {
      const created = await worldA.events.create(null, {
        eventType: 'run_created',
        eventData: { deploymentId: 'test-deployment', workflowName: 'mc-hook-race', input: [] },
      });
      const runId = created.run!.runId;
      await worldA.events.create(runId, { eventType: 'run_started' });
      const hookId = `mc-hook-${i}`;
      await worldA.events.create(runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token: `mc-token-${i}` },
      });

      const [receivedResult, completedResult] = await Promise.allSettled([
        worldA.events.create(runId, {
          eventType: 'hook_received',
          correlationId: hookId,
          eventData: { payload: [] },
        }),
        worldB.events.create(runId, { eventType: 'run_completed', eventData: { output: [] } }),
      ]);
      expect(completedResult.status).toBe('fulfilled');

      const log = await worldA.events.list({
        runId,
        pagination: { sortOrder: 'asc', limit: 100 },
      });
      const completedEvent = log.data.find((e) => e.eventType === 'run_completed');
      if (!completedEvent) throw new Error(`iteration ${i}: run_completed missing from log`);
      const completedSlot = eventIdToSlot(completedEvent.eventId);
      const receivedEvents = log.data.filter((e) => e.eventType === 'hook_received');

      if (receivedResult.status === 'fulfilled') {
        const receivedEvent = receivedResult.value.event;
        if (!receivedEvent) throw new Error(`iteration ${i}: delivery carried no event`);
        const receivedSlot = eventIdToSlot(receivedEvent.eventId);
        expect(
          receivedSlot,
          `iteration ${i}: hook_received landed after the terminal event`,
        ).toBeLessThan(completedSlot ?? Number.NEGATIVE_INFINITY);
        expect(receivedEvents).toHaveLength(1);
      } else {
        const err = receivedResult.reason as Error;
        expect(
          RunExpiredError.is(err) || HookNotFoundError.is(err),
          `iteration ${i}: unexpected rejection ${String(err)}`,
        ).toBe(true);
        expect(receivedEvents, `iteration ${i}: refused delivery left an event row`).toHaveLength(
          0,
        );
      }
    }
  }, 120_000);

  it.each([8, 9])(
    'racing a spec %i wait completion never lands it behind the terminal event',
    async (specVersion) => {
      const params = specVersion === 9 ? { inBand: true, expectedSeqInBand: 1 } : undefined;
      // Deterministic arm: delivery on an already-terminal run is refused.
      {
        const created = await worldA.events.create(null, {
          eventType: 'run_created',
          specVersion,
          eventData: { deploymentId: 'test-deployment', workflowName: 'mc-wait-post', input: [] },
        });
        const runId = created.run!.runId;
        await worldA.events.create(runId, { eventType: 'run_started' });
        await worldA.events.create(runId, {
          eventType: 'wait_created',
          correlationId: 'mc-wait-post',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        });
        await worldA.events.create(runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        });
        await expect(
          worldB.events.create(
            runId,
            {
              eventType: 'wait_completed',
              correlationId: 'mc-wait-post',
              eventData: {},
            },
            params,
          ),
          // EntityConflictError, not RunExpiredError: core's wakeUpRun folds any
          // other refusal into an AggregateError for the caller.
        ).rejects.toSatisfy((err) => EntityConflictError.is(err));
        const log = await worldA.events.list({
          runId,
          pagination: { sortOrder: 'asc', limit: 100 },
        });
        expect(log.data.filter((e) => e.eventType === 'wait_completed')).toHaveLength(0);
      }

      for (let i = 0; i < 10; i++) {
        const created = await worldA.events.create(null, {
          eventType: 'run_created',
          specVersion,
          eventData: { deploymentId: 'test-deployment', workflowName: 'mc-wait-race', input: [] },
        });
        const runId = created.run!.runId;
        await worldA.events.create(runId, { eventType: 'run_started' });
        const waitId = `mc-wait-${i}`;
        await worldA.events.create(runId, {
          eventType: 'wait_created',
          correlationId: waitId,
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        });

        const [waitResult, completedResult] = await Promise.allSettled([
          worldA.events.create(
            runId,
            {
              eventType: 'wait_completed',
              correlationId: waitId,
              eventData: {},
            },
            params,
          ),
          worldB.events.create(runId, { eventType: 'run_completed', eventData: { output: [] } }),
        ]);
        expect(completedResult.status).toBe('fulfilled');

        const log = await worldA.events.list({
          runId,
          pagination: { sortOrder: 'asc', limit: 100 },
        });
        const completedEvent = log.data.find((e) => e.eventType === 'run_completed');
        if (!completedEvent) throw new Error(`iteration ${i}: run_completed missing from log`);
        const completedSlot = eventIdToSlot(completedEvent.eventId);
        const waitEvents = log.data.filter((e) => e.eventType === 'wait_completed');

        if (waitResult.status === 'fulfilled') {
          const waitEvent = waitResult.value.event;
          if (!waitEvent) throw new Error(`iteration ${i}: completion carried no event`);
          const waitSlot = eventIdToSlot(waitEvent.eventId);
          expect(
            waitSlot,
            `iteration ${i}: wait_completed landed after the terminal event`,
          ).toBeLessThan(completedSlot ?? Number.NEGATIVE_INFINITY);
          expect(waitEvents).toHaveLength(1);
        } else {
          const err = waitResult.reason as Error;
          expect(
            EntityConflictError.is(err),
            `iteration ${i}: unexpected rejection ${String(err)}`,
          ).toBe(true);
          expect(waitEvents, `iteration ${i}: refused completion left an event row`).toHaveLength(
            0,
          );
        }
      }
    },
    120_000,
  );
});
