/**
 * Stable v5 contract behaviours on the Firestore emulator: status filters,
 * lazy step start, resume dedup, token reclaim, retention purge, deleteDataMany.
 */
import { describeStorageContract } from '@fantasticfour/testing';
import { Firestore } from '@google-cloud/firestore';
import type { StartedFirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { FirestoreEmulatorContainer } from '@testcontainers/gcloud';
import {
  EntityConflictError,
  HookForceClaimedError,
  RunExpiredError,
  WorkflowRunNotFoundError,
} from '@workflow/errors';
import type { Event, WorldCapabilities, WorkflowRun } from '@workflow/world';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import { atomicStartHookConformance } from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { ulid } from 'ulid';
import {
  ATTRIBUTE_EVENT_DATA_MAX_BYTES,
  IN_BAND_SEQ_AT_RUN_CREATION,
  RETENTION_ATTRIBUTE,
  RETENTION_ZERO,
} from '@workflow/world';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { createStorage } from '../src/storage.js';
import { createStreamer } from '../src/streamer.js';
import { FIRESTORE_EMULATOR_IMAGE } from './emulator-image.js';

/** A Firestore whose write batches stop committing after `allowed`, as a crash would. */
function crashingFirestore(real: Firestore, allowed: number): Firestore {
  let commits = 0;
  return new Proxy(real, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (prop !== 'batch' || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return () => {
        const batch = value.call(target) as FirebaseFirestore.WriteBatch;
        return new Proxy(batch, {
          get(inner, name) {
            const member: unknown = Reflect.get(inner, name, inner);
            if (name === 'commit') {
              return () =>
                ++commits > allowed
                  ? Promise.reject(new Error('simulated crash during purge'))
                  : inner.commit();
            }
            return typeof member === 'function' ? member.bind(inner) : member;
          },
        });
      };
    },
  });
}

