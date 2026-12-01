/**
 * Real-emulator contention tests. storage.test.ts races only an in-memory
 * mock, so these probe slot allocation, entity+event atomicity, duplicate
 * arbitration, and bump-and-report against the actual Cosmos SDK.
 */
import { CosmosClient } from '@azure/cosmos';
import type { Container } from '@azure/cosmos';
import { describeStorageContract } from '@fantasticfour/testing';
import { EntityConflictError, HookNotFoundError, RunExpiredError } from '@workflow/errors';
import { eventIdToSlot, slotToEventId } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStorage } from '../src/storage.js';
import { createStreamer } from '../src/streamer.js';

const IS_WINDOWS = process.platform === 'win32';

describe.skipIf(IS_WINDOWS)('Contention (real Cosmos DB emulator)', () => {
  let emulator: import('@testcontainers/azure-cosmosdb-emulator').StartedAzureCosmosDbEmulatorContainer;
  let client: CosmosClient;
  let storage: ReturnType<typeof createStorage>;
  let streamer: ReturnType<typeof createStreamer>;
  let runsContainer: Container;

  beforeAll(async () => {
    const { AzureCosmosDbEmulatorContainer } =
      await import('@testcontainers/azure-cosmosdb-emulator');
    emulator = await new AzureCosmosDbEmulatorContainer(
      'mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview',
    ).start();

    client = new CosmosClient({
      endpoint: emulator.getEndpoint(),
      key: emulator.getKey(),
      connectionPolicy: { requestTimeout: 30000 },
      ...(emulator.getEndpoint().startsWith('http://') && { allowInsecureConnection: true }),
    });
    const { database } = await client.databases.createIfNotExists({ id: 'audit-db' });
    await Promise.all([
      database.containers.createIfNotExists({
        id: 'workflow_runs',
        partitionKey: { paths: ['/runId'] },
      }),
      database.containers.createIfNotExists({
        id: 'hooks_by_token',
        partitionKey: { paths: ['/token'] },
      }),
      database.containers.createIfNotExists({
        id: 'workflow_streams',
        partitionKey: { paths: ['/streamId'] },
      }),
    ]);
    runsContainer = database.container('workflow_runs');
    storage = createStorage({
      container: runsContainer,
      hooksByTokenContainer: database.container('hooks_by_token'),
      deploymentId: 'audit-deployment',
    });
    streamer = createStreamer({ streamsContainer: database.container('workflow_streams') });
  }, 420_000);

  afterAll(async () => {
    client?.dispose();
    if (emulator) await emulator.stop();
  });

  describeStorageContract(() => storage);

  async function createRun(workflowName: string) {
    const result = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: { deploymentId: 'audit-deployment', workflowName, input: [] },
    });
    if (!result.run) throw new Error('run not created');
    return result.run;
  }

  async function listSlots(runId: string): Promise<number[]> {
    const page = await storage.events.list({
      runId,
      pagination: { sortOrder: 'asc', limit: 200 },
    });
    return page.data.map((e) => eventIdToSlot(e.eventId) as number);
  }

  it('12 concurrent entity-bearing creates land on dense slots with every entity committed', async () => {
    const run = await createRun('audit-fanout');
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        storage.events.create(run.runId, {
          eventType: 'wait_created',
          correlationId: `audit-wait-${i}`,
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        }),
      ),
    );

    const slots = results.map((r) => eventIdToSlot(r.event!.eventId)!).sort((a, b) => a - b);
    expect(slots).toEqual(Array.from({ length: 12 }, (_, i) => i + 2));

    // Log is dense from 1 and every wait entity committed with its event.
    expect(await listSlots(run.runId)).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
    for (let i = 0; i < 12; i++) {
      const { resource } = await runsContainer
        .item(`wait:${run.runId}:audit-wait-${i}`, run.runId)
        .read();
      expect(resource, `wait doc audit-wait-${i} missing`).toBeDefined();
    }
  }, 120_000);

  it('concurrent duplicate wait_created: one winner, EntityConflictError losers, no orphan slots', async () => {
    const run = await createRun('audit-dup-wait');
    const settled = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        storage.events.create(run.runId, {
          eventType: 'wait_created',
          correlationId: 'audit-dup',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        }),
      ),
    );
    const winners = settled.filter((s) => s.status === 'fulfilled');
    const losers = settled.filter((s) => s.status === 'rejected') as PromiseRejectedResult[];
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(7);
    for (const l of losers) {
      expect(l.reason, String(l.reason)).toBeInstanceOf(EntityConflictError);
    }
    // A loser's slot-race retry must not have leaked an event: exactly
    // run_created (1) + one wait_created (2).
    expect(await listSlots(run.runId)).toEqual([1, 2]);
  }, 120_000);

  it('concurrent duplicate run_created: one winner, no duplicate creation events', async () => {
    const runId = `wrun_audit${Date.now()}`;
    const settled = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        storage.events.create(runId, {
          eventType: 'run_created',
          eventData: { deploymentId: 'audit-deployment', workflowName: 'audit-dup-run', input: [] },
        }),
      ),
    );
    const winners = settled.filter((s) => s.status === 'fulfilled');
    const losers = settled.filter((s) => s.status === 'rejected') as PromiseRejectedResult[];
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(3);
    for (const l of losers) {
      expect(l.reason, String(l.reason)).toBeInstanceOf(EntityConflictError);
    }
    expect(await listSlots(runId)).toEqual([1]);
  }, 120_000);

  it('bump-and-report on the real store returns the full skipped span', async () => {
    const run = await createRun('audit-bump');
    await storage.events.create(run.runId, { eventType: 'run_started' });
    await storage.events.create(run.runId, {
      eventType: 'wait_created',
      correlationId: 'audit-bump-seed',
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    });
    // Log holds slots 1..3; a writer whose snapshot held 1 expects slot 2.
    const result = await storage.events.create(
      run.runId,
      {
        eventType: 'wait_created',
        correlationId: 'audit-bump-write',
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      },
      { eventCount: 1 },
    );
    expect(result.event?.eventId).toBe(slotToEventId(4));
    expect(result.events?.map((e) => e.eventId)).toEqual([slotToEventId(2), slotToEventId(3)]);
    expect(result.hasMore).toBe(false);
  }, 120_000);

  it('racing hook_received against run_completed never lands a delivery behind the terminal event', async () => {
    for (let i = 0; i < 10; i++) {
      const run = await createRun(`audit-hook-race-${i}`);
      await storage.events.create(run.runId, { eventType: 'run_started' });
      const hookId = `audit-race-hook-${i}`;
      await storage.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token: `audit-race-token-${i}` },
      });

      const [receivedResult, completedResult] = await Promise.allSettled([
        storage.events.create(run.runId, {
          eventType: 'hook_received',
          correlationId: hookId,
          eventData: { payload: [] },
        }),
        storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        }),
      ]);
      expect(completedResult.status).toBe('fulfilled');

      const page = await storage.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc', limit: 100 },
      });
      const completedEvent = page.data.find((e) => e.eventType === 'run_completed');
      if (!completedEvent) throw new Error(`iteration ${i}: run_completed missing from log`);
      const completedSlot = eventIdToSlot(completedEvent.eventId);
      const receivedEvents = page.data.filter((e) => e.eventType === 'hook_received');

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
  }, 240_000);

  it('racing wait_completed against run_completed never lands a completion behind the terminal event', async () => {
    for (let i = 0; i < 10; i++) {
      const run = await createRun(`audit-wait-race-${i}`);
      await storage.events.create(run.runId, { eventType: 'run_started' });
      const waitId = `audit-race-wait-${i}`;
      await storage.events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: waitId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });

      const [waitResult, completedResult] = await Promise.allSettled([
        storage.events.create(run.runId, {
          eventType: 'wait_completed',
          correlationId: waitId,
        }),
        storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        }),
      ]);
      expect(completedResult.status).toBe('fulfilled');

      const page = await storage.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc', limit: 100 },
      });
      const completedEvent = page.data.find((e) => e.eventType === 'run_completed');
      if (!completedEvent) throw new Error(`iteration ${i}: run_completed missing from log`);
      const completedSlot = eventIdToSlot(completedEvent.eventId);
      const waitEvents = page.data.filter((e) => e.eventType === 'wait_completed');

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
        // EntityConflictError, not RunExpiredError: core's wakeUpRun folds any
        // other refusal into an AggregateError for the caller.
        expect(
          EntityConflictError.is(err),
          `iteration ${i}: unexpected rejection ${String(err)}`,
        ).toBe(true);
        expect(waitEvents, `iteration ${i}: refused completion left an event row`).toHaveLength(0);
      }
    }
  }, 240_000);

  it('streams are name-keyed across runs, matching upstream world-local', async () => {
    // Streams are name-keyed to match @workflow/world-local; core derives
    // run-unique names (strm_{runId}_...), so direct World-API consumers
    // must not share stream names across runs.
    const name = 'strm_audit_shared';
    await streamer.streams.write('wrun_audit_A', name, 'from-A');
    await streamer.streams.write('wrun_audit_B', name, 'from-B');
    await streamer.streams.close('wrun_audit_B', name);

    const res = await streamer.streams.getChunks('wrun_audit_A', name);
    const payloads = res.data.map((c) => Buffer.from(c.data).toString());
    expect(payloads).toEqual(['from-A', 'from-B']);
  }, 120_000);
});
