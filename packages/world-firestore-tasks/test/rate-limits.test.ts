/** Spec 10 rate limits on the Firestore emulator. */
import { Firestore } from '@google-cloud/firestore';
import type { StartedFirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { FirestoreEmulatorContainer } from '@testcontainers/gcloud';
import type { Event } from '@workflow/world';
import {
  eventIdToSlot,
  MAX_RATE_WAIT_MS,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { afterAll, afterEach, beforeAll, describe, expect, it, test, vi } from 'vitest';
import { createStorage } from '../src/storage.js';
import { FIRESTORE_EMULATOR_IMAGE } from './emulator-image.js';

describe('rateLimits (Firestore integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedFirestoreEmulatorContainer;
  let firestore: Firestore;
  let events: ReturnType<typeof createStorage>['events'];
  let keySeq = 0;

  beforeAll(async () => {
    container = await new FirestoreEmulatorContainer(FIRESTORE_EMULATOR_IMAGE).start();
    firestore = new Firestore({
      projectId: 'rate-limits',
      host: container.getEmulatorEndpoint(),
      ssl: false,
      customHeaders: { Authorization: 'Bearer owner' },
    });
    firestore.settings({ ignoreUndefinedProperties: true });
    events = createStorage({ firestore, deploymentId: 'rate' }).events;
  }, 120_000);

  afterAll(async () => {
    await firestore.terminate();
    if (container) await container.stop();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const newKey = () => `key-${(keySeq += 1)}`;

  async function createRun(specVersion = SPEC_VERSION_RATE_LIMITS, target = events) {
    const result = await target.create(null, {
      eventType: 'run_created',
      specVersion,
      eventData: { deploymentId: 'rate', workflowName: 'rate', input: ['x'] },
    });
    if (!result.run) throw new Error('Expected a run');
    return result.run.runId;
  }

  async function seqInBand(runId: string, target = events): Promise<number> {
    const seq = (await target.list({ runId })).snapshot?.seqInBand;
    if (seq === undefined) throw new Error('Expected a fenced run');
    return seq;
  }

  function rateCreated(
    correlationId: string,
    key: string,
    options: { limit?: number; periodMs?: number; expiresAt?: Date; burst?: number } = {},
  ) {
    const {
      limit = 1,
      periodMs = 20_000,
      expiresAt = new Date(Date.now() + 60_000),
      burst,
    } = options;
    return {
      eventType: 'rate_created' as const,
      correlationId,
      eventData: { key, limit, periodMs, expiresAt, ...(burst !== undefined ? { burst } : {}) },
    };
  }

  async function take(
    runId: string,
    request: ReturnType<typeof rateCreated>,
    target = events,
  ): Promise<Event> {
    const result = await target.create(runId, request, {
      inBand: true,
      expectedSeqInBand: await seqInBand(runId, target),
    });
    if (!result.event) throw new Error('Expected an event');
    return result.event;
  }

  function wakeFor(deferred: Event) {
    if (deferred.eventType !== 'rate_created' || deferred.correlationId === undefined) {
      throw new Error('Expected a deferred reservation');
    }
    const slot = eventIdToSlot(deferred.eventId);
    if (slot === null) throw new Error('Expected a slot event id');
    return {
      eventType: 'rate_acquired' as const,
      correlationId: deferred.correlationId,
      eventData: { createdSlot: slot },
    };
  }

  it('admits one call per interval, defers the next, and wakes it at its slot', async () => {
    const runId = await createRun();
    const key = newKey();
    const first = await take(runId, rateCreated('a', key));
    expect(first.eventType).toBe('rate_acquired');
    const second = await take(runId, rateCreated('b', key));
    if (second.eventType !== 'rate_created' || !second.eventData.acquireAt) {
      throw new Error('Expected a deferred reservation');
    }
    const wake = wakeFor(second);

    await expect(
      events.create(runId, wake, { inBand: true, expectedSeqInBand: await seqInBand(runId) }),
    ).rejects.toMatchObject({ name: 'TooEarlyError', retryAfter: expect.any(Number) });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(second.eventData.acquireAt);
    const settled = await events.create(runId, wake, {
      inBand: true,
      expectedSeqInBand: await seqInBand(runId),
    });
    expect(settled.event).toMatchObject({
      eventType: 'rate_acquired',
      eventData: { acquireAt: second.eventData.acquireAt },
    });

    await expect(
      events.create(runId, wake, { inBand: true, expectedSeqInBand: await seqInBand(runId) }),
    ).rejects.toMatchObject({ name: 'EntityConflictError' });
  });

  it('never over-admits a key under concurrent callers', async () => {
    const key = newKey();
    const runs = await Promise.all(Array.from({ length: 8 }, () => createRun()));
    const taken = await Promise.all(
      runs.map((runId, index) =>
        take(runId, rateCreated(`c${index}`, key, { expiresAt: new Date(Date.now() + 3_600_000) })),
      ),
    );
    expect(taken.filter((event) => event.eventType === 'rate_acquired')).toHaveLength(1);
    const slots = taken
      .flatMap((event) => (event.eventType === 'rate_created' ? [event.eventData.acquireAt] : []))
      .map((at) => at?.getTime());
    expect(new Set(slots).size).toBe(7);
    const sorted = [...slots].sort((a, b) => (a ?? 0) - (b ?? 0));
    for (let i = 1; i < sorted.length; i++) {
      expect((sorted[i] ?? 0) - (sorted[i - 1] ?? 0)).toBeGreaterThanOrEqual(19_999);
    }
  });

  it('honors burst on an idle key', async () => {
    const runId = await createRun();
    const key = newKey();
    const kinds: string[] = [];
    for (let i = 0; i < 3; i++) {
      kinds.push((await take(runId, rateCreated(`burst${i}`, key, { burst: 2 }))).eventType);
    }
    expect(kinds).toEqual(['rate_acquired', 'rate_acquired', 'rate_created']);
  });

  it('fails a call that cannot be served before its deadline and reserves nothing', async () => {
    const runId = await createRun();
    const key = newKey();
    await take(runId, rateCreated('a', key));
    const failed = await take(
      runId,
      rateCreated('b', key, { expiresAt: new Date(Date.now() + 1000) }),
    );
    expect(failed).toMatchObject({
      eventType: 'rate_failed',
      eventData: { reason: 'max_wait', key },
    });
    // The failed call took no slot, so the next call lands one interval after the first.
    const next = await take(runId, rateCreated('c', key));
    if (next.eventType !== 'rate_created' || !next.eventData.acquireAt) {
      throw new Error('Expected a deferred reservation');
    }
    expect(next.eventData.acquireAt.getTime() - Date.now()).toBeLessThanOrEqual(20_000);
  });

  it('caps a far deadline at the maximum wait and records the capped one', async () => {
    const runId = await createRun();
    const event = await take(
      runId,
      rateCreated('a', newKey(), { expiresAt: new Date(Date.now() + 10 * MAX_RATE_WAIT_MS) }),
    );
    if (event.eventType !== 'rate_acquired' || !event.eventData.expiresAt) {
      throw new Error('Expected an acquisition');
    }
    expect(event.eventData.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + MAX_RATE_WAIT_MS);
  });

  it('reserves a late wake again and counts it', async () => {
    const runId = await createRun();
    const key = newKey();
    const patient = { periodMs: 1000, expiresAt: new Date(Date.now() + 3_600_000) };
    await take(runId, rateCreated('a', key, patient));
    const waiting = await take(runId, rateCreated('b', key, patient));
    if (waiting.eventType !== 'rate_created' || !waiting.eventData.acquireAt) {
      throw new Error('Expected a deferred reservation');
    }
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(waiting.eventData.acquireAt.getTime() + 10 * 60_000);
    // Another call takes the idle key first, so the late call queues behind it.
    expect((await take(runId, rateCreated('c', key, patient))).eventType).toBe('rate_acquired');
    const again = await events.create(runId, wakeFor(waiting), {
      inBand: true,
      expectedSeqInBand: await seqInBand(runId),
    });
    expect(again.event).toMatchObject({
      eventType: 'rate_created',
      correlationId: 'b',
      eventData: { lateWakes: 1 },
    });
  });

  it('refuses invalid and out-of-contract writes without reserving anything', async () => {
    const runId = await createRun();
    const key = newKey();
    const fence = async () => ({ inBand: true, expectedSeqInBand: await seqInBand(runId) });

    await expect(events.create(runId, rateCreated('a', key), undefined)).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      events.create(runId, rateCreated('a', '$reserved'), await fence()),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      events.create(runId, rateCreated('a', key, { limit: 0 }), await fence()),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      events.create(
        runId,
        { eventType: 'rate_failed', correlationId: 'a', eventData: {} } as never,
        await fence(),
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      events.create(
        runId,
        { eventType: 'rate_acquired', correlationId: 'zz', eventData: { createdSlot: 2 } },
        await fence(),
      ),
    ).rejects.toMatchObject({ name: 'EntityConflictError' });
    await expect(
      events.create(
        runId,
        { eventType: 'rate_acquired', correlationId: 'zz', eventData: {} as never },
        await fence(),
      ),
    ).rejects.toMatchObject({ status: 400 });

    const accepted = await take(runId, rateCreated('a', key));
    expect(accepted.eventType).toBe('rate_acquired');
    await expect(events.create(runId, rateCreated('a', key), await fence())).rejects.toMatchObject({
      name: 'EntityConflictError',
    });
  });

  it('refuses rate events on a spec 9 run', async () => {
    const runId = await createRun(SPEC_VERSION_SINGLE_ORCHESTRATOR);
    await expect(
      events.create(runId, rateCreated('a', newKey()), {
        inBand: true,
        expectedSeqInBand: await seqInBand(runId),
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('refuses a stale fence and a terminal run, and a refused write takes no slot', async () => {
    const key = newKey();
    const live = await createRun();
    await expect(
      events.create(live, rateCreated('a', key), { inBand: true, expectedSeqInBand: 0 }),
    ).rejects.toMatchObject({ name: 'InBandSupersededError' });

    const done = await createRun();
    await events.create(done, { eventType: 'run_cancelled' });
    await expect(
      events.create(done, rateCreated('a', key), {
        inBand: true,
        expectedSeqInBand: await seqInBand(done),
      }),
    ).rejects.toMatchObject({ name: 'EntityConflictError' });

    expect((await take(live, rateCreated('a', key))).eventType).toBe('rate_acquired');
  });

  it('keeps limits apart per scope', async () => {
    const key = newKey();
    const other = createStorage({
      firestore,
      deploymentId: 'rate',
      rateLimitScope: 'other',
    }).events;
    const mine = await createRun();
    const theirs = await createRun(SPEC_VERSION_RATE_LIMITS, other);
    expect((await take(mine, rateCreated('a', key))).eventType).toBe('rate_acquired');
    expect((await take(theirs, rateCreated('a', key), other)).eventType).toBe('rate_acquired');
  });
});