describe('stable v5 contract (Firestore integration)', () => {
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
      projectId: 'v5-contract',
      host: container.getEmulatorEndpoint(),
      ssl: false,
      customHeaders: { Authorization: 'Bearer owner' },
    });
    firestore.settings({ ignoreUndefinedProperties: true });
    storage = createStorage({ firestore, deploymentId: 'v5-deployment' });
  }, 120_000);

  afterAll(async () => {
    await firestore.terminate();
    if (container) await container.stop();
  });

  beforeEach(() => {
    seq += 1;
  });

  describeStorageContract(() => storage);

  const declared: WorldCapabilities = {
    hookForceClaim: true,
    hookRetention: { active: true },
    atomicStartHook: { active: true },
    inBandFence: true,
  };
  inBandFenceConformance({
    name: 'firestore',
    events: () => storage.events,
    capabilities: () => declared,
    newRunId: () => `wrun_${ulid(Date.now())}`,
    atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
    secondEvents: () => createStorage({ firestore, deploymentId: 'v5-deployment' }).events,
  });
  const actualNow = Date.now;
  let advanced = 0;
  // stageUnacknowledgedClaim and stageAcceptedRowlessCandidate stay unset:
  // admission claims the token, writes the decision and creates the run in one
  // transaction, so a claim without a run cannot exist.
  atomicStartHookConformance({
    name: 'firestore',
    storage: () => storage,
    capabilities: () => declared,
    newRunId: () => `wrun_${ulid(Date.now())}`,
    secondEvents: () => createStorage({ firestore, deploymentId: 'v5-deployment' }).events,
    retentionReadsAdvanceClock: true,
    advanceClock(ms) {
      if (ms === 0) {
        advanced = 0;
        vi.useRealTimers();
      } else {
        advanced += ms;
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(actualNow() + advanced);
      }
    },
  });

  async function createRun(retention?: string, workflowName = `wf-${seq}`): Promise<WorkflowRun> {
    const result = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'v5-deployment',
        workflowName,
        input: ['secret-input'],
        ...(retention !== undefined && {
          attributes: { [RETENTION_ATTRIBUTE]: retention },
          allowReservedAttributes: true as const,
        }),
      },
    });
    if (!result.run) throw new Error('Expected run to be created');
    return result.run;
  }

  function eventData(event: Event | undefined): Record<string, unknown> {
    return ((event as { eventData?: Record<string, unknown> } | undefined)?.eventData ??
      {}) as Record<string, unknown>;
  }

  describe('runs.list status filter', () => {
    it('matches a single status, an array of statuses, and nothing for []', async () => {
      const name = `status-${seq}`;
      const pending = await createRun(undefined, name);
      const running = await createRun(undefined, name);
      await storage.events.create(running.runId, { eventType: 'run_started' });
      const done = await createRun(undefined, name);
      await storage.events.create(done.runId, { eventType: 'run_started' });
      await storage.events.create(done.runId, { eventType: 'run_completed', eventData: {} });

      const ids = async (status: 'running' | ('pending' | 'running')[] | never[]) =>
        (await storage.runs.list({ workflowName: name, status })).data
          .map((run) => run.runId)
          .sort();

      expect(await ids('running')).toEqual([running.runId]);
      expect(await ids(['pending', 'running'])).toEqual([pending.runId, running.runId].sort());
      expect(await ids([])).toEqual([]);
    });
  });

  describe('dynamicWorkflowCode', () => {
    it('persists on the run, not in the event log, and honors resolveData', async () => {
      const created = await storage.events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'v5-deployment',
          workflowName: 'dynamic',
          input: [],
          dynamicWorkflowCode: new Uint8Array([1, 2, 3]),
        },
      });
      const runId = created.run!.runId;
      expect(eventData(created.event)).not.toHaveProperty('dynamicWorkflowCode');

      const full = (await storage.runs.get(runId, { resolveData: 'all' })) as WorkflowRun;
      expect(Array.from(full.dynamicWorkflowCode as Uint8Array)).toEqual([1, 2, 3]);
      const none = await storage.runs.get(runId, { resolveData: 'none' });
      expect(none).not.toHaveProperty('dynamicWorkflowCode');
    });

    it('rejects dynamicWorkflowCodeRef loudly', async () => {
      await expect(
        storage.events.create(null, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'v5-deployment',
            workflowName: 'dynamic',
            input: [],
            dynamicWorkflowCodeRef: 'ref-1',
          },
        }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('lazy step_started', () => {
    const lazy = {
      eventType: 'step_started' as const,
      correlationId: 'lazy-step',
      eventData: { stepName: 'charge', input: ['in'] },
    };

    it('creates the step and both events in one commit, only for the winner', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });

      const won = await storage.events.create(run.runId, lazy);
      expect(won.stepCreated).toBe(true);
      expect(won.step?.status).toBe('running');
      expect(won.step?.attempt).toBe(1);
      expect(won.step?.input).toEqual(['in']);

      const events = (await storage.events.list({ runId: run.runId })).data;
      expect(events.map((e) => e.eventType).slice(-2)).toEqual(['step_created', 'step_started']);
      const started = events.find((e) => e.eventType === 'step_started');
      expect(eventData(started)).not.toHaveProperty('input');

      await expect(storage.events.create(run.runId, lazy)).rejects.toSatisfy((err) =>
        EntityConflictError.is(err),
      );
    });

    it('refuses a start on a terminal run even when the step reads running', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, lazy);
      await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });

      await expect(
        storage.events.create(run.runId, { ...lazy, eventData: { stepName: 'charge' } }),
      ).rejects.toSatisfy((err) => RunExpiredError.is(err));
      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: 'lazy-step',
        }),
      ).rejects.toSatisfy((err) => RunExpiredError.is(err));
    });
  });

  describe('events.list', () => {
    it('reports the per-run event ceiling', async () => {
      const run = await createRun();
      const page = await storage.events.list({ runId: run.runId });
      expect(page.maxEvents).toBeGreaterThan(0);
    });

    it('stops early when the signal is already aborted', async () => {
      const run = await createRun();
      await expect(
        storage.events.list({ runId: run.runId, signal: AbortSignal.abort() }),
      ).rejects.toThrow();
    });
  });

  describe('hook_received resume dedup', () => {
    async function runWithHook(token: string) {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-r',
        eventData: { token },
      });
      return run;
    }
    const received = (token: string) =>
      ({
        eventType: 'hook_received' as const,
        correlationId: 'hook-r',
        eventData: { token, payload: new Uint8Array([9]) },
      }) as const;

    it('collapses repeated deliveries of one resumeId onto one event', async () => {
      const token = `resume-token-${seq}`;
      const run = await runWithHook(token);
      const first = await storage.events.create(run.runId, received(token), {
        resumeId: 'resume-1',
      });
      const again = await storage.events.create(run.runId, received(token), {
        resumeId: 'resume-1',
      });
      expect(again.event?.eventId).toBe(first.event?.eventId);
      expect(first.event).toMatchObject({ resumeId: 'resume-1' });

      const log = (await storage.events.list({ runId: run.runId })).data;
      expect(log.filter((e) => e.eventType === 'hook_received')).toHaveLength(1);

      const other = await storage.events.create(run.runId, received(token), {
        resumeId: 'resume-2',
      });
      expect(other.event?.eventId).not.toBe(first.event?.eventId);
    });

    it('answers a committed resume after the run ended, and refuses a payload mismatch', async () => {
      const token = `resume-token-${seq}`;
      const run = await runWithHook(token);
      const first = await storage.events.create(run.runId, received(token), {
        resumeId: 'resume-x',
        resumePayloadDigest: 'digest-a',
      });
      await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });

      const again = await storage.events.create(run.runId, received(token), {
        resumeId: 'resume-x',
        resumePayloadDigest: 'digest-a',
      });
      expect(again.event?.eventId).toBe(first.event?.eventId);

      await expect(
        storage.events.create(run.runId, received(token), {
          resumeId: 'resume-x',
          resumePayloadDigest: 'digest-b',
        }),
      ).rejects.toSatisfy((err) => EntityConflictError.is(err));
    });
  });

  describe('attr_set size cap', () => {
    it('rejects an event whose data exceeds the attribute event cap', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await expect(
        storage.events.create(run.runId, {
          eventType: 'attr_set',
          eventData: {
            writer: { type: 'workflow' },
            changes: [{ key: 'big', value: 'x'.repeat(ATTRIBUTE_EVENT_DATA_MAX_BYTES + 1) }],
          },
        }),
      ).rejects.toThrow();
    });
  });

  describe('hook token reclaim', () => {
    it('lets a new run claim a token left behind by a terminal run', async () => {
      const token = `reused-token-${seq}`;
      const first = await createRun();
      await storage.events.create(first.runId, { eventType: 'run_started' });
      await storage.events.create(first.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-old',
        eventData: { token },
      });
      const tokenRef = firestore.collection('hooks_by_token').doc(token);
      const stale = (await tokenRef.get()).data();
      await storage.events.create(first.runId, { eventType: 'run_completed', eventData: {} });
      // Simulate a crash between the terminal commit and the token release.
      await tokenRef.set(stale as Record<string, unknown>);

      const second = await createRun();
      await storage.events.create(second.runId, { eventType: 'run_started' });
      const result = await storage.events.create(second.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-new',
        eventData: { token },
      });
      expect(result.hook?.runId).toBe(second.runId);
      expect(result.event?.eventType).toBe('hook_created');
    });
  });

  describe('retention', () => {
    async function seedPayloads(retention?: string) {
      const run = await createRun(retention);
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-ret',
        eventData: { stepName: 'work', input: ['step-secret'] },
      });
      await storage.events.create(run.runId, {
        eventType: 'step_started',
        correlationId: 'step-ret',
      });
      return run;
    }

    it('keeps user data under the default retention', async () => {
      const run = await seedPayloads();
      await storage.events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: ['kept'] },
      });
      const stored = (await storage.runs.get(run.runId)) as WorkflowRun;
      expect(stored.output).toEqual(['kept']);
      expect(stored.expiredAt).toBeUndefined();
    });

    it('purges payloads after a zero-retention run finishes, keeping metadata', async () => {
      const run = await seedPayloads(RETENTION_ZERO);
      const finished = await storage.events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: ['gone'] },
      });
      expect(finished.run?.status).toBe('completed');

      const stored = (await storage.runs.get(run.runId)) as WorkflowRun;
      expect(stored.status).toBe('completed');
      expect(stored.workflowName).toBe(run.workflowName);
      expect(stored.input).toBeUndefined();
      expect(stored.output).toBeUndefined();
      expect(stored.expiredAt).toBeInstanceOf(Date);

      const step = await storage.steps.get(run.runId, 'step-ret');
      expect(step.input).toBeUndefined();

      const log = (await storage.events.list({ runId: run.runId })).data;
      for (const event of log) {
        expect(JSON.stringify(eventData(event))).not.toMatch(/secret|gone/);
      }
      const runDoc = await firestore.collection('workflow_runs').doc(run.runId).get();
      expect(runDoc.data()?.purgePending).toBeUndefined();
    });

    it('does not let a late step write restore purged data', async () => {
      const run = await seedPayloads(RETENTION_ZERO);
      await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });

      const late = await storage.events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: 'step-ret',
        eventData: { result: ['late-secret'] },
      });
      expect(JSON.stringify(eventData(late.event))).not.toContain('late-secret');
      const step = await storage.steps.get(run.runId, 'step-ret');
      expect(step.status).toBe('completed');
      expect(step.output).toBeUndefined();
      const log = (await storage.events.list({ runId: run.runId })).data;
      expect(JSON.stringify(log.map(eventData))).not.toContain('late-secret');
    });

    it('finishes an interrupted purge on resumePendingPurges', async () => {
      const run = await seedPayloads(RETENTION_ZERO);
      await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });
      // Rewind the purge: payload back on the step, run flagged pending.
      const runRef = firestore.collection('workflow_runs').doc(run.runId);
      await runRef
        .collection('steps')
        .doc('step-ret')
        .update({ input: 'step-secret', purged: false });
      await runRef.update({ purgePending: true });

      expect(await storage.resumePendingPurges()).toBeGreaterThanOrEqual(1);
      expect((await storage.steps.get(run.runId, 'step-ret')).input).toBeUndefined();
      expect((await runRef.get()).data()?.purgePending).toBeUndefined();
      expect(
        (await firestore.collection('workflow_runs').where('purgePending', '==', true).get()).docs
          .map((d) => d.id)
          .includes(run.runId),
      ).toBe(false);
    });

    it('purges more events than one page holds', async () => {
      const run = await createRun(RETENTION_ZERO);
      await storage.events.create(run.runId, { eventType: 'run_started' });
      for (let i = 0; i < 120; i++) {
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `bulk-${i}`,
          eventData: { stepName: 'work', input: [`secret-${i}`] },
        });
      }
      await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });
      const log = (await storage.events.list({ runId: run.runId, pagination: { limit: 500 } }))
        .data;
      expect(log.length).toBeGreaterThan(120);
      expect(JSON.stringify(log.map(eventData))).not.toContain('secret-');
    }, 120_000);

    it('finishes a purge interrupted partway through, from a fresh storage instance', async () => {
      const crashed = createStorage({
        firestore: crashingFirestore(firestore, 1),
        deploymentId: 'v5-deployment',
      });
      const run = await createRun(RETENTION_ZERO);
      await storage.events.create(run.runId, { eventType: 'run_started' });
      // More steps than one purge page holds, so the crash lands between batches.
      for (let i = 0; i < 210; i++) {
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `partial-${i}`,
          eventData: { stepName: 'work', input: [`partial-secret-${i}`] },
        });
      }
      const streamer = createStreamer({ firestore });
      await streamer.streams.write(run.runId, 'out', 'stream-secret');
      await expect(
        crashed.events.create(run.runId, { eventType: 'run_completed', eventData: {} }),
      ).rejects.toThrow('simulated crash during purge');

      const runRef = firestore.collection('workflow_runs').doc(run.runId);
      expect(
        (await runRef.collection('steps').where('purged', '==', true).get()).size,
      ).toBeGreaterThan(0);
      const stepCount = async (purged?: true) =>
        (
          await (
            purged
              ? runRef.collection('steps').where('purged', '==', true)
              : runRef.collection('steps')
          ).get()
        ).size;
      expect(await stepCount(true)).toBeLessThan(await stepCount());
      expect((await runRef.get()).data()?.purgePending).toBe(true);

      // A new process starts from nothing but the stored state.
      const fresh = createStorage({
        firestore,
        deploymentId: 'v5-deployment',
        purgeStreams: (runId) => streamer.purgeRun(runId),
      });
      expect(await fresh.resumePendingPurges()).toBeGreaterThanOrEqual(1);

      expect(await stepCount(true)).toBe(await stepCount());
      expect((await runRef.get()).data()?.purgePending).toBeUndefined();
      const log = (await fresh.events.list({ runId: run.runId, pagination: { limit: 500 } })).data;
      expect(JSON.stringify(log.map(eventData))).not.toContain('partial-secret');
      expect((await fresh.steps.get(run.runId, 'partial-205')).input).toBeUndefined();
      expect((await streamer.streams.getChunks(run.runId, 'out')).data).toHaveLength(0);
    }, 120_000);
  });

  describe('hookRetention', () => {
    const HOUR = 60 * 60 * 1000;
    async function startRun(): Promise<WorkflowRun> {
      const run = await createRun(undefined, `hr-${seq}`);
      await storage.events.create(run.runId, { eventType: 'run_started' });
      return run;
    }
    const createHook = (runId: string, hookId: string, token: string, until?: Date) =>
      storage.events.create(runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token, ...(until && { tokenRetentionUntil: until }) },
      });
    const finish = (runId: string) =>
      storage.events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps a retained hook readable after the run ends and holds its token', async () => {
      const owner = await startRun();
      const other = await startRun();
      const token = `hr-held-${seq}`;
      const until = new Date(Date.now() + HOUR);
      await createHook(owner.runId, `hook_o_${seq}`, token, until);
      await finish(owner.runId);

      const kept = await storage.hooks.getByToken(token);
      expect(kept.runId).toBe(owner.runId);
      expect(kept.tokenRetentionUntil?.getTime()).toBe(until.getTime());
      expect((await storage.hooks.list({ runId: owner.runId })).data).toHaveLength(1);
      await expect(
        storage.events.create(owner.runId, {
          eventType: 'hook_received',
          correlationId: `hook_o_${seq}`,
          eventData: { token, payload: new Uint8Array([1]) },
        }),
      ).rejects.toThrow();

      const refused = await createHook(other.runId, `hook_x_${seq}`, token);
      expect(refused.event?.eventType).toBe('hook_conflict');
    });

    it('releases a retained token once the retention passes', async () => {
      const owner = await startRun();
      const next = await startRun();
      const token = `hr-passed-${seq}`;
      await createHook(owner.runId, `hook_o_${seq}`, token, new Date(Date.now() + HOUR));
      await finish(owner.runId);

      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2 * HOUR });
      await expect(storage.hooks.getByToken(token)).rejects.toThrow();
      await expect(storage.hooks.get(`hook_o_${seq}`)).rejects.toThrow();
      expect((await storage.hooks.list({ runId: owner.runId })).data).toHaveLength(0);
      const claimed = await createHook(next.runId, `hook_n_${seq}`, token);
      expect(claimed.event?.eventType).toBe('hook_created');
      expect((await storage.hooks.getByToken(token)).runId).toBe(next.runId);
    });

    it('frees the token at once when a retained hook is disposed', async () => {
      const owner = await startRun();
      const next = await startRun();
      const token = `hr-disposed-${seq}`;
      await createHook(owner.runId, `hook_o_${seq}`, token, new Date(Date.now() + HOUR));
      await storage.events.create(owner.runId, {
        eventType: 'hook_disposed',
        correlationId: `hook_o_${seq}`,
      });
      const claimed = await createHook(next.runId, `hook_n_${seq}`, token);
      expect(claimed.event?.eventType).toBe('hook_created');
    });

    it('drops an unretained hook when its run ends', async () => {
      const owner = await startRun();
      const token = `hr-plain-${seq}`;
      await createHook(owner.runId, `hook_o_${seq}`, token);
      await finish(owner.runId);
      await expect(storage.hooks.getByToken(token)).rejects.toThrow();
    });

    it('refuses a retention beyond the world limit', async () => {
      const owner = await startRun();
      await expect(
        createHook(
          owner.runId,
          `hook_o_${seq}`,
          `hr-long-${seq}`,
          new Date(Date.now() + 31 * 24 * HOUR),
        ),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('lets a forced claim take a retained hook of a finished run', async () => {
      const owner = await startRun();
      const claimer = await startRun();
      const token = `hr-force-${seq}`;
      await createHook(owner.runId, `hook_o_${seq}`, token, new Date(Date.now() + HOUR));
      await finish(owner.runId);
      const taken = await storage.events.create(claimer.runId, {
        eventType: 'hook_created',
        correlationId: `hook_c_${seq}`,
        eventData: { token, force: true },
      });
      expect(taken.hook?.claimedFrom?.runId).toBe(owner.runId);
      expect((await storage.hooks.getByToken(token)).runId).toBe(claimer.runId);
    });
  });

  describe('hookForceClaim', () => {
    async function startRun(workflowName = `fc-${seq}`): Promise<WorkflowRun> {
      const run = await createRun(undefined, workflowName);
      await storage.events.create(run.runId, { eventType: 'run_started' });
      return run;
    }
    const createHook = (runId: string, hookId: string, token: string, force?: true) =>
      storage.events.create(runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token, ...(force && { force }) },
      });
    const receive = (runId: string, hookId: string, token: string) =>
      storage.events.create(runId, {
        eventType: 'hook_received',
        correlationId: hookId,
        eventData: { token, payload: new Uint8Array([1]) },
      });
    const logOf = async (runId: string) =>
      (await storage.events.list({ runId, pagination: { limit: 500 } })).data;

    it('takes the token over, journals both runs and records claimedFrom', async () => {
      const victim = await startRun();
      const claimer = await startRun();
      const token = `fc-token-${seq}`;
      await createHook(victim.runId, `hook_v_${seq}`, token);

      const taken = await createHook(claimer.runId, `hook_c_${seq}`, token, true);
      expect(taken.hook?.claimedFrom).toMatchObject({
        runId: victim.runId,
        hookId: `hook_v_${seq}`,
        workflowName: victim.workflowName,
        deploymentId: 'v5-deployment',
      });
      expect(eventData(taken.event).forceClaimedFrom).toMatchObject({ runId: victim.runId });

      const disposal = (await logOf(victim.runId)).find((e) => e.eventType === 'hook_disposed');
      expect(eventData(disposal)).toMatchObject({
        token,
        forceClaimedBy: { runId: claimer.runId, hookId: `hook_c_${seq}` },
      });
      const owner = await storage.hooks.getByToken(token);
      expect(owner.runId).toBe(claimer.runId);
      expect(owner.claimedFrom?.runId).toBe(victim.runId);
      await expect(storage.hooks.get(`hook_v_${seq}`)).rejects.toThrow();
    });

    it('declines a non-forced create on a live owner', async () => {
      const victim = await startRun();
      const other = await startRun();
      const token = `fc-plain-${seq}`;
      await createHook(victim.runId, `hook_v_${seq}`, token);
      const refused = await createHook(other.runId, `hook_o_${seq}`, token);
      expect(refused.event?.eventType).toBe('hook_conflict');
      expect((await storage.hooks.getByToken(token)).runId).toBe(victim.runId);
    });

    it('redirects a delivery to the taken hook and still serves the new owner', async () => {
      const victim = await startRun();
      const claimer = await startRun();
      const token = `fc-redirect-${seq}`;
      await createHook(victim.runId, `hook_v_${seq}`, token);
      await createHook(claimer.runId, `hook_c_${seq}`, token, true);

      const refusal: unknown = await receive(victim.runId, `hook_v_${seq}`, token).catch(
        (err: unknown) => err,
      );
      expect(HookForceClaimedError.is(refusal)).toBe(true);
      expect(refusal).toMatchObject({
        token,
        claimedByRunId: claimer.runId,
        claimedByHookId: `hook_c_${seq}`,
      });
      expect((await receive(claimer.runId, `hook_c_${seq}`, token)).event?.eventType).toBe(
        'hook_received',
      );
    });

    it('follows a chain of takeovers to the current owner', async () => {
      const [a, b, c] = [await startRun(), await startRun(), await startRun()];
      const token = `fc-chain-${seq}`;
      await createHook(a.runId, `hook_a_${seq}`, token);
      await createHook(b.runId, `hook_b_${seq}`, token, true);
      await createHook(c.runId, `hook_c_${seq}`, token, true);
      const refusal: unknown = await receive(a.runId, `hook_a_${seq}`, token).catch(
        (err: unknown) => err,
      );
      expect(refusal).toMatchObject({ claimedByRunId: c.runId, claimedByHookId: `hook_c_${seq}` });
      expect((await storage.hooks.getByToken(token)).claimedFrom?.runId).toBe(b.runId);
    });

    it('does not steal the token back when a taken-over claimer replays its create', async () => {
      const [a, b, c] = [await startRun(), await startRun(), await startRun()];
      const token = `fc-replay-${seq}`;
      await createHook(a.runId, `hook_a_${seq}`, token);
      await createHook(b.runId, `hook_b_${seq}`, token, true);
      await createHook(c.runId, `hook_c_${seq}`, token, true);

      await expect(createHook(b.runId, `hook_b_${seq}`, token, true)).rejects.toSatisfy((err) =>
        EntityConflictError.is(err),
      );
      expect((await storage.hooks.getByToken(token)).runId).toBe(c.runId);
    });

    it('leaves a finished victim without a disposal row and without wake fields', async () => {
      const victim = await startRun();
      const claimer = await startRun();
      const token = `fc-done-${seq}`;
      await createHook(victim.runId, `hook_v_${seq}`, token);
      await storage.events.create(victim.runId, { eventType: 'run_completed', eventData: {} });
      // The terminal commit released the token already; plant a leftover claim.
      await firestore
        .collection('hooks_by_token')
        .doc(token)
        .set({ runId: victim.runId, hookId: `hook_v_${seq}`, token });
      const taken = await createHook(claimer.runId, `hook_c_${seq}`, token, true);
      expect(taken.hook?.runId).toBe(claimer.runId);
      expect((await logOf(victim.runId)).some((e) => e.eventType === 'hook_disposed')).toBe(false);
    });

    it('orders every delivery before the disposal or redirects it, under a race', async () => {
      const victim = await startRun();
      const claimer = await startRun();
      const token = `fc-race-${seq}`;
      await createHook(victim.runId, `hook_v_${seq}`, token);

      const deliveries = Array.from({ length: 8 }, () =>
        receive(victim.runId, `hook_v_${seq}`, token).then(
          () => 'received' as const,
          (err: unknown) => (HookForceClaimedError.is(err) ? ('redirected' as const) : err),
        ),
      );
      const takeover = createHook(claimer.runId, `hook_c_${seq}`, token, true);
      const outcomes = await Promise.all([...deliveries, takeover.then(() => 'taken' as const)]);
      expect(
        outcomes.filter((o) => o !== 'received' && o !== 'redirected' && o !== 'taken'),
      ).toEqual([]);

      const log = await logOf(victim.runId);
      const disposedAt = log.findIndex((e) => e.eventType === 'hook_disposed');
      expect(disposedAt).toBeGreaterThan(-1);
      expect(log.slice(disposedAt + 1).some((e) => e.eventType === 'hook_received')).toBe(false);
      expect(log.filter((e) => e.eventType === 'hook_received')).toHaveLength(
        outcomes.filter((o) => o === 'received').length,
      );
    });

    it('lets racing claimers chain, each taking from the previous owner', async () => {
      const victim = await startRun();
      const claimers = await Promise.all([startRun(), startRun(), startRun()]);
      const token = `fc-claimers-${seq}`;
      await createHook(victim.runId, `hook_v_${seq}`, token);
      const results = await Promise.allSettled(
        claimers.map((run, i) => createHook(run.runId, `hook_c${i}_${seq}`, token, true)),
      );
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
      const owner = await storage.hooks.getByToken(token);
      const disposals = await Promise.all(
        [victim, ...claimers].map(
          async (run) =>
            (await logOf(run.runId)).filter((e) => e.eventType === 'hook_disposed').length,
        ),
      );
      // Everyone but the final owner was disposed exactly once.
      expect(disposals.reduce((a, b) => a + b, 0)).toBe(3);
      expect(disposals[[victim, ...claimers].findIndex((r) => r.runId === owner.runId)]).toBe(0);
    });
  });

  describe('events.subscribe', () => {
    async function waitFor(condition: () => boolean, label: string) {
      const deadline = Date.now() + 15_000;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    it('replays the tail after a slot, then follows new events in slot order', async () => {
      const run = await createRun();
      const seen: string[] = [];
      const unsubscribe = storage.events.subscribe!(run.runId, 1, (event) => {
        seen.push(event.eventType);
      });
      try {
        await storage.events.create(run.runId, { eventType: 'run_started' });
        await waitFor(() => seen.length === 1, 'run_started');
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: 'sub-step',
          eventData: { stepName: 's', input: [] },
        });
        await storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        });
        await waitFor(() => seen.length === 3, 'later events');
        expect(seen).toEqual(['run_started', 'step_created', 'run_completed']);
      } finally {
        unsubscribe();
      }
    });

    it('starts from slot 0 with run_created and stops after unsubscribe', async () => {
      const run = await createRun();
      const seen: string[] = [];
      const unsubscribe = storage.events.subscribe!(run.runId, 0, (event) => {
        seen.push(event.eventType);
      });
      await waitFor(() => seen.length === 1, 'run_created');
      expect(seen).toEqual(['run_created']);
      unsubscribe();
      unsubscribe();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(seen).toEqual(['run_created']);
    });

    it('reports a failing consumer through onError and stops', async () => {
      const run = await createRun();
      const errors: unknown[] = [];
      const unsubscribe = storage.events.subscribe!(
        run.runId,
        0,
        () => {
          throw new Error('consumer failed');
        },
        { onError: (error) => errors.push(error) },
      );
      try {
        await waitFor(() => errors.length === 1, 'onError');
        await storage.events.create(run.runId, { eventType: 'run_started' });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(errors).toHaveLength(1);
      } finally {
        unsubscribe();
      }
    });
  });

  describe('streams.createWriteSession', () => {
    /** Commits the first batch, then reports it as failed: the reply was lost. */
    function loseFirstReply(real: Firestore): Firestore {
      let armed = true;
      return new Proxy(real, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop, target);
          if (prop !== 'batch' || typeof value !== 'function') {
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return () => {
            const batch = value.call(target) as FirebaseFirestore.WriteBatch;
            return new Proxy(batch, {
              get(inner, name) {
                const member: unknown = Reflect.get(inner, name, inner);
                if (name === 'commit') {
                  return async () => {
                    const result = await inner.commit();
                    if (!armed) return result;
                    armed = false;
                    throw new Error('simulated lost reply');
                  };
                }
                return typeof member === 'function' ? member.bind(inner) : member;
              },
            });
          };
        },
      });
    }
    const text = (chunks: { data: Uint8Array }[]) =>
      chunks.map((chunk) => Buffer.from(chunk.data).toString());

    it('stores groups in order across batch limits and closes the stream', async () => {
      const runId = `wrun_session_${seq}_a`;
      const streamer = createStreamer({ firestore });
      const session = streamer.streams.createWriteSession!(runId, 'out', {
        writerId: 'wrtr_test',
      });
      const first = Array.from({ length: 520 }, (_, i) => `a${i}`);
      await session.write(0, first);
      await session.write(520, ['b0', 'b1']);
      await session.close();
      expect((await streamer.streams.getInfo(runId, 'out')).done).toBe(true);
      const read = await streamer.streams.getChunks(runId, 'out', { limit: 1000 });
      expect(text(read.data)).toEqual([...first, 'b0', 'b1']);
    });

    it('stores a retried group once when the first attempt committed', async () => {
      const runId = `wrun_session_${seq}_b`;
      const session = createStreamer({
        firestore: loseFirstReply(firestore),
      }).streams.createWriteSession!(runId, 'retry', { writerId: 'wrtr_test' });
      await expect(session.write(0, ['x', 'y'])).rejects.toThrow('simulated lost reply');
      await session.write(0, ['x', 'y']);
      await session.write(2, ['z']);
      await session.write(0, ['x', 'y']);
      const read = await createStreamer({ firestore }).streams.getChunks(runId, 'retry');
      expect(text(read.data)).toEqual(['x', 'y', 'z']);
    });

    it('refuses a gap and a write after close', async () => {
      const runId = `wrun_session_${seq}_c`;
      const session = createStreamer({ firestore }).streams.createWriteSession!(runId, 'gap', {
        writerId: 'wrtr_test',
      });
      await expect(session.write(3, ['late'])).rejects.toThrow('Expected stream chunk sequence 0');
      await session.close();
      await expect(session.write(0, ['after'])).rejects.toThrow('closed');
    });
  });

  describe('runs.getMany and waitForTerminalStatus', () => {
    it('answers in input order with null for a missing run and honours resolveData', async () => {
      const a = await createRun();
      const b = await createRun();
      const missing = 'wrun_does_not_exist';
      const many = await storage.runs.getMany!([b.runId, missing, a.runId, b.runId]);
      expect(many.map((run) => run?.runId ?? null)).toEqual([b.runId, null, a.runId, b.runId]);
      const bare = await storage.runs.getMany!([a.runId], { resolveData: 'none' });
      expect(bare[0]).not.toHaveProperty('input');
      expect(await storage.runs.getMany!([])).toEqual([]);
    });

    it('returns a terminal run at once and a running one when the budget ends', async () => {
      const run = await createRun();
      const started = Date.now();
      const snapshot = await storage.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 400 });
      expect(snapshot.status).toBe('pending');
      expect(Date.now() - started).toBeGreaterThanOrEqual(350);
      await storage.events.create(run.runId, { eventType: 'run_started' });
      const waiting = storage.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await storage.events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: [] },
      });
      const done = await waiting;
      expect(done.status).toBe('completed');
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('fails like get for a missing run', async () => {
      await expect(
        storage.runs.waitForTerminalStatus!('wrun_does_not_exist', { timeoutMs: 100 }),
      ).rejects.toSatisfy((err) => WorkflowRunNotFoundError.is(err));
    });
  });

  describe('runs.getMany and runs.waitForTerminalStatus', () => {
    it('returns runs in input order with null for a missing id and repeats kept', async () => {
      const a = await createRun();
      const b = await createRun();
      const out = await storage.runs.getMany!([b.runId, 'wrun_missing', a.runId, b.runId], {
        resolveData: 'none',
      });
      expect(out.map((run) => run?.runId ?? null)).toEqual([b.runId, null, a.runId, b.runId]);
      expect(out[0]).not.toHaveProperty('input');
    });

    it('returns a non-terminal snapshot at the deadline', async () => {
      const run = await createRun();
      const started = Date.now();
      const snapshot = await storage.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 400 });
      expect(snapshot.status).toBe('pending');
      expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    });

    it('resolves as soon as the run ends and fails for a missing run', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      const waiting = storage.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 10_000 });
      setTimeout(() => {
        void storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        });
      }, 300);
      const done = await waiting;
      expect(done.status).toBe('completed');
      await expect(
        storage.runs.waitForTerminalStatus!('wrun_missing', { timeoutMs: 10 }),
      ).rejects.toSatisfy((err) => WorkflowRunNotFoundError.is(err));
    });
  });

  describe('experimental_snapshots', () => {
    const meta = (cursor: string | null) => ({
      eventsCursor: cursor,
      createdAt: new Date(1_700_000_000_000),
    });
    const bytes = (length: number, seed: number) =>
      Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 251);
    const chunkCount = async (runId: string) =>
      (await firestore.collection('workflow_runs').doc(runId).collection('snapshot_chunks').get())
        .size;

    it('round trips bytes and metadata across several chunks', async () => {
      const run = await createRun();
      expect(await storage.experimental_snapshots!.load(run.runId)).toBeNull();
      const data = bytes(2_500_000, 7);
      await storage.experimental_snapshots!.save(
        run.runId,
        data,
        meta('evnt_0000000000000000000000001'),
      );
      const loaded = await storage.experimental_snapshots!.load(run.runId);
      expect(loaded?.metadata).toMatchObject({ eventsCursor: 'evnt_0000000000000000000000001' });
      expect(Buffer.from(loaded?.data ?? []).equals(Buffer.from(data))).toBe(true);
      expect(await chunkCount(run.runId)).toBe(3);
    });

    it('replaces the previous snapshot and removes its chunks', async () => {
      const run = await createRun();
      await storage.experimental_snapshots!.save(run.runId, bytes(1_900_000, 1), meta('a'));
      await storage.experimental_snapshots!.save(run.runId, bytes(10, 2), meta('b'));
      const loaded = await storage.experimental_snapshots!.load(run.runId);
      expect(loaded?.metadata.eventsCursor).toBe('b');
      expect(loaded?.data).toHaveLength(10);
      expect(await chunkCount(run.runId)).toBe(1);
    });

    it('refuses a missing run, skips a terminal one and deletes idempotently', async () => {
      await expect(
        storage.experimental_snapshots!.save('wrun_missing', bytes(5, 1), meta(null)),
      ).rejects.toSatisfy((err) => WorkflowRunNotFoundError.is(err));
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: [] },
      });
      await storage.experimental_snapshots!.save(run.runId, bytes(5, 1), meta(null));
      expect(await storage.experimental_snapshots!.load(run.runId)).toBeNull();
      await storage.experimental_snapshots!.delete(run.runId);
      await storage.experimental_snapshots!.delete(run.runId);
    });

    it('drops the snapshot when the run ends', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.experimental_snapshots!.save(run.runId, bytes(1_000_000, 3), meta('x'));
      await storage.events.create(run.runId, {
        eventType: 'run_failed',
        eventData: { error: 'boom' },
      });
      expect(await storage.experimental_snapshots!.load(run.runId)).toBeNull();
      expect(await chunkCount(run.runId)).toBe(0);
    });

    it('leaves nothing behind when the run ends between the chunks and the flip', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      let afterFirstBatch: (() => Promise<unknown>) | undefined = () =>
        storage.events.create(run.runId, { eventType: 'run_completed', eventData: { output: [] } });
      const racing = new Proxy(firestore, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop, target);
          if (prop !== 'batch' || typeof value !== 'function') {
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return () => {
            const batch = value.call(target) as FirebaseFirestore.WriteBatch;
            return new Proxy(batch, {
              get(inner, name) {
                const member: unknown = Reflect.get(inner, name, inner);
                if (name !== 'commit') {
                  return typeof member === 'function' ? member.bind(inner) : member;
                }
                return async () => {
                  const result = await inner.commit();
                  const hook = afterFirstBatch;
                  afterFirstBatch = undefined;
                  await hook?.();
                  return result;
                };
              },
            });
          };
        },
      });
      const racer = createStorage({ firestore: racing, deploymentId: 'v5-deployment' });
      await racer.experimental_snapshots!.save(run.runId, bytes(2_000_000, 9), meta('r'));
      expect(await storage.experimental_snapshots!.load(run.runId)).toBeNull();
      expect(await chunkCount(run.runId)).toBe(0);
    });

    it('keeps one consistent snapshot under concurrent saves', async () => {
      const run = await createRun();
      await Promise.all(
        [1, 2, 3, 4].map((n) =>
          storage.experimental_snapshots!.save(run.runId, bytes(950_000 * n, n), meta(`m${n}`)),
        ),
      );
      const loaded = await storage.experimental_snapshots!.load(run.runId);
      const n = Number(loaded?.metadata.eventsCursor?.slice(1));
      expect(Buffer.from(loaded?.data ?? []).equals(Buffer.from(bytes(950_000 * n, n)))).toBe(true);
      expect(await chunkCount(run.runId)).toBe(Math.ceil((950_000 * n + 200) / 900_000));
    });
  });

  describe('runs.deleteDataMany', () => {
    it('reports each outcome and is idempotent', async () => {
      const running = await createRun();
      await storage.events.create(running.runId, { eventType: 'run_started' });
      const finished = await createRun();
      await storage.events.create(finished.runId, { eventType: 'run_started' });
      await storage.events.create(finished.runId, {
        eventType: 'run_completed',
        eventData: { output: ['out'] },
      });

      const request = {
        runIds: [running.runId, finished.runId, 'wrun_01ARZ3NDEKTSV4RRFFQ69G5FAV'],
      };
      const first = await storage.runs.deleteDataMany!(request);
      expect(first.summary).toMatchObject({
        requested: 3,
        deleted: 1,
        skipped: 1,
        notFound: 1,
        alreadyDeleted: 0,
        failed: 0,
      });
      expect(first.results.map((r) => r.outcome)).toEqual(['skipped', 'deleted', 'not_found']);
      const stored = (await storage.runs.get(finished.runId)) as WorkflowRun;
      expect(stored.output).toBeUndefined();
      const expiredAt = stored.expiredAt;
      expect(expiredAt).toBeInstanceOf(Date);

      const second = await storage.runs.deleteDataMany!({ runIds: [finished.runId] });
      expect(second.results[0]?.outcome).toBe('already_deleted');
      const after = (await storage.runs.get(finished.runId)) as WorkflowRun;
      expect(after.expiredAt).toEqual(expiredAt);
    });
  });
});
