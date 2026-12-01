/** Late wait completion on terminal single-orchestrator runs (Firestore emulator). */
import { Firestore } from '@google-cloud/firestore';
import type { StartedFirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { FirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { EntityConflictError } from '@workflow/errors';
import { eventIdToSlot } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it, test } from 'vitest';
import { createStorage } from '../src/storage.js';
import { FIRESTORE_EMULATOR_IMAGE } from './emulator-image.js';

const SPEC_9 = 9;

describe('late wait completion (Firestore integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedFirestoreEmulatorContainer;
  let firestore: Firestore;
  let events: ReturnType<typeof createStorage>['events'];

  beforeAll(async () => {
    container = await new FirestoreEmulatorContainer(FIRESTORE_EMULATOR_IMAGE).start();
    firestore = new Firestore({
      projectId: 'late-wait',
      host: container.getEmulatorEndpoint(),
      ssl: false,
      customHeaders: { Authorization: 'Bearer owner' },
    });
    firestore.settings({ ignoreUndefinedProperties: true });
    events = createStorage({ firestore, deploymentId: 'late-wait' }).events;
  }, 120_000);

  afterAll(async () => {
    await firestore.terminate();
    if (container) await container.stop();
  });

  async function createRun(specVersion: number): Promise<string> {
    const result = await events.create(null, {
      eventType: 'run_created',
      specVersion,
      eventData: { deploymentId: 'late-wait', workflowName: 'late-wait', input: [] },
    });
    if (!result.run) throw new Error('Expected a run');
    return result.run.runId;
  }

  async function snapshot(runId: string) {
    const snap = (await events.list({ runId })).snapshot;
    if (!snap) throw new Error('Expected a fenced run');
    return snap;
  }

  const inBand = async (runId: string) => ({
    inBand: true,
    expectedSeqInBand: (await snapshot(runId)).seqInBand,
  });

  async function slotsOf(runId: string, eventType: string): Promise<number[]> {
    const page = await events.list({ runId, pagination: { sortOrder: 'asc', limit: 100 } });
    return page.data
      .filter((e) => e.eventType === eventType)
      .map((e) => eventIdToSlot(e.eventId) ?? Number.NaN);
  }

  /** A run that ended while its wait was still pending. */
  async function endedRunWithWait(specVersion: number, correlationId: string) {
    const runId = await createRun(specVersion);
    await events.create(runId, { eventType: 'run_started' });
    await events.create(
      runId,
      { eventType: 'wait_created', correlationId, eventData: { resumeAt: new Date() } },
      specVersion >= SPEC_9 ? await inBand(runId) : undefined,
    );
    await events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
    return runId;
  }

  it('appends a valid in-band completion at the next slot', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w1');
    const { seq } = await snapshot(runId);

    const result = await events.create(
      runId,
      { eventType: 'wait_completed', correlationId: 'w1' },
      await inBand(runId),
    );

    expect(eventIdToSlot(result.event?.eventId ?? '')).toBe(seq + 1);
    expect(await slotsOf(runId, 'wait_completed')).toEqual([seq + 1]);
    expect((await snapshot(runId)).seq).toBe(seq + 1);
  });

  it('refuses a duplicate late completion', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w2');
    await events.create(
      runId,
      { eventType: 'wait_completed', correlationId: 'w2' },
      await inBand(runId),
    );
    await expect(
      events.create(
        runId,
        { eventType: 'wait_completed', correlationId: 'w2' },
        await inBand(runId),
      ),
    ).rejects.toSatisfy((err) => EntityConflictError.is(err));
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(1);
  });

  it('refuses a duplicate of a completion written while the run was live', async () => {
    const runId = await createRun(SPEC_9);
    await events.create(runId, { eventType: 'run_started' });
    await events.create(
      runId,
      { eventType: 'wait_created', correlationId: 'w3', eventData: { resumeAt: new Date() } },
      await inBand(runId),
    );
    await events.create(
      runId,
      { eventType: 'wait_completed', correlationId: 'w3' },
      await inBand(runId),
    );
    await events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
    await expect(
      events.create(
        runId,
        { eventType: 'wait_completed', correlationId: 'w3' },
        await inBand(runId),
      ),
    ).rejects.toSatisfy((err) => EntityConflictError.is(err));
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(1);
  });

  it('lets exactly one of two racing late completions commit', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w4');
    const fence = await inBand(runId);
    const results = await Promise.allSettled([
      events.create(runId, { eventType: 'wait_completed', correlationId: 'w4' }, fence),
      events.create(runId, { eventType: 'wait_completed', correlationId: 'w4' }, fence),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(1);
  });

  it('refuses a stale fence with 412 and writes nothing', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w5');
    const before = await snapshot(runId);
    await expect(
      events.create(
        runId,
        { eventType: 'wait_completed', correlationId: 'w5' },
        { inBand: true, expectedSeqInBand: before.seqInBand + 1 },
      ),
    ).rejects.toMatchObject({ name: 'InBandSupersededError', status: 412 });
    expect(await snapshot(runId)).toEqual(before);
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(0);
  });

  it('refuses an out-of-band completion with 409 and consumes no slot', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w6');
    const before = await snapshot(runId);
    await expect(
      events.create(runId, { eventType: 'wait_completed', correlationId: 'w6' }),
    ).rejects.toMatchObject({ status: 409, code: 'wait-completion-in-band-only' });
    expect(await snapshot(runId)).toEqual(before);
  });

  it('keeps refusing a completion on a terminal spec 8 run', async () => {
    const runId = await endedRunWithWait(8, 'w7');
    await expect(
      events.create(runId, { eventType: 'wait_completed', correlationId: 'w7' }),
    ).rejects.toSatisfy((err) => EntityConflictError.is(err));
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(0);
  });

  it('refuses a wait_created racing a terminal transition without leaving an event', async () => {
    for (let i = 0; i < 5; i++) {
      const runId = await createRun(SPEC_9);
      await events.create(runId, { eventType: 'run_started' });
      const fence = await inBand(runId);
      const [created, ended] = await Promise.allSettled([
        events.create(
          runId,
          {
            eventType: 'wait_created',
            correlationId: `raced-${i}`,
            eventData: { resumeAt: new Date() },
          },
          fence,
        ),
        events.create(runId, { eventType: 'run_completed', eventData: { output: [] } }),
      ]);
      expect(ended.status).toBe('fulfilled');
      const terminal = (await slotsOf(runId, 'run_completed'))[0];
      const waits = await slotsOf(runId, 'wait_created');
      if (created.status === 'fulfilled') {
        expect(waits).toHaveLength(1);
        expect(waits[0]).toBeLessThan(terminal);
      } else {
        expect(EntityConflictError.is(created.reason)).toBe(true);
        expect(waits).toHaveLength(0);
      }
    }
  });
});
