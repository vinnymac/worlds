/**
 * Adversarial regression tests for the v5 storage surfaces: terminal-append
 * TOCTOU, Lua slot-mint identity guards, bump-and-report edge counts, the
 * attr_set claim lifecycle, and maxEventsPerRun posture. Race windows are
 * made deterministic with a proxied Redis client that pauses a targeted GET.
 */
import { RedisContainer } from '@testcontainers/redis';
import { EntityConflictError } from '@workflow/errors';
import { eventIdToSlot, SPEC_VERSION_MAX_SUPPORTED } from '@workflow/world';
import { Redis } from 'ioredis';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEventsStorage, createRunsStorage } from '../src/storage.js';

describe('adversarial v5 surfaces (Redis integration)', () => {
  let container: Awaited<ReturnType<RedisContainer['start']>>;
  let redis: Redis;
  let events: ReturnType<typeof createEventsStorage>;
  let runs: ReturnType<typeof createRunsStorage>;

  const keyPrefix = 'workflow:adv:';
  const indexKeyOf = (runId: string) => `${keyPrefix}events:by_run:${runId}`;
  const runKeyOf = (runId: string) => `${keyPrefix}run:${runId}`;

  /** Proxy an ioredis client so a single GET on a matching key pauses after
   * the read returns, exposing the check-then-act window deterministically. */
  function gatedRedis(target: Redis, match: (key: string) => boolean) {
    let armed = false;
    let reachedResolve: () => void;
    let releaseResolve: () => void;
    let reached = new Promise<void>((r) => (reachedResolve = r));
    let release = new Promise<void>((r) => (releaseResolve = r));
    const proxy = new Proxy(target, {
      get(t, p) {
        if (p === 'get') {
          return async (key: string) => {
            const v = await t.get(key);
            if (armed && match(key)) {
              armed = false;
              reachedResolve();
              await release;
            }
            return v;
          };
        }
        const v = Reflect.get(t, p, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as Redis;
    return {
      proxy,
      arm() {
        armed = true;
        reached = new Promise<void>((r) => (reachedResolve = r));
        release = new Promise<void>((r) => (releaseResolve = r));
      },
      reached: () => reached,
      release: () => releaseResolve(),
    };
  }

  async function flush() {
    const keys = await redis.keys(`${keyPrefix}*`);
    if (keys.length > 0) await redis.del(...keys);
  }

  async function createRunningRun() {
    const created = await events.create(null, {
      eventType: 'run_created',
      eventData: { deploymentId: 'd-1', workflowName: 'adv-wf', input: [] },
    });
    const runId = created.run!.runId;
    await events.create(runId, { eventType: 'run_started' }, { skipPreload: true });
    return runId;
  }

  /** Seed a raw v4-era (specVersion 3) run entity, exactly as a 4.x world
   * stored it, optionally with a running step and no events at all. */
  async function seedPreSlotRun(opts?: { withStep?: boolean }) {
    const runId = `wrun_${ulid()}`;
    const now = new Date();
    await redis.set(
      runKeyOf(runId),
      JSON.stringify({
        runId,
        deploymentId: 'd-v4',
        workflowName: 'v4-wf',
        specVersion: 3,
        input: [],
        status: 'running',
        createdAt: now,
        updatedAt: now,
        startedAt: now,
      }),
    );
    if (opts?.withStep) {
      await redis.set(
        `${keyPrefix}step:${runId}:s1`,
        JSON.stringify({
          runId,
          stepId: 's1',
          stepName: 'v4-step',
          input: [],
          status: 'running',
          attempt: 1,
          specVersion: 3,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
        }),
      );
    }
    return runId;
  }

  beforeAll(async () => {
    container = await new RedisContainer('redis:7-alpine').start();
    redis = new Redis(container.getConnectionUrl());
    events = createEventsStorage({ redis, keyPrefix });
    runs = createRunsStorage({ redis, keyPrefix });
  }, 120_000);

  beforeEach(flush);

  afterAll(async () => {
    await redis.quit();
    await container.stop();
  });

  describe('terminal-append TOCTOU', () => {
    it('rejects a pre-validated hook_received that lost a race to run_completed', async () => {
      const runId = await createRunningRun();
      const hookId = 'adv-hook-1';
      await events.create(runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token: 'adv-token-1' },
      });

      // Gate the hook-existence GET inside hook_received validation.
      const gate = gatedRedis(redis, (k) => k === `${keyPrefix}hook:${hookId}`);
      const gatedEvents = createEventsStorage({ redis: gate.proxy, keyPrefix });

      gate.arm();
      const hookAppend = gatedEvents.create(runId, {
        eventType: 'hook_received',
        correlationId: hookId,
        eventData: { payload: { late: true } },
      });
      await gate.reached(); // validation passed, paused before the commit

      const completed = await events.create(runId, {
        eventType: 'run_completed',
        eventData: { output: 'done' },
      });
      expect(completed.run?.status).toBe('completed');

      gate.release();
      // The committing Lua re-reads the run and refuses the stale append.
      await expect(hookAppend).rejects.toThrow(/terminal state/);

      const log = await events.list({ runId });
      expect(log.data.at(-1)?.eventType).toBe('run_completed');
      expect(log.data.some((e) => e.eventType === 'hook_received')).toBe(false);
      const run = await runs.get(runId);
      expect(run.status).toBe('completed');
    });

    it('rejects a pre-validated wait_completed that lost a race to run_completed', async () => {
      const runId = await createRunningRun();
      const waitId = 'adv-wait-1';
      await events.create(runId, {
        eventType: 'wait_created',
        correlationId: waitId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });

      // Gate the wait-entity GET inside wait_completed validation.
      const gate = gatedRedis(redis, (k) => k === `${keyPrefix}wait:${runId}:${waitId}`);
      const gatedEvents = createEventsStorage({ redis: gate.proxy, keyPrefix });

      gate.arm();
      const waitAppend = gatedEvents.create(runId, {
        eventType: 'wait_completed',
        correlationId: waitId,
      });
      await gate.reached(); // validation passed, paused before the commit

      const completed = await events.create(runId, {
        eventType: 'run_completed',
        eventData: { output: 'done' },
      });
      expect(completed.run?.status).toBe('completed');

      gate.release();
      // The committing Lua re-reads the run and refuses the stale completion.
      // EntityConflictError, not RunExpiredError: core's wakeUpRun folds any
      // other refusal into an AggregateError for the caller.
      await expect(waitAppend).rejects.toBeInstanceOf(EntityConflictError);

      const log = await events.list({ runId });
      expect(log.data.at(-1)?.eventType).toBe('run_completed');
      expect(log.data.some((e) => e.eventType === 'wait_completed')).toBe(false);
      const run = await runs.get(runId);
      expect(run.status).toBe('completed');
    });

    it('journals a hook_disposed that lost a race to run_completed instead of tearing the hook out of the log', async () => {
      const runId = await createRunningRun();
      const hookId = 'adv-hook-dispose';
      const token = 'adv-token-dispose';
      await events.create(runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token },
      });

      // Gate the hook-existence GET inside hook_disposed validation, so the
      // disposal is mid-flight when the run seals.
      const gate = gatedRedis(redis, (k) => k === `${keyPrefix}hook:${hookId}`);
      const gatedEvents = createEventsStorage({ redis: gate.proxy, keyPrefix });

      gate.arm();
      const disposal = gatedEvents.create(runId, {
        eventType: 'hook_disposed',
        correlationId: hookId,
        eventData: { token },
      });
      await gate.reached(); // validation passed, paused before the disposal

      // The terminal transition reaps the run's hooks.
      await events.create(runId, { eventType: 'run_completed', eventData: { output: 'done' } });
      gate.release();

      // hook_disposed is replay-origin, not an external delivery: the runtime
      // issues it after terminal transitions by design and both references
      // append it on terminal runs. Fencing it here destroyed the hook and
      // then refused the append, leaving a disposal no reader can see.
      const disposed = await disposal;
      expect(disposed.event?.eventType).toBe('hook_disposed');

      // Entity and event agree: the hook is gone AND its disposal is journaled.
      expect(await redis.get(`${keyPrefix}hook:${hookId}`)).toBeNull();
      expect(await redis.get(`${keyPrefix}hooks:by_token:${token}`)).toBeNull();
      const log = await events.list({ runId });
      expect(log.data.filter((e) => e.eventType === 'hook_disposed')).toHaveLength(1);
      expect(log.data.at(-1)?.eventType).toBe('hook_disposed');
    });

    it('still records run_cancelled on an already-cancelled run (idempotent path unaffected)', async () => {
      const runId = await createRunningRun();
      await events.create(runId, { eventType: 'run_cancelled' });
      const again = await events.create(runId, { eventType: 'run_cancelled' });
      expect(again.event?.eventType).toBe('run_cancelled');
      expect(again.run?.status).toBe('cancelled');
    });
  });

  describe('Lua slot mint identity guards', () => {
    it('gsub rewrites eventData that contains the exact placeholder token (documents the theoretical blast radius; requires per-call ULID prediction)', async () => {
      const runId = `wrun_${ulid()}`;
      const placeholder = `EVNTIDPLACEHOLDER${ulid()}`;
      const payload = JSON.stringify({
        eventType: 'hook_received',
        runId,
        eventId: placeholder,
        eventData: { attackerCopy: placeholder },
      });
      // Orphan log with no run entity: slot 1 is allowed (upstream parity).
      const [committedId] = await (
        redis as Redis & { wfAppendEvent: (...a: string[]) => Promise<[string, number]> }
      ).wfAppendEvent(
        indexKeyOf(runId),
        '__unused__',
        runKeyOf(runId),
        '__unused__',
        `${keyPrefix}hook_resumes:${runId}`,
        `${keyPrefix}in_band:${runId}`,
        `${keyPrefix}events:stream:${runId}`,
        `${keyPrefix}run_expired:${runId}`,
        `${keyPrefix}event:${runId}:`,
        payload,
        placeholder,
        '0',
        '',
        '',
        '0',
        '0',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
      );
      const stored = JSON.parse((await redis.get(`${keyPrefix}event:${runId}:${committedId}`))!);
      expect(stored.eventData.attackerCopy).toBe(committedId);
    });

    it('gsub is inert for Lua pattern magic chars in eventData (subject side)', async () => {
      const runId = await createRunningRun();
      const nasty = 'EVNTIDPLACEHOLDER%1%%(.*)+-[]^$%bxy' + ulid().slice(0, 6);
      const res = await events.create(runId, {
        eventType: 'hook_created',
        correlationId: 'h-magic',
        eventData: { token: `tok-${ulid()}`, metadata: { nasty } },
      });
      const stored = JSON.parse(
        (await redis.get(`${keyPrefix}event:${runId}:${res.event!.eventId}`))!,
      );
      expect(stored.eventData.metadata.nasty).toBe(nasty);
      expect(eventIdToSlot(res.event!.eventId)).not.toBeNull();
    });

    it('refuses to mint slot 1 on a pre-slot run with an empty log, even via routing bypass', async () => {
      // step_completed skips run validation, so the pre-slot router never
      // sees specVersion 3; the empty-log guard reads the run entity instead.
      const runId = await seedPreSlotRun({ withStep: true });
      await expect(
        events.create(runId, {
          eventType: 'step_completed',
          correlationId: 's1',
          eventData: { result: 'x' },
        }),
      ).rejects.toThrow(/identity conflict/);
      expect(await redis.zcard(indexKeyOf(runId))).toBe(0);

      // The legacy path still works for the pre-slot run afterwards.
      const legacy = await events.create(runId, {
        eventType: 'wait_completed',
        correlationId: 'w1',
      });
      expect(legacy.event!.eventId).toMatch(/^wevt_/);
    });

    it('refuses a slot append against a non-empty ULID log under bypass, log unchanged', async () => {
      const runId = await seedPreSlotRun({ withStep: true });
      const legacyId = `wevt_${ulid()}`;
      await redis.set(
        `${keyPrefix}event:${runId}:${legacyId}`,
        JSON.stringify({
          eventType: 'run_created',
          runId,
          eventId: legacyId,
          createdAt: new Date(),
        }),
      );
      await redis.zadd(indexKeyOf(runId), Date.now(), legacyId);
      await expect(
        events.create(runId, {
          eventType: 'step_completed',
          correlationId: 's1',
          eventData: { result: 'x' },
        }),
      ).rejects.toThrow(/identity conflict/);
      expect(await redis.zrange(indexKeyOf(runId), 0, '-1')).toEqual([legacyId]);
    });

    it('keeps concurrent first appends dense with no shared slot', async () => {
      const runId = await createRunningRun();
      const results = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          events.create(runId, {
            eventType: 'hook_created',
            correlationId: `h-${i}`,
            eventData: { token: `t-${i}` },
          }),
        ),
      );
      const slots = results.map((r) => eventIdToSlot(r.event!.eventId)!).sort((a, b) => a - b);
      expect(new Set(slots).size).toBe(16);
      expect(slots).toEqual(Array.from({ length: 16 }, (_, i) => i + 3));
    });
  });

  describe('bump-and-report under adversarial eventCount', () => {
    it('eventCount 0 is bumped AND reports the full skipped span', async () => {
      const runId = await createRunningRun(); // log holds slots 1..2
      const res = await events.create(
        runId,
        { eventType: 'hook_created', correlationId: 'h-zero', eventData: { token: 'tz' } },
        { eventCount: 0 },
      );
      expect(eventIdToSlot(res.event!.eventId)).toBe(3);
      const spanSlots = (res.events ?? []).map((e) => eventIdToSlot(e.eventId));
      expect(spanSlots).toEqual([1, 2]);
      expect(res.hasMore).toBe(false);
      expect(res.cursor).toBeNull();
    });

    it('negative eventCount clamps to 0 and reports as if from slot 1', async () => {
      const runId = await createRunningRun();
      const res = await events.create(
        runId,
        { eventType: 'hook_created', correlationId: 'h-neg', eventData: { token: 'tn' } },
        { eventCount: -5 },
      );
      expect(eventIdToSlot(res.event!.eventId)).toBe(3);
      const spanSlots = (res.events ?? []).map((e) => eventIdToSlot(e.eventId));
      expect(spanSlots).toEqual([1, 2]);
      expect(res.hasMore).toBe(false);
    });

    it('absurdly large eventCount does not corrupt allocation or over-fetch', async () => {
      const runId = await createRunningRun();
      const res = await events.create(
        runId,
        { eventType: 'hook_created', correlationId: 'h-big', eventData: { token: 'tb' } },
        { eventCount: 1_000_000_000_000 },
      );
      expect(eventIdToSlot(res.event!.eventId)).toBe(3);
      expect(res.events).toBeUndefined();
      expect(res.hasMore).toBeUndefined();
    });

    it('eventCount exactly committed-1 reports nothing (fast path)', async () => {
      const runId = await createRunningRun();
      const res = await events.create(
        runId,
        { eventType: 'hook_created', correlationId: 'h-exact', eventData: { token: 'te' } },
        { eventCount: 2 },
      );
      expect(eventIdToSlot(res.event!.eventId)).toBe(3);
      expect(res.events).toBeUndefined();
    });

    it('skipped-span fetch racing 24 concurrent appends reports a consistent span', async () => {
      const runId = await createRunningRun();
      const [stale, ...rest] = await Promise.all([
        events.create(
          runId,
          { eventType: 'hook_created', correlationId: 'h-race', eventData: { token: 'tr' } },
          { eventCount: 1 },
        ),
        ...Array.from({ length: 24 }, (_, i) =>
          events.create(runId, {
            eventType: 'hook_created',
            correlationId: `h-r${i}`,
            eventData: { token: `trr-${i}` },
          }),
        ),
      ]);
      expect(rest).toHaveLength(24);
      const committed = eventIdToSlot(stale.event!.eventId)!;
      if (committed > 2) {
        // The reported span must be exactly slots 2..committed-1 regardless
        // of appends landing above `committed` mid-fetch.
        const spanSlots = (stale.events ?? []).map((e) => eventIdToSlot(e.eventId)!);
        expect(spanSlots).toEqual(Array.from({ length: committed - 2 }, (_, i) => i + 2));
        expect(stale.hasMore).toBe(false);
        expect(stale.cursor).toBeNull();
      }
    });
  });

  describe('attr_set claim lifecycle + setAttributes contention', () => {
    it('a failed attr_set leaves no claim behind; the retry applies cleanly', async () => {
      const runId = await createRunningRun();

      // Poison every CAS attempt: after each runKey GET inside attr_set,
      // touch the run so the digest never matches.
      let poison = false;
      let touches = 0;
      const proxy = new Proxy(redis, {
        get(t, p) {
          if (p === 'get') {
            return async (key: string) => {
              const v = await t.get(key);
              if (poison && key === runKeyOf(runId) && v) {
                const run = JSON.parse(v);
                run.updatedAt = new Date(Date.now() + ++touches).toISOString();
                await t.set(runKeyOf(runId), JSON.stringify(run));
              }
              return v;
            };
          }
          const v = Reflect.get(t, p, t);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      }) as Redis;
      const poisonedEvents = createEventsStorage({ redis: proxy, keyPrefix });

      poison = true;
      await expect(
        poisonedEvents.create(runId, {
          eventType: 'attr_set',
          correlationId: 'attr-corr-1',
          eventData: { changes: [{ key: 'k1', value: 'v1' }], writer: { type: 'workflow' } },
        }),
      ).rejects.toThrow(/Concurrent update contention/);
      poison = false;

      // Claim, CAS, and event are one atomic script: exhaustion left nothing.
      expect(await redis.get(`${keyPrefix}attr_claim:${runId}:attr-corr-1`)).toBeNull();

      const retried = await events.create(runId, {
        eventType: 'attr_set',
        correlationId: 'attr-corr-1',
        eventData: { changes: [{ key: 'k1', value: 'v1' }], writer: { type: 'workflow' } },
      });
      expect(retried.run?.attributes?.k1).toBe('v1');
      expect(retried.event?.eventType).toBe('attr_set');
      const run = await runs.get(runId);
      expect(run.attributes?.k1).toBe('v1');
    });

    it('a genuine duplicate attr_set still dedups', async () => {
      const runId = await createRunningRun();
      const first = await events.create(runId, {
        eventType: 'attr_set',
        correlationId: 'attr-dup',
        eventData: { changes: [{ key: 'k', value: 'v' }], writer: { type: 'workflow' } },
      });
      expect(first.run?.attributes?.k).toBe('v');
      await expect(
        events.create(runId, {
          eventType: 'attr_set',
          correlationId: 'attr-dup',
          eventData: { changes: [{ key: 'k', value: 'v2' }], writer: { type: 'workflow' } },
        }),
      ).rejects.toThrow(/already exists/);
      const run = await runs.get(runId);
      expect(run.attributes?.k).toBe('v');
      // Exactly one attr_set event landed.
      const log = await events.list({ runId });
      expect(log.data.filter((e) => e.eventType === 'attr_set')).toHaveLength(1);
    });

    it('experimentalSetAttributes refuses a run stamped beyond the supported spec', async () => {
      const runId = `wrun_${ulid()}`;
      const now = new Date();
      await redis.set(
        runKeyOf(runId),
        JSON.stringify({
          runId,
          deploymentId: 'd-next',
          workflowName: 'future-wf',
          specVersion: SPEC_VERSION_MAX_SUPPORTED + 1,
          input: [],
          status: 'running',
          createdAt: now,
          updatedAt: now,
          startedAt: now,
        }),
      );
      await expect(
        runs.experimentalSetAttributes!(runId, [{ key: 'k', value: 'v' }]),
      ).rejects.toThrow(/requires spec version/);
      // Nothing was mutated.
      expect(JSON.parse((await redis.get(runKeyOf(runId)))!).attributes).toBeUndefined();
    });

    it('8-way experimentalSetAttributes contention with conflicting keys converges', async () => {
      const runId = await createRunningRun();
      const outcomes = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) =>
          runs.experimentalSetAttributes!(runId, [
            { key: 'shared', value: `w${i}` },
            { key: `own-${i}`, value: `v${i}` },
          ]),
        ),
      );
      const failed = outcomes.filter((o) => o.status === 'rejected');
      expect(failed).toEqual([]);
      const run = await runs.get(runId);
      for (let i = 0; i < 8; i++) {
        expect(run.attributes?.[`own-${i}`]).toBe(`v${i}`);
      }
      expect(run.attributes?.shared).toMatch(/^w[0-7]$/);
    });
  });

  describe('maxEventsPerRun posture', () => {
    it('the limit is reported to the runtime, not enforced by storage', async () => {
      const limited = createEventsStorage({ redis, keyPrefix, maxEventsPerRun: 3 });
      const created = await limited.create(null, {
        eventType: 'run_created',
        eventData: { deploymentId: 'd', workflowName: 'wf-limit', input: [] },
      });
      expect(created.maxEvents).toBe(3);
      const runId = created.run!.runId;
      await limited.create(runId, { eventType: 'run_started' }, { skipPreload: true });

      // Past the advertised ceiling, storage keeps accepting: enforcement is
      // the runtime's job (world-vercel posture), so no boundary race exists.
      const burst = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          limited.create(runId, {
            eventType: 'hook_created',
            correlationId: `hl-${i}`,
            eventData: { token: `tl-${i}` },
          }),
        ),
      );
      expect(burst.every((r) => r.event)).toBe(true);
      expect(await redis.zcard(indexKeyOf(runId))).toBe(12);
    });
  });
});
