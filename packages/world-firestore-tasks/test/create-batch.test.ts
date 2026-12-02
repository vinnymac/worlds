/** events.createBatch on the Firestore emulator. */
import { Firestore } from '@google-cloud/firestore';
import type { StartedFirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { FirestoreEmulatorContainer } from '@testcontainers/gcloud';
import type { BatchEventRequest, CreateEventRequest, Event } from '@workflow/world';
import {
  eventIdToSlot,
  RETENTION_ATTRIBUTE,
  RETENTION_ZERO,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it, test } from 'vitest';
import { MAX_BATCH_ITEMS, MAX_RATE_DECISIONS_PER_BATCH } from '../src/batch.js';
import { createStorage } from '../src/storage.js';
import { FIRESTORE_EMULATOR_IMAGE } from './emulator-image.js';

describe('events.createBatch (Firestore integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedFirestoreEmulatorContainer;
  let firestore: Firestore;
  let events: ReturnType<typeof createStorage>['events'];
  let storage: ReturnType<typeof createStorage>;
  let keySeq = 0;

  beforeAll(async () => {
    container = await new FirestoreEmulatorContainer(FIRESTORE_EMULATOR_IMAGE).start();
    firestore = new Firestore({
      projectId: 'create-batch',
      host: container.getEmulatorEndpoint(),
      ssl: false,
      customHeaders: { Authorization: 'Bearer owner' },
    });
    firestore.settings({ ignoreUndefinedProperties: true });
    storage = createStorage({ firestore, deploymentId: 'batch' });
    events = storage.events;
  }, 120_000);

  afterAll(async () => {
    await firestore.terminate();
    if (container) await container.stop();
  });

  const createBatch = (...args: Parameters<NonNullable<typeof events.createBatch>>) => {
    if (!events.createBatch) throw new Error('Expected createBatch');
    return events.createBatch(...args);
  };

  async function createRun(
    specVersion = SPEC_VERSION_RATE_LIMITS,
    attributes?: Record<string, string>,
  ) {
    const result = await events.create(null, {
      eventType: 'run_created',
      specVersion,
      eventData: {
        deploymentId: 'batch',
        workflowName: 'batch',
        input: ['x'],
        ...(attributes && { attributes, allowReservedAttributes: true }),
      },
    });
    if (!result.run) throw new Error('Expected a run');
    await events.create(result.run.runId, { eventType: 'run_started' });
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

  it('commits a block of consecutive slots under 16 racing single writers', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    const items = Array.from({ length: 8 }, (_, i) => stepCreated(`batch-${i}`));
    const singles = Array.from({ length: 16 }, (_, i) =>
      events.create(runId, {
        eventType: 'step_created',
        correlationId: `single-${i}`,
        eventData: { stepName: 'work', input: [i] },
      }),
    );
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

  it('answers each item in order, refusing a middle item and its later same-entity items', async () => {
    const runId = await createRun();
    await events.create(runId, {
      eventType: 'step_created',
      correlationId: 'dup',
      eventData: { stepName: 'work', input: [] },
    });
    const before = await snapshot(runId);
    const result = await createBatch(
      runId,
      [
        stepCreated('first'),
        stepCreated('dup'),
        stepCreated('last'),
        {
          event: { eventType: 'step_started', correlationId: 'dup' },
        },
      ].map((item) => item as BatchEventRequest),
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
    // Two events the in-band writer has not seen, outside its fence count.
    await events.create(runId, {
      eventType: 'step_created',
      correlationId: 'unseen-1',
      eventData: { stepName: 'work', input: [] },
    });
    await events.create(runId, {
      eventType: 'step_created',
      correlationId: 'unseen-2',
      eventData: { stepName: 'work', input: [] },
    });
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
        } as BatchEventRequest,
        {
          event: { eventType: 'run_completed', eventData: { output: ['out'] } },
        } as BatchEventRequest,
      ],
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
