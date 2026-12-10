/**
 * events.createBatch on the real Cosmos DB emulator, where the transactional
 * batch, the slot-keyed event ids and the in-band count are real.
 */
import { CosmosClient } from '@azure/cosmos';
import type { Container } from '@azure/cosmos';
import type { BatchEventRequest, CreateEventRequest, Event } from '@workflow/world';
import {
  eventIdToSlot,
  RETENTION_ATTRIBUTE,
  RETENTION_ZERO,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_BATCH_ITEMS, MAX_RATE_DECISIONS_PER_BATCH } from '../src/batch.js';
import { createStorage } from '../src/storage.js';

const IS_WINDOWS = process.platform === 'win32';
const DEPLOYMENT = 'create-batch-deployment';

type Operation = { operationType: string; resourceBody?: Record<string, unknown> };
type Storage = ReturnType<typeof createStorage>;

/** Holds the first batch matching `matches` until `release` is called. */
function pauseOn(container: Container, matches: (ops: Operation[]) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let armed = true;
  const items = new Proxy(container.items, {
    get(target, prop, receiver) {
      if (prop !== 'batch') return Reflect.get(target, prop, receiver);
      return async (...args: Parameters<typeof target.batch>) => {
        if (armed && matches(args[0] as unknown as Operation[])) {
          armed = false;
          reached();
          await gate;
        }
        return target.batch(...args);
      };
    },
  });
  const paused = new Proxy(container, {
    get(target, prop, receiver) {
      return prop === 'items' ? items : Reflect.get(target, prop, receiver);
    },
  });
  return { container: paused, release, arrived };
}

