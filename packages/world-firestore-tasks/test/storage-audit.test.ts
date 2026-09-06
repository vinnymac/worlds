/**
 * Adversarial hardening suite for the v5 storage layer: commit-time
 * tx.create arbitration vs stale reads, slot density under fan-out,
 * duplicate run_created, run_created vs resilient run_started, non-slot
 * ALREADY_EXISTS masquerade, newer-spec guard coverage, Timestamp deep
 * conversion, and nested-array / binary eventData round trips.
 */
import { Firestore } from '@google-cloud/firestore';
import type { StartedFirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { FirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { EntityConflictError, RunNotSupportedError } from '@workflow/errors';
import { eventIdToSlot, SPEC_VERSION_MAX_SUPPORTED } from '@workflow/world';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test } from 'vitest';
import { createStorage } from '../src/storage.js';
import { FIRESTORE_EMULATOR_IMAGE } from './emulator-image.js';

describe('v5 migration audit (Firestore integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedFirestoreEmulatorContainer;
  let firestore: Firestore;
  let storage: ReturnType<typeof createStorage>;
  let seq = 0;

  beforeAll(async () => {
    container = await new FirestoreEmulatorContainer(FIRESTORE_EMULATOR_IMAGE).start();
    firestore = new Firestore({
      projectId: 'audit-project',
      host: container.getEmulatorEndpoint(),
      ssl: false,
      customHeaders: { Authorization: 'Bearer owner' },
    });
    firestore.settings({ ignoreUndefinedProperties: true });
    storage = createStorage({ firestore, deploymentId: 'audit-deployment' });
  }, 120_000);

  afterAll(async () => {
    await firestore.terminate();
    if (container) await container.stop();
  });

  beforeEach(() => {
    seq += 1;
  });

  async function createRun(input: unknown = { n: 1 }) {
    const result = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'audit-deployment',
        workflowName: `wf-${seq}`,
        input,
      },
    });
    return result.run!;
  }

  async function eventSlots(runId: string): Promise<number[]> {
    const snap = await firestore.collection('workflow_runs').doc(runId).collection('events').get();
    return snap.docs.map((d) => eventIdToSlot(d.id)!).sort((a, b) => a - b);
  }

  // ATTACK 1a: tx.create must fail on an existing doc even when the
  // transaction holds no reads at all (commit-time existence precondition,
  // not read-snapshot-conditional).
  it('tx.create on existing doc fails with ALREADY_EXISTS despite zero transactional reads', async () => {
    const ref = firestore.collection('audit_probe').doc(`p-${seq}`);
    await ref.create({ v: 1 });
    let code: number | undefined;
    try {
      await firestore.runTransaction(
        async (tx) => {
          tx.create(ref, { v: 2 });
        },
        { maxAttempts: 1 },
      );
    } catch (err) {
      code = (err as { code?: number }).code;
    }
    expect(code).toBe(6);
    const snap = await ref.get();
    expect(snap.data()).toEqual({ v: 1 });
  });

  // ATTACK 1b: stale read outside the transaction cannot let a create of an
  // existing slot succeed: read old state, then create a doc committed after
  // the read.
  it('tx.create fails even when the decision was made from a stale pre-transaction read', async () => {
    const ref = firestore.collection('audit_probe').doc(`stale-${seq}`);
    const before = await ref.get();
    expect(before.exists).toBe(false); // decision input: "doc free"
    await ref.create({ winner: true }); // another writer commits
    let code: number | undefined;
    try {
      await firestore.runTransaction(
        async (tx) => {
          tx.create(ref, { winner: false });
        },
        { maxAttempts: 1 },
      );
    } catch (err) {
      code = (err as { code?: number }).code;
    }
    expect(code).toBe(6);
    expect((await ref.get()).data()).toEqual({ winner: true });
  });

  // ATTACK 1c: slot density under parallel fan-out. 25 concurrent
  // step_created writers; slots must come out dense and unique.
  it('25 concurrent step_created writers produce a dense, gap-free, duplicate-free slot log', async () => {
    const run = await createRun();
    const N = 25;
    const results = await Promise.allSettled(
      Array.from({ length: N }, (_, i) =>
        storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `step-${i}`,
          eventData: { stepName: `s${i}`, input: [i] },
        }),
      ),
    );
    const failures = results.filter((r) => r.status === 'rejected');
    expect(failures).toEqual([]);
    const slots = await eventSlots(run.runId);
    // run_created at slot 1, then N step_created events: dense 1..N+1
    expect(slots).toEqual(Array.from({ length: N + 1 }, (_, i) => i + 1));
  }, 60_000);

  // ATTACK 1d: two concurrent run_created for the same runId (zero
  // transactional reads in that path): exactly one may win.
  it('concurrent duplicate run_created: exactly one winner, losers get EntityConflictError', async () => {
    const runId = `wrun_${ulid()}`;
    const mk = () =>
      storage.events.create(runId, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'audit-deployment',
          workflowName: 'dup-wf',
          input: { a: 1 },
        },
      });
    const results = await Promise.allSettled([mk(), mk(), mk(), mk(), mk(), mk()]);
    const wins = results.filter((r) => r.status === 'fulfilled');
    const losses = results.filter((r) => r.status === 'rejected');
    expect(wins).toHaveLength(1);
    for (const l of losses) {
      expect((l as PromiseRejectedResult).reason).toBeInstanceOf(EntityConflictError);
    }
    const slots = await eventSlots(runId);
    expect(slots).toEqual([1]); // exactly one run_created event
  });

  // ATTACK 6: run_created racing resilient run_started for the same runId.
  // Both bootstrap the run; commit-time tx.create(runRef) must arbitrate.
  it('run_created racing resilient run_started yields exactly one run_created event', async () => {
    const runId = `wrun_${ulid()}`;
    const runInput = {
      deploymentId: 'audit-deployment',
      workflowName: 'race-wf',
      input: { seed: 42 },
    };
    const created = storage.events.create(runId, {
      eventType: 'run_created',
      eventData: runInput,
    });
    const started = storage.events.create(runId, {
      eventType: 'run_started',
      eventData: runInput,
    });
    const results = await Promise.allSettled([created, started]);
    // run_created may lose to the bootstrap (EntityConflictError); run_started
    // must always succeed (fresh transition or idempotent replay).
    expect(results[1].status).toBe('fulfilled');
    const snap = await firestore.collection('workflow_runs').doc(runId).get();
    expect(snap.exists).toBe(true);
    expect(snap.get('status')).toBe('running');
    const events = await firestore
      .collection('workflow_runs')
      .doc(runId)
      .collection('events')
      .get();
    const types = events.docs.map((d) => d.get('eventType')).sort();
    expect(types).toEqual(['run_created', 'run_started']);
    const slots = await eventSlots(runId);
    expect(slots).toEqual([1, 2]);
  });

  // ATTACK 2: non-slot ALREADY_EXISTS masquerade. Concurrent attr_set with
  // the same correlationId: the claim-doc create collides; the retry must
  // convert it to EntityConflictError, not loop 30 times or leak code 6.
  it('concurrent attr_set with one correlationId: one winner, losers EntityConflictError, no raw code-6 leak', async () => {
    const run = await createRun();
    const mk = () =>
      storage.events.create(run.runId, {
        eventType: 'attr_set',
        correlationId: 'claim-1',
        eventData: {
          changes: [{ key: 'color', value: 'red' }],
          writer: { type: 'workflow' },
        },
      });
    const t0 = Date.now();
    const results = await Promise.allSettled([mk(), mk(), mk(), mk(), mk()]);
    const elapsed = Date.now() - t0;
    const wins = results.filter((r) => r.status === 'fulfilled');
    expect(wins).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(r.reason).toBeInstanceOf(EntityConflictError);
      }
    }
    expect(elapsed).toBeLessThan(10_000); // no 30-attempt livelock
  });

  it('concurrent duplicate wait_created: one winner, losers EntityConflictError', async () => {
    const run = await createRun();
    const mk = () =>
      storage.events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: 'wait-1',
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });
    const results = await Promise.allSettled([mk(), mk(), mk(), mk()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(EntityConflictError);
    }
  });

  // ATTACK: wait_completed arriving after the run's terminal event must be
  // refused, both after cleanup deleted the wait and in the pre-cleanup
  // window where the wait doc still exists.
  it('wait_completed after a terminal event is refused with EntityConflictError and never lands behind it', async () => {
    const run = await createRun();
    await storage.events.create(run.runId, {
      eventType: 'wait_created',
      correlationId: 'wait-term',
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    });
    await storage.events.create(run.runId, {
      eventType: 'run_completed',
      eventData: { output: 1 },
    });
    const slotsAtTerminal = await eventSlots(run.runId);

    const deliver = () =>
      storage.events.create(run.runId, {
        eventType: 'wait_completed',
        correlationId: 'wait-term',
      });

    // Terminal cleanup already deleted the wait.
    await expect(deliver()).rejects.toMatchObject({ name: 'EntityConflictError' });

    // Pre-cleanup window: restore the wait doc as if cleanup had not run yet.
    const runDoc = await firestore.collection('workflow_runs').doc(run.runId).get();
    const waitRef = firestore
      .collection('workflow_runs')
      .doc(run.runId)
      .collection('waits')
      .doc('wait-term');
    await waitRef.create({
      waitId: `${run.runId}-wait-term`,
      runId: run.runId,
      status: 'waiting',
      specVersion: runDoc.get('specVersion'),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await expect(deliver()).rejects.toMatchObject({ name: 'EntityConflictError' });

    // The log ends at the terminal event and the wait was not mutated.
    expect(await eventSlots(run.runId)).toEqual(slotsAtTerminal);
    expect((await waitRef.get()).get('status')).toBe('waiting');
  });

  // ATTACK 3: newer-spec guard coverage. Control first, then the two
  // suspected holes: the default event case (noop) and
  // experimentalSetAttributes.
  describe('newer-spec guard', () => {
    async function newerSpecRun() {
      const run = await createRun();
      await firestore
        .collection('workflow_runs')
        .doc(run.runId)
        .update({ specVersion: SPEC_VERSION_MAX_SUPPORTED + 1 });
      return run;
    }

    it('control: run_completed on a newer-spec run is refused', async () => {
      const run = await newerSpecRun();
      await expect(
        storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: 1 },
        }),
      ).rejects.toBeInstanceOf(RunNotSupportedError);
    });

    it('default event case: noop on a newer-spec run is refused and the log untouched', async () => {
      const run = await newerSpecRun();
      const before = (await eventSlots(run.runId)).length;
      // 'noop' is world-emitted and outside CreateEventRequest's type union,
      // but the runtime default case accepts it; cast to reach that path.
      const noop = { eventType: 'noop', eventData: {} } as unknown as Parameters<
        typeof storage.events.create
      >[1];
      await expect(storage.events.create(run.runId, noop)).rejects.toBeInstanceOf(
        RunNotSupportedError,
      );
      expect((await eventSlots(run.runId)).length).toBe(before);
    });

    it('experimentalSetAttributes on a newer-spec run is refused', async () => {
      const run = await newerSpecRun();
      await expect(
        storage.runs.experimentalSetAttributes!(run.runId, [{ key: 'k', value: 'v' }]),
      ).rejects.toBeInstanceOf(RunNotSupportedError);
      const snap = await firestore.collection('workflow_runs').doc(run.runId).get();
      expect(snap.get('attributes')).toEqual({});
    });
  });

  // ATTACK 4: Timestamp deep conversion in eventData.
  it('nested Dates in run input round-trip as Dates; {seconds,nanoseconds}-shaped user payloads survive untouched', async () => {
    const d1 = new Date('2026-01-02T03:04:05.678Z');
    const d2 = new Date('2026-02-03T04:05:06.789Z');
    const fake = { seconds: 5, nanoseconds: 6 };
    const run = await createRun({
      when: d1,
      arr: [d2, { deep: d1 }],
      fake,
      map: { inner: { deeper: d2 } },
    });
    const page = await storage.events.list({ runId: run.runId });
    const created = page.data.find((e) => e.eventType === 'run_created')!;
    const input = (created.eventData as { input: Record<string, unknown> }).input;
    expect(input.when).toBeInstanceOf(Date);
    expect((input.when as Date).toISOString()).toBe(d1.toISOString());
    const arr = input.arr as unknown[];
    expect(arr[0]).toBeInstanceOf(Date);
    expect((arr[1] as { deep: Date }).deep).toBeInstanceOf(Date);
    expect((input.map as { inner: { deeper: Date } }).inner.deeper).toBeInstanceOf(Date);
    // The user payload shaped like a timestamp must NOT be converted.
    expect(input.fake).toEqual(fake);
    expect(input.fake).not.toBeInstanceOf(Date);
  });

  // ATTACK 4b: nested arrays inside eventData (run input). The run doc
  // serializes them; does the event doc write survive?
  it('run_created with nested-array input round-trips through events.list', async () => {
    const result = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'audit-deployment',
        workflowName: 'nested-wf',
        input: [
          [1, 2],
          [3, 4],
        ],
      },
    });
    const page = await storage.events.list({ runId: result.run!.runId });
    const created = page.data.find((e) => e.eventType === 'run_created')!;
    expect((created.eventData as { input: unknown }).input).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  // ATTACK 4c: v5 replay sources input from run_created eventData via the
  // run_started preload, so shape fidelity must hold on that path too.
  it('nested-array input survives the run_started preload path with exact shape', async () => {
    const input = { grid: [[1, 2], [3]], label: 'k' };
    const run = await createRun(input);
    const started = await storage.events.create(run.runId, {
      eventType: 'run_started',
      eventData: {},
    });
    const created = started.events!.find((e) => e.eventType === 'run_created')!;
    expect((created.eventData as { input: unknown }).input).toEqual(input);
  });

  it('arrays nested through maps in input round-trip instead of crashing', async () => {
    const input = { a: { b: [[1, 2], [3]] } };
    const run = await createRun(input);
    const page = await storage.events.list({ runId: run.runId });
    const created = page.data.find((e) => e.eventType === 'run_created')!;
    expect((created.eventData as { input: unknown }).input).toEqual(input);
  });

  // ATTACK 4d: a user payload shaped like Buffer.toJSON output is data, not
  // binary; it must come back as the same plain object.
  it('user payload shaped like {type:"Buffer",data:[...]} is not coerced to Uint8Array', async () => {
    const fakeBuf = { type: 'Buffer', data: [1, 2, 3] };
    const run = await createRun({ fakeBuf });
    const page = await storage.events.list({ runId: run.runId });
    const created = page.data.find((e) => e.eventType === 'run_created')!;
    const input = (created.eventData as { input: { fakeBuf: unknown } }).input;
    expect(input.fakeBuf).toEqual(fakeBuf);
    expect(input.fakeBuf).not.toBeInstanceOf(Uint8Array);
  });

  it('genuine binary inside a nested array survives the JSON detour as Uint8Array', async () => {
    const run = await createRun({ blob: [[1, 2], new Uint8Array([9, 8, 7])] });
    const page = await storage.events.list({ runId: run.runId });
    const created = page.data.find((e) => e.eventType === 'run_created')!;
    const blob = (created.eventData as { input: { blob: unknown[] } }).input.blob;
    expect(blob[0]).toEqual([1, 2]);
    expect(blob[1]).toBeInstanceOf(Uint8Array);
    expect(Array.from(blob[1] as Uint8Array)).toEqual([9, 8, 7]);
  });
});