describe.skipIf(IS_WINDOWS)('events.createBatch (real Cosmos DB emulator)', () => {
  let emulator: import('@testcontainers/azure-cosmosdb-emulator').StartedAzureCosmosDbEmulatorContainer;
  let client: CosmosClient;
  let runsContainer: Container;
  let hooksContainer: Container;
  let storage: Storage;
  let events: Storage['events'];
  let keySeq = 0;

  function newStorage(runs: Container = runsContainer) {
    return createStorage({
      container: runs,
      hooksByTokenContainer: hooksContainer,
      deploymentId: DEPLOYMENT,
    });
  }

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
    const { database } = await client.databases.createIfNotExists({ id: 'create-batch-db' });
    await Promise.all([
      database.containers.createIfNotExists({
        id: 'workflow_runs',
        partitionKey: { paths: ['/runId'] },
      }),
      database.containers.createIfNotExists({
        id: 'hooks_by_token',
        partitionKey: { paths: ['/token'] },
      }),
    ]);
    runsContainer = database.container('workflow_runs');
    hooksContainer = database.container('hooks_by_token');
    storage = newStorage();
    events = storage.events;
  }, 420_000);

  afterAll(async () => {
    client?.dispose();
    if (emulator) await emulator.stop();
  });

  const createBatch = (
    ...args: Parameters<NonNullable<Storage['events']['createBatch']>>
  ): ReturnType<NonNullable<Storage['events']['createBatch']>> => {
    if (!events.createBatch) throw new Error('Expected createBatch');
    return events.createBatch(...args);
  };

  async function createRun(
    specVersion: number = SPEC_VERSION_RATE_LIMITS,
    attributes?: Record<string, string>,
    target: Storage = storage,
  ) {
    const result = await target.events.create(null, {
      eventType: 'run_created',
      specVersion,
      eventData: {
        deploymentId: DEPLOYMENT,
        workflowName: 'batch',
        input: ['x'],
        ...(attributes && { attributes, allowReservedAttributes: true }),
      },
    });
    if (!result.run) throw new Error('Expected a run');
    await target.events.create(result.run.runId, { eventType: 'run_started' });
    return result.run.runId;
  }

  async function snapshot(runId: string) {
    const snap = (await events.list({ runId })).snapshot;
    if (!snap) throw new Error('Expected a fenced run');
    return snap;
  }

  async function log(runId: string): Promise<Event[]> {
    return (await events.list({ runId, pagination: { sortOrder: 'asc', limit: 1000 } })).data;
  }

  const slot = (event: Event | undefined) => eventIdToSlot(event?.eventId ?? '') ?? Number.NaN;

  const stepCreated = (id: string): BatchEventRequest => ({
    event: {
      eventType: 'step_created',
      correlationId: id,
      eventData: { stepName: 'work', input: [id] },
    },
  });

  const rateCreated = (id: string, key: string): BatchEventRequest => ({
    event: {
      eventType: 'rate_created',
      correlationId: id,
      eventData: { key, limit: 1, periodMs: 20_000, expiresAt: new Date(Date.now() + 60_000) },
    },
  });

  const singleStep = (runId: string, id: string, target: Storage['events'] = events) =>
    target.create(runId, {
      eventType: 'step_created',
      correlationId: id,
      eventData: { stepName: 'work', input: [id] },
    });

  it('commits a block of consecutive slots under 16 racing single writers', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    const items = Array.from({ length: 8 }, (_, i) => stepCreated(`batch-${i}`));
    const singles = Array.from({ length: 16 }, (_, i) => singleStep(runId, `single-${i}`));
    const [batch] = await Promise.all([createBatch(runId, items), ...singles]);

    expect(batch.results.every((r) => r.status === 200)).toBe(true);
    const batchSlots = batch.results.map((r) => slot(r.event));
    for (let i = 1; i < batchSlots.length; i++) {
      expect(batchSlots[i]).toBe(batchSlots[i - 1] + 1);
    }
    const all = await log(runId);
    expect(all.map(slot)).toEqual(Array.from({ length: all.length }, (_, i) => slot(all[0]) + i));
    expect(all).toHaveLength(before.seq + 8 + 16);
    expect(new Set(all.map((e) => e.correlationId)).size).toBe(8 + 16 + 1);
  });

  it('replans and stays consecutive when a writer takes the slot while the batch is held', async () => {
    const held = pauseOn(runsContainer, (ops) =>
      ops.some((op) => op.resourceBody?.correlationId === 'held-0'),
    );
    const heldStorage = newStorage(held.container);
    const runId = await createRun();
    const items = Array.from({ length: 4 }, (_, i) => stepCreated(`held-${i}`));
    const batch = heldStorage.events.createBatch?.(runId, items);
    if (!batch) throw new Error('Expected createBatch');
    await held.arrived;
    await singleStep(runId, 'jumped-in');
    held.release();
    const result = await batch;

    expect(result.results.every((r) => r.status === 200)).toBe(true);
    const slots = result.results.map((r) => slot(r.event));
    expect(slots).toEqual([slots[0], slots[0] + 1, slots[0] + 2, slots[0] + 3]);
    const all = await log(runId);
    expect(all.map((e) => e.correlationId).filter((c) => c?.startsWith('held-'))).toHaveLength(4);
    expect(all.map(slot)).toEqual(Array.from({ length: all.length }, (_, i) => slot(all[0]) + i));
  });

  it('answers each item in order, refusing a middle item and its later same-entity items', async () => {
    const runId = await createRun();
    await singleStep(runId, 'dup');
    const before = await snapshot(runId);
    const result = await createBatch(
      runId,
      [
        stepCreated('first'),
        stepCreated('dup'),
        stepCreated('last'),
        { event: { eventType: 'step_started', correlationId: 'dup' } },
      ] as BatchEventRequest[],
      { inBand: true, expectedSeqInBand: before.seqInBand, eventCount: before.seq },
    );

    expect(result.results.map((r) => r.status)).toEqual([200, 409, 200, 409]);
    expect(result.results[1]).toMatchObject({ error: 'conflict' });
    expect(result.results[3]).toMatchObject({ error: 'batch-earlier-position-failed' });
    expect(result.allocated).toBe(2);
    expect(slot(result.results[2].event)).toBe(slot(result.results[0].event) + 1);
    expect((await snapshot(runId)).seqInBand).toBe(before.seqInBand + 2);
    expect(result.results[0].step).toMatchObject({ stepId: 'first', status: 'pending' });
  });

  it('commits a step_created + step_started pair as one group and returns the started step', async () => {
    const runId = await createRun();
    const result = await createBatch(runId, [
      stepCreated('pair'),
      { event: { eventType: 'step_started', correlationId: 'pair' } },
    ]);
    expect(result.results.map((r) => r.status)).toEqual([200, 200]);
    expect(result.results[1].step).toMatchObject({ stepId: 'pair', status: 'running', attempt: 1 });
    expect(slot(result.results[1].event)).toBe(slot(result.results[0].event) + 1);
  });

  it('refuses a stale fence for the whole block with 412 and writes nothing', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    await expect(
      createBatch(runId, [stepCreated('a'), stepCreated('b')], {
        inBand: true,
        expectedSeqInBand: before.seqInBand + 1,
        eventCount: before.seq,
      }),
    ).rejects.toMatchObject({ name: 'InBandSupersededError', status: 412 });
    expect(await snapshot(runId)).toEqual(before);
  });

  it('reports the slots another writer took below the block', async () => {
    const runId = await createRun();
    const known = await snapshot(runId);
    await singleStep(runId, 'unseen-1');
    await singleStep(runId, 'unseen-2');
    const result = await createBatch(runId, [stepCreated('mine-1'), stepCreated('mine-2')], {
      inBand: true,
      expectedSeqInBand: known.seqInBand,
      eventCount: known.seq,
    });

    expect(result.results.map((r) => r.status)).toEqual([200, 200]);
    expect(result.events?.map((e) => e.correlationId)).toEqual(['unseen-1', 'unseen-2']);
    expect(result.hasMore).toBe(false);
    expect(slot(result.results[0].event)).toBe(known.seq + 3);
  });

  it('commits a batch that ends the run and answers with the finished run', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    const result = await createBatch(
      runId,
      [
        stepCreated('s1'),
        { event: { eventType: 'step_started', correlationId: 's1' } },
        {
          event: {
            eventType: 'step_completed',
            correlationId: 's1',
            eventData: { result: ['done'] },
          },
        },
        { event: { eventType: 'run_completed', eventData: { output: ['out'] } } },
      ] as BatchEventRequest[],
      { inBand: true, expectedSeqInBand: before.seqInBand, eventCount: before.seq },
    );
    expect(result.results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(result.results[3].run).toMatchObject({ status: 'completed', output: ['out'] });
    expect((await storage.runs.get(runId)).status).toBe('completed');
    expect((await storage.steps.get(runId, 's1')).status).toBe('completed');
  });

  it('purges a zero-retention run finished inside a batch', async () => {
    const runId = await createRun(SPEC_VERSION_SINGLE_ORCHESTRATOR, {
      [RETENTION_ATTRIBUTE]: RETENTION_ZERO,
    });
    await createBatch(runId, [
      {
        event: {
          eventType: 'step_created',
          correlationId: 'step-p',
          eventData: { stepName: 'work', input: ['secret-input'] },
        },
      },
      { event: { eventType: 'run_completed', eventData: { output: ['gone'] } } },
    ] as BatchEventRequest[]);
    const stored = await storage.runs.get(runId);
    expect(stored.status).toBe('completed');
    expect(stored.output).toBeUndefined();
    expect((await storage.steps.get(runId, 'step-p')).input).toBeUndefined();
    expect(JSON.stringify(await log(runId))).not.toMatch(/gone|secret/);
  });

  it('completes a wait late on a finished run, inside a batch', async () => {
    const runId = await createRun();
    const fence = await snapshot(runId);
    await events.create(
      runId,
      { eventType: 'wait_created', correlationId: 'w', eventData: { resumeAt: new Date() } },
      { inBand: true, expectedSeqInBand: fence.seqInBand },
    );
    await events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
    const after = await snapshot(runId);
    const result = await createBatch(
      runId,
      [{ event: { eventType: 'wait_completed', correlationId: 'w' } }],
      { inBand: true, expectedSeqInBand: after.seqInBand, eventCount: after.seq },
    );
    expect(result.results[0].status).toBe(200);
    const again = await snapshot(runId);
    const duplicate = await createBatch(
      runId,
      [{ event: { eventType: 'wait_completed', correlationId: 'w' } }],
      { inBand: true, expectedSeqInBand: again.seqInBand, eventCount: again.seq },
    );
    expect(duplicate.results[0]).toMatchObject({ status: 409, error: 'conflict' });
    expect(duplicate.allocated).toBe(0);
  });

  it('decides trailing rate events in order and defers past the decision budget', async () => {
    const runId = await createRun();
    const key = `key-${(keySeq += 1)}`;
    const before = await snapshot(runId);
    const rates = Array.from({ length: MAX_RATE_DECISIONS_PER_BATCH + 2 }, (_, i) =>
      rateCreated(`r${i}`, i < 2 ? key : `${key}-${i}`),
    );
    const result = await createBatch(runId, [stepCreated('before-rates'), ...rates], {
      inBand: true,
      expectedSeqInBand: before.seqInBand,
      eventCount: before.seq,
    });

    expect(result.results[0].status).toBe(200);
    expect(result.results[1].event?.eventType).toBe('rate_acquired');
    // The second call on the same key is deferred, not refused.
    expect(result.results[2].status).toBe(200);
    expect(result.results[2].event?.eventType).toBe('rate_created');
    const deferred = result.results.slice(1 + MAX_RATE_DECISIONS_PER_BATCH);
    expect(deferred).toHaveLength(2);
    for (const item of deferred) {
      expect(item).toMatchObject({ status: 503, error: 'rate-batch-deferred' });
    }
    expect(result.allocated).toBe(1 + MAX_RATE_DECISIONS_PER_BATCH);
    expect((await snapshot(runId)).seqInBand).toBe(before.seqInBand + result.allocated!);
  });

  it('refuses a rate event that is not at the end of the batch', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    await expect(
      createBatch(runId, [rateCreated('r', 'k'), stepCreated('late')], {
        inBand: true,
        expectedSeqInBand: before.seqInBand,
        eventCount: before.seq,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('answers a retried in-band batch with 412 and a retried plain batch with 409s', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    const items = [stepCreated('lost-1'), stepCreated('lost-2')];
    const params = {
      inBand: true,
      expectedSeqInBand: before.seqInBand,
      eventCount: before.seq,
    };
    const first = await createBatch(runId, items, params);
    expect(first.results.map((r) => r.status)).toEqual([200, 200]);
    const committed = await log(runId);

    await expect(createBatch(runId, items, params)).rejects.toMatchObject({ status: 412 });
    const replay = await createBatch(runId, items);
    expect(replay.results.map((r) => r.status)).toEqual([409, 409]);
    expect(await log(runId)).toEqual(committed);
  });

  it('refuses a batch that one atomic batch cannot hold, loudly and without writing', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    // Each born-running pair is a step document and two events: 3 operations.
    const pairs = Array.from({ length: 40 }, (_, i) => [
      stepCreated(`wide-${i}`),
      { event: { eventType: 'step_started', correlationId: `wide-${i}` } } as BatchEventRequest,
    ]).flat();
    await expect(createBatch(runId, pairs)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('never split'),
    });
    const bulky = Array.from({ length: 3 }, (_, i) => ({
      event: {
        eventType: 'step_created',
        correlationId: `bulky-${i}`,
        eventData: { stepName: 'work', input: ['x'.repeat(900_000)] },
      },
    })) as BatchEventRequest[];
    await expect(createBatch(runId, bulky)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('never split'),
    });
    expect(await snapshot(runId)).toEqual(before);
  });

  it('refuses an oversized batch and the event types a batch cannot carry', async () => {
    const runId = await createRun();
    const big = Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => stepCreated(`big-${i}`));
    await expect(createBatch(runId, big)).rejects.toMatchObject({ status: 400 });
    for (const event of [
      { eventType: 'hook_created', correlationId: 'h', eventData: { token: 't' } },
      { eventType: 'attr_set', eventData: { changes: [] } },
      { eventType: 'hook_received', correlationId: 'h', eventData: { token: 't' } },
    ]) {
      await expect(
        createBatch(runId, [{ event: event as unknown as CreateEventRequest }]),
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(
      createBatch(runId, [stepCreated('twice'), stepCreated('twice')]),
    ).rejects.toMatchObject({ status: 400 });
    expect((await log(runId)).some((e) => e.correlationId?.startsWith('big-'))).toBe(false);
  });
});
