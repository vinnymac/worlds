import { RedisContainer } from '@testcontainers/redis';
import { describeStorageContract } from '@fantasticfour/testing';
import { atomicStartHookConformance } from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import {
  EntityConflictError,
  InBandSupersededError,
  RunNotSupportedError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import { slotToEventId, type Event, type WorkflowRun } from '@workflow/world';
import { Redis } from 'ioredis';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createSnapshotsStorage,
  createStepsStorage,
} from '../src/storage.js';
import { capabilities } from '../src/capabilities.js';
import { createEventFeed, type EventFeed } from '../src/event-feed.js';
import { createStreamer } from '../src/streamer.js';

describe('stable v5 contract (Redis integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<RedisContainer['start']>>;
  let redis: Redis;
  let runs: ReturnType<typeof createRunsStorage>;
  let steps: ReturnType<typeof createStepsStorage>;
  let events: ReturnType<typeof createEventsStorage>;
  let hooks: ReturnType<typeof createHooksStorage>;
  let streamer: ReturnType<typeof createStreamer>;

  const keyPrefix = 'workflow:v5:';
  const bytes = (...values: number[]) => new Uint8Array(values);

  beforeAll(async () => {
    container = await new RedisContainer('redis:8-alpine').start();
    redis = new Redis(container.getConnectionUrl());
    const config = { redis, keyPrefix };
    runs = createRunsStorage(config);
    steps = createStepsStorage(config);
    events = createEventsStorage(config);
    hooks = createHooksStorage(config);
    streamer = createStreamer(config);
  }, 120_000);

  beforeEach(async () => {
    const keys = await redis.keys(`${keyPrefix}*`);
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    await streamer?.closeStreamer();
    redis?.disconnect();
    await container?.stop();
  });

  describeStorageContract(() => ({ events, runs, steps }));

  const actualNow = Date.now;
  atomicStartHookConformance({
    name: 'redis',
    storage: () => ({ events, runs, hooks }),
    capabilities: () => capabilities,
    newRunId: () => `wrun_${ulid(Date.now())}`,
    secondEvents: () => createEventsStorage({ redis, keyPrefix }),
    // Admission and retention both read the client clock.
    retentionReadsAdvanceClock: true,
    advanceClock(ms) {
      if (ms === 0) vi.useRealTimers();
      else {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(actualNow() + ms);
      }
    },
  });

  inBandFenceConformance({
    name: 'redis',
    events: () => events,
    capabilities: () => capabilities,
    newRunId: () => `wrun_${ulid(Date.now())}`,
    atRunCreation: 1,
    secondEvents: () => createEventsStorage({ redis, keyPrefix }),
  });

  async function startedRun(attributes?: Record<string, string>): Promise<WorkflowRun> {
    const created = await events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'd',
        workflowName: 'wf',
        input: bytes(1),
        ...(attributes ? { attributes, allowReservedAttributes: true as const } : {}),
      },
    });
    const run = created.run;
    if (!run) throw new Error('run_created returned no run');
    await events.create(run.runId, { eventType: 'run_started' });
    return run;
  }

  async function runningStep(runId: string, stepId: string): Promise<void> {
    await events.create(runId, {
      eventType: 'step_created',
      correlationId: stepId,
      eventData: { stepName: 's', input: bytes(2) },
    });
    await events.create(runId, { eventType: 'step_started', correlationId: stepId });
  }

  async function allEvents(runId: string): Promise<Event[]> {
    return (await events.list({ runId, pagination: { limit: 1000 } })).data;
  }

  const hasData = (event: Event) => 'eventData' in event && event.eventData !== undefined;

  it("omits the step input key under 'skip-step-inputs', not just its value", async () => {
    const run = await startedRun();
    await runningStep(run.runId, 'step_skip');
    const page = await events.list({
      runId: run.runId,
      resolveData: 'skip-step-inputs',
      pagination: { limit: 1000 },
    });
    const stepCreated = page.data.find((e) => e.eventType === 'step_created');
    expect(stepCreated?.eventData).toEqual({ stepName: 's' });
    expect(stepCreated?.eventData).not.toHaveProperty('input');
  });

  describe('single-orchestrator (spec 9) runs', () => {
    async function spec9Run(): Promise<string> {
      const created = await events.create(null, {
        eventType: 'run_created',
        specVersion: 9,
        eventData: { deploymentId: 'd', workflowName: 'wf', input: bytes(1) },
      });
      const runId = created.run?.runId;
      if (!runId) throw new Error('run_created returned no run');
      await events.create(
        runId,
        { eventType: 'run_started' },
        { inBand: true, expectedSeqInBand: 1 },
      );
      return runId;
    }

    it('logs a lazy step start as one step_started that keeps its input', async () => {
      const runId = await spec9Run();
      const started = await events.create(
        runId,
        {
          eventType: 'step_started',
          correlationId: 'step_lazy',
          eventData: { stepName: 's', input: bytes(3) },
        },
        { inBand: true, expectedSeqInBand: 2 },
      );
      expect(started.stepCreated).toBe(true);
      const log = await allEvents(runId);
      expect(log.map((e) => e.eventType)).toEqual(['run_created', 'run_started', 'step_started']);
      expect(log[2]?.eventData).toMatchObject({ stepName: 's', input: bytes(3) });
      expect((await events.list({ runId })).snapshot).toEqual({ seq: 3, seqInBand: 3 });
    });

    it('refuses a stale in-band terminal transition and leaves the run running', async () => {
      const runId = await spec9Run();
      const stale = await events
        .create(
          runId,
          { eventType: 'run_completed', eventData: { output: bytes(4) } },
          { inBand: true, expectedSeqInBand: 1 },
        )
        .catch((err: unknown) => err);
      expect(stale).toBeInstanceOf(InBandSupersededError);
      expect(stale).toMatchObject({ seq: 2, seqInBand: 2 });
      expect((await runs.get(runId)).status).toBe('running');
      expect((await allEvents(runId)).map((e) => e.eventType)).toEqual([
        'run_created',
        'run_started',
      ]);
    });

    it('answers a stale writer with supersession before any entity refusal', async () => {
      const runId = await spec9Run();
      const lazyStart = {
        eventType: 'step_started',
        correlationId: 'step_twice',
        eventData: { stepName: 's', input: bytes(3) },
      } as const;
      await events.create(runId, lazyStart, { inBand: true, expectedSeqInBand: 2 });
      const stale = await events
        .create(runId, lazyStart, { inBand: true, expectedSeqInBand: 2 })
        .catch((err: unknown) => err);
      expect(stale).toBeInstanceOf(InBandSupersededError);
      expect(stale).toMatchObject({ seq: 3, seqInBand: 3 });
    });

    describe('late wait completion', () => {
      const waitCreated = {
        eventType: 'wait_created',
        correlationId: 'wait_late',
        eventData: { resumeAt: new Date(Date.now() + 1_000) },
      } as const;
      const waitCompleted = { eventType: 'wait_completed', correlationId: 'wait_late' } as const;
      const inBand = (expectedSeqInBand: number) => ({ inBand: true, expectedSeqInBand });

      /** A spec 9 run that ended at slot 4 with wait_late still pending. */
      async function endedWithPendingWait(): Promise<string> {
        const runId = await spec9Run();
        await events.create(runId, waitCreated, inBand(2));
        await events.create(
          runId,
          { eventType: 'run_completed', eventData: { output: bytes(4) } },
          inBand(3),
        );
        return runId;
      }

      it('accepts the in-band completion at the next slot, once', async () => {
        const runId = await endedWithPendingWait();
        const late = await events.create(runId, waitCompleted, inBand(4));
        expect(late.event).toMatchObject({
          eventType: 'wait_completed',
          eventId: slotToEventId(5),
        });
        expect((await events.list({ runId })).snapshot).toEqual({ seq: 5, seqInBand: 5 });
        await expect(events.create(runId, waitCompleted, inBand(5))).rejects.toBeInstanceOf(
          EntityConflictError,
        );
        expect((await events.list({ runId })).snapshot).toEqual({ seq: 5, seqInBand: 5 });
      });

      it('refuses a stale fence and an out-of-band completion without a slot', async () => {
        const runId = await endedWithPendingWait();
        const stale = await events
          .create(runId, waitCompleted, inBand(3))
          .catch((err: unknown) => err);
        expect(stale).toBeInstanceOf(InBandSupersededError);
        expect(stale).toMatchObject({ seq: 4, seqInBand: 4 });
        const outOfBand = await events.create(runId, waitCompleted).catch((err: unknown) => err);
        expect(outOfBand).toBeInstanceOf(WorkflowWorldError);
        expect(outOfBand).toMatchObject({ status: 409, code: 'wait-completion-in-band-only' });
        expect((await events.list({ runId })).snapshot).toEqual({ seq: 4, seqInBand: 4 });
      });

      it('refuses a completion for a wait that was never created', async () => {
        const runId = await spec9Run();
        await events.create(
          runId,
          { eventType: 'run_completed', eventData: { output: bytes(4) } },
          inBand(2),
        );
        await expect(
          events.create(runId, { ...waitCompleted, correlationId: 'wait_never' }, inBand(3)),
        ).rejects.toBeInstanceOf(WorkflowWorldError);
        expect((await events.list({ runId })).snapshot).toEqual({ seq: 3, seqInBand: 3 });
      });

      it('keeps refusing wait_created on the ended run', async () => {
        const runId = await endedWithPendingWait();
        await expect(
          events.create(runId, { ...waitCreated, correlationId: 'wait_after' }, inBand(4)),
        ).rejects.toBeInstanceOf(EntityConflictError);
      });

      it('leaves spec 8 runs refusing a completion after the run ended', async () => {
        const run = await startedRun();
        await events.create(run.runId, waitCreated);
        await events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: bytes(4) },
        });
        await expect(events.create(run.runId, waitCompleted)).rejects.toBeInstanceOf(
          WorkflowWorldError,
        );
        expect((await allEvents(run.runId)).map((e) => e.eventType)).toEqual([
          'run_created',
          'run_started',
          'wait_created',
          'run_completed',
        ]);
      });

      it('refuses a wait_created whose run ended after the check, inside the script', async () => {
        const run = await startedRun();
        const scripted = redis as Redis & { wfCreateWaitWithEvent: (...args: string[]) => unknown };
        const original = scripted.wfCreateWaitWithEvent;
        const spy = vi
          .spyOn(scripted, 'wfCreateWaitWithEvent')
          .mockImplementationOnce(async (...args: string[]) => {
            await events.create(run.runId, {
              eventType: 'run_completed',
              eventData: { output: bytes(4) },
            });
            return original.apply(redis, args);
          });
        try {
          await expect(events.create(run.runId, waitCreated)).rejects.toBeInstanceOf(
            EntityConflictError,
          );
          expect(spy).toHaveBeenCalledOnce();
        } finally {
          spy.mockRestore();
        }
        expect((await allEvents(run.runId)).map((e) => e.eventType)).toEqual([
          'run_created',
          'run_started',
          'run_completed',
        ]);
      });
    });

    it('refuses runs stamped beyond spec 10', async () => {
      await expect(
        events.create(null, {
          eventType: 'run_created',
          specVersion: 11,
          eventData: { deploymentId: 'd', workflowName: 'wf', input: bytes(1) },
        }),
      ).rejects.toBeInstanceOf(RunNotSupportedError);
    });
  });

  describe('rate limits (spec 10)', () => {
    async function rateRun(specVersion = 10): Promise<string> {
      const created = await events.create(null, {
        eventType: 'run_created',
        specVersion,
        eventData: { deploymentId: 'd', workflowName: 'wf', input: bytes(1) },
      });
      const runId = created.run?.runId;
      if (!runId) throw new Error('run_created returned no run');
      await events.create(
        runId,
        { eventType: 'run_started' },
        { inBand: true, expectedSeqInBand: 1 },
      );
      return runId;
    }

    const reserve = (key: string, expiresAt = new Date(Date.now() + 60_000)) =>
      ({
        eventType: 'rate_created',
        correlationId: 'rl_1',
        eventData: { key, limit: 1, periodMs: 20_000, expiresAt },
      }) as const;
    const inBand = (expectedSeqInBand: number) => ({ inBand: true, expectedSeqInBand });

    it('reserves a shared key once, refuses stale and early writes, and wakes on time', async () => {
      const [a, b] = await Promise.all([rateRun(), rateRun()]);
      const key = `shared-${ulid()}`;
      const stale = await events.create(a, reserve(key), inBand(1)).catch((err: unknown) => err);
      expect(stale).toBeInstanceOf(InBandSupersededError);

      const decided = await Promise.all(
        [a, b].map((runId) => events.create(runId, reserve(key), inBand(2))),
      );
      expect(decided.map((r) => r.event?.eventType).sort()).toEqual([
        'rate_acquired',
        'rate_created',
      ]);
      const waiting = decided.find((r) => r.event?.eventType === 'rate_created')?.event;
      const acquireAt = waiting?.eventType === 'rate_created' && waiting.eventData.acquireAt;
      if (!waiting || !acquireAt) throw new Error('expected one reservation to wait');
      const { runId } = waiting;
      expect(acquireAt.getTime()).toBeGreaterThan(Date.now() + 15_000);

      const wake = {
        eventType: 'rate_acquired',
        correlationId: 'rl_1',
        eventData: { createdSlot: 3, acquireAt: new Date(0) },
      } as const;
      const early = await events.create(runId, wake, inBand(3)).catch((err: unknown) => err);
      expect(early).toBeInstanceOf(TooEarlyError);
      expect((early as TooEarlyError).retryAfter).toBeGreaterThan(0);
      expect((await events.list({ runId })).snapshot).toEqual({ seq: 3, seqInBand: 3 });

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(acquireAt);
        const acquired = await events.create(runId, wake, inBand(3));
        expect(acquired.event).toMatchObject({
          eventType: 'rate_acquired',
          eventData: { acquireAt, createdSlot: 3 },
        });
        await expect(events.create(runId, wake, inBand(4))).rejects.toBeInstanceOf(
          EntityConflictError,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails a call whose deadline comes before its slot', async () => {
      const [a, b] = await Promise.all([rateRun(), rateRun()]);
      const key = `deadline-${ulid()}`;
      await events.create(a, reserve(key), inBand(2));
      const failed = await events.create(b, reserve(key, new Date(Date.now() + 1_000)), inBand(2));
      expect(failed.event).toMatchObject({
        eventType: 'rate_failed',
        eventData: { reason: 'max_wait' },
      });
      // The failure reserved nothing, so a third caller waits one period.
      const next = await events.create(await rateRun(), reserve(key), inBand(2));
      const nextAt = next.event?.eventType === 'rate_created' && next.event.eventData.acquireAt;
      expect(nextAt && nextAt.getTime()).toBeLessThan(Date.now() + 21_000);
    });

    it('refuses rate writes the World does not own or cannot honour', async () => {
      const runId = await rateRun();
      const key = `refused-${ulid()}`;
      const status = (err: unknown) => (err instanceof WorkflowWorldError ? err.status : err);
      expect(await events.create(runId, reserve(key)).catch(status)).toBe(400);
      expect(await events.create(await rateRun(9), reserve(key), inBand(2)).catch(status)).toBe(
        400,
      );
      expect(await events.create(runId, reserve('$reserved'), inBand(2)).catch(status)).toBe(400);
      // A wire request the types forbid: only the World decides a failure.
      const forged = {
        eventType: 'rate_failed',
        correlationId: 'rl_1',
        eventData: { key, limit: 1, periodMs: 1, expiresAt: new Date(), reason: 'max_wait' },
      } as unknown as Parameters<typeof events.create>[1];
      expect(await events.create(runId, forged, inBand(2)).catch(status)).toBe(400);

      await events.create(runId, reserve(key), inBand(2));
      await expect(events.create(runId, reserve(key), inBand(3))).rejects.toBeInstanceOf(
        EntityConflictError,
      );
      expect((await allEvents(runId)).map((e) => e.eventType)).toEqual([
        'run_created',
        'run_started',
        'rate_acquired',
      ]);
    });
  });

  describe('events.subscribe', () => {
    let feed: EventFeed;
    let subscribing: ReturnType<typeof createEventsStorage>;

    beforeAll(() => {
      feed = createEventFeed(redis);
      subscribing = createEventsStorage({ redis, keyPrefix, feed });
    });
    afterAll(() => feed.close());

    function collect(runId: string, afterSlot: number) {
      const seen: Event[] = [];
      const errors: unknown[] = [];
      const subscribe = subscribing.subscribe;
      if (!subscribe) throw new Error('events.subscribe is not offered');
      const stop = subscribe(runId, afterSlot, (event) => seen.push(event), {
        onError: (error) => errors.push(error),
      });
      return { seen, errors, stop };
    }

    it('is offered only with a feed', () => {
      expect(events.subscribe).toBeUndefined();
      expect(subscribing.subscribe).toBeTypeOf('function');
    });

    it('delivers committed and later slots in order with full data', async () => {
      const run = await startedRun();
      const sub = collect(run.runId, 1);
      await vi.waitFor(() => expect(sub.seen).toHaveLength(1));
      await runningStep(run.runId, 'step_feed');
      await vi.waitFor(() => expect(sub.seen).toHaveLength(3));
      sub.stop();
      expect(sub.seen.map((e) => e.eventId)).toEqual(
        (await allEvents(run.runId)).slice(1).map((e) => e.eventId),
      );
      expect(sub.seen[1]?.eventData).toMatchObject({ input: bytes(2) });
      expect(sub.errors).toEqual([]);
    });

    it('calls nothing after unsubscribe returns', async () => {
      const run = await startedRun();
      const sub = collect(run.runId, 2);
      sub.stop();
      sub.stop();
      await runningStep(run.runId, 'step_after_stop');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sub.seen).toEqual([]);
    });

    it('reports a dropped connection through onError', async () => {
      const run = await startedRun();
      const sub = collect(run.runId, 2);
      await vi.waitFor(async () =>
        expect(await redis.pubsub('NUMSUB', `${keyPrefix}events:by_run:${run.runId}`)).toEqual([
          `${keyPrefix}events:by_run:${run.runId}`,
          1,
        ]),
      );
      await redis.call('CLIENT', 'KILL', 'TYPE', 'pubsub');
      await vi.waitFor(() => expect(sub.errors).toHaveLength(1));
      await runningStep(run.runId, 'step_after_drop');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sub.seen).toEqual([]);
    });
  });

  describe('bulk run APIs', () => {
    it('getMany keeps input order and answers null for a missing run', async () => {
      const a = await startedRun();
      const b = await startedRun();
      const getMany = runs.getMany;
      if (!getMany) throw new Error('runs.getMany is not offered');
      const found = await getMany([b.runId, 'wrun_missing', a.runId, b.runId], {
        resolveData: 'none',
      });
      expect(found.map((run) => run?.runId ?? null)).toEqual([b.runId, null, a.runId, b.runId]);
      expect(found[0]?.input).toBeUndefined();
      expect((await getMany([a.runId]))[0]?.input).toEqual(bytes(1));
      expect(await getMany([])).toEqual([]);
    });

    it('waitForTerminalStatus wakes on the terminal commit, well before its poll', async () => {
      const feed = createEventFeed(redis);
      const waiting = createRunsStorage({ redis, keyPrefix, feed });
      const run = await startedRun();
      const wait = waiting.waitForTerminalStatus;
      if (!wait) throw new Error('runs.waitForTerminalStatus is not offered');
      const started = Date.now();
      const settled = wait(run.runId, { timeoutMs: 5000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: bytes(9) },
      });
      const finished = await settled;
      expect(finished.status).toBe('completed');
      expect(Date.now() - started).toBeLessThan(800);
      await feed.close();
    });

    it('waitForTerminalStatus returns the live snapshot at its budget or abort', async () => {
      const run = await startedRun();
      const wait = runs.waitForTerminalStatus;
      if (!wait) throw new Error('runs.waitForTerminalStatus is not offered');
      const started = Date.now();
      expect((await wait(run.runId, { timeoutMs: 300 })).status).toBe('running');
      expect(Date.now() - started).toBeLessThan(1000);
      const aborted = new AbortController();
      setTimeout(() => aborted.abort(), 50);
      const before = Date.now();
      expect((await wait(run.runId, { timeoutMs: 5000, signal: aborted.signal })).status).toBe(
        'running',
      );
      expect(Date.now() - before).toBeLessThan(1500);
      await expect(wait('wrun_missing', { timeoutMs: 100 })).rejects.toBeInstanceOf(
        WorkflowRunNotFoundError,
      );
    });

    it('cancelMany reports one outcome per run in order with a summary', async () => {
      const running = await startedRun();
      const done = await startedRun();
      await events.create(done.runId, {
        eventType: 'run_completed',
        eventData: { output: bytes(3) },
      });
      const cancelled = await startedRun();
      await events.create(cancelled.runId, { eventType: 'run_cancelled' });
      const cancelMany = runs.cancelMany;
      if (!cancelMany) throw new Error('runs.cancelMany is not offered');
      const result = await cancelMany({
        runIds: [running.runId, done.runId, cancelled.runId, 'wrun_missing'],
        cancelReason: 'bulk',
      });
      expect(result.results).toEqual([
        { runId: running.runId, outcome: 'cancelled' },
        { runId: done.runId, outcome: 'not_cancellable', status: 'completed' },
        { runId: cancelled.runId, outcome: 'already_cancelled' },
        { runId: 'wrun_missing', outcome: 'not_found' },
      ]);
      expect(result.summary).toEqual({
        requested: 4,
        cancelled: 1,
        alreadyCancelled: 1,
        notCancellable: 1,
        notFound: 1,
        failed: 0,
      });
      expect((await runs.get(running.runId)).status).toBe('cancelled');
      const log = await allEvents(running.runId);
      expect(log.at(-1)).toMatchObject({
        eventType: 'run_cancelled',
        eventData: { cancelReason: 'bulk' },
      });
      await expect(cancelMany({ runIds: [] })).rejects.toThrow();
    });
  });

  describe('streams.createWriteSession', () => {
    it('orders session chunks across two writers and closes after them', async () => {
      const run = await startedRun();
      const second = createStreamer({ redis, keyPrefix });
      try {
        const writer = streamer.streams.createWriteSession?.(run.runId, 'ordered', {
          writerId: 'wrtr_a',
        });
        const other = second.streams.createWriteSession?.(run.runId, 'ordered', {
          writerId: 'wrtr_b',
        });
        if (!writer || !other) throw new Error('Stream write sessions are unavailable');

        const reader = (await streamer.streams.get(run.runId, 'ordered')).getReader();
        try {
          const first = writer.write(0, [bytes(1), bytes(2)]);
          const parallel = other.write(0, [bytes(4), bytes(5)]);
          await Promise.all([first, parallel]);
          const last = writer.write(2, [bytes(3)]);
          await Promise.all([last, writer.close()]);
          const seen: number[] = [];
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            seen.push(...value);
          }
          expect(seen).toHaveLength(5);
          expect(seen.filter((value) => value <= 3)).toEqual([1, 2, 3]);
          expect(seen.filter((value) => value > 3)).toEqual([4, 5]);
          await expect(writer.write(3, ['closed'])).rejects.toThrow('closed');
        } finally {
          await reader.cancel();
        }
      } finally {
        await second.closeStreamer();
      }
    });

    it('refuses a chunk sequence gap and writes nothing for it', async () => {
      const run = await startedRun();
      const writer = streamer.streams.createWriteSession?.(run.runId, 'gap', {
        writerId: 'wrtr_gap',
      });
      if (!writer) throw new Error('Stream write sessions are unavailable');
      await writer.write(0, [bytes(1)]);
      await expect(writer.write(2, [bytes(3)])).rejects.toThrow('Expected stream chunk sequence 1');
      await writer.write(1, [bytes(2)]);
      await writer.close();
      const chunks = await streamer.streams.getChunks(run.runId, 'gap');
      expect(chunks.done).toBe(true);
      expect(chunks.data.map((c) => [...c.data])).toEqual([[1], [2]]);
    });

    it('commits a group in one script call', async () => {
      const run = await startedRun();
      await streamer.streams.write(run.runId, 'warm', bytes(0));
      const before = await redis.info('commandstats');
      await streamer.streams.writeMulti?.(run.runId, 'group', [bytes(1), bytes(2), bytes(3)]);
      const after = await redis.info('commandstats');
      const calls = (info: string, command: string) =>
        Number(new RegExp(`cmdstat_${command}:calls=(\\d+)`).exec(info)?.[1] ?? 0);
      expect(calls(after, 'evalsha') + calls(after, 'eval')).toBe(
        calls(before, 'evalsha') + calls(before, 'eval') + 1,
      );
      expect(calls(after, 'xadd') - calls(before, 'xadd')).toBe(3);
      expect(calls(after, 'publish') - calls(before, 'publish')).toBe(3);
      expect(await streamer.streams.list(run.runId)).toEqual(
        expect.arrayContaining(['warm', 'group']),
      );
    });
  });

  describe('streams.get', () => {
    it('replays chunks a reader missed while its subscriber reconnected', async () => {
      const run = await startedRun();
      const reader = (await streamer.streams.get(run.runId, 'resumed')).getReader();
      try {
        await streamer.streams.write(run.runId, 'resumed', bytes(1));
        expect((await reader.read()).value).toEqual(bytes(1));
        await redis.call('CLIENT', 'KILL', 'TYPE', 'pubsub');
        await streamer.streams.writeMulti?.(run.runId, 'resumed', [bytes(2), bytes(3)]);
        await streamer.streams.close(run.runId, 'resumed');
        const seen: number[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          seen.push(...value);
        }
        expect(seen).toEqual([2, 3]);
      } finally {
        await reader.cancel();
      }
    });
  });

  describe('dynamic workflow code', () => {
    it('persists inline code on the run and keeps it out of the event log', async () => {
      const created = await events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'd',
          workflowName: 'wf',
          input: bytes(1),
          dynamicWorkflowCode: 'export default 1',
        },
      });
      const runId = created.run?.runId ?? '';
      expect(created.run?.dynamicWorkflowCode).toBe('export default 1');
      expect((await runs.get(runId)).dynamicWorkflowCode).toBe('export default 1');
      expect((await runs.get(runId, { resolveData: 'none' })).dynamicWorkflowCode).toBeUndefined();
      const [runCreated] = await allEvents(runId);
      expect(runCreated?.eventType).toBe('run_created');
      expect(JSON.stringify(runCreated)).not.toContain('export default 1');
    });

    it('refuses a deferred code ref it cannot resolve', async () => {
      await expect(
        events.create(null, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'd',
            workflowName: 'wf',
            input: bytes(1),
            dynamicWorkflowCodeRef: 'ref',
          },
        }),
      ).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('run lifecycle', () => {
    it('refuses run_started on a finished run', async () => {
      const run = await startedRun();
      await events.create(run.runId, { eventType: 'run_cancelled' });
      await expect(events.create(run.runId, { eventType: 'run_started' })).rejects.toMatchObject({
        name: 'RunExpiredError',
      });
    });

    it('releases hooks when the run finishes, in the same commit', async () => {
      const run = await startedRun();
      await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-1',
        eventData: { token: 'release-me' },
      });
      await events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: bytes(3) },
      });
      await expect(hooks.getByToken('release-me')).rejects.toMatchObject({
        name: 'HookNotFoundError',
      });
      // The token is free for another run.
      const next = await startedRun();
      const claimed = await events.create(next.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-2',
        eventData: { token: 'release-me' },
      });
      expect(claimed.hook?.token).toBe('release-me');
    });

    it('commits the terminal event with the status change', async () => {
      const run = await startedRun();
      const result = await events.create(run.runId, {
        eventType: 'run_failed',
        eventData: { error: bytes(4), errorCode: 'USER_ERROR' },
      });
      expect(result.run?.status).toBe('failed');
      const log = await allEvents(run.runId);
      expect(log.at(-1)?.eventId).toBe(result.event?.eventId);
      expect(log.at(-1)?.eventType).toBe('run_failed');
    });

    it('refuses attr_set event data over the size limit', async () => {
      const run = await startedRun();
      const changes = Array.from({ length: 40 }, (_, i) => ({
        key: `k${i}`,
        value: 'v'.repeat(250),
      }));
      await expect(
        events.create(run.runId, {
          eventType: 'attr_set',
          eventData: { writer: { type: 'workflow' }, changes },
        }),
      ).rejects.toMatchObject({ name: 'AttributeValidationError' });
    });
  });

  describe('experimental_snapshots', () => {
    const metadata = {
      eventsCursor: slotToEventId(1),
      createdAt: new Date(),
      eventCount: 1,
      formatVersion: 4,
      clockMs: 100,
      rngDraws: 7,
      serdeRootPtr: 3,
      lastUlid: ulid(),
      engineVersion: 'test',
    };

    it('round-trips snapshot bytes with their metadata and clears them at termination', async () => {
      const run = await startedRun();
      const snapshots = createSnapshotsStorage({ redis, keyPrefix });
      expect(await snapshots.load(run.runId)).toBeNull();
      await snapshots.save(run.runId, bytes(1, 2), metadata);
      const latest = { ...metadata, eventsCursor: null, eventCount: 2 };
      const data = new Uint8Array(70_000).map((_, i) => i % 251);
      await snapshots.save(run.runId, data, latest);
      expect(await snapshots.load(run.runId)).toEqual({ data, metadata: latest });

      await events.create(run.runId, { eventType: 'run_cancelled' });
      expect(await snapshots.load(run.runId)).toBeNull();
      // A save racing the end of the run stores nothing.
      await snapshots.save(run.runId, data, latest);
      expect(await snapshots.load(run.runId)).toBeNull();
      await snapshots.delete(run.runId);
      await snapshots.delete(run.runId);
    });

    it('refuses a snapshot of a missing run and deletes on request', async () => {
      const snapshots = createSnapshotsStorage({ redis, keyPrefix });
      await expect(snapshots.save('wrun_missing', bytes(1), metadata)).rejects.toBeInstanceOf(
        WorkflowRunNotFoundError,
      );
      const run = await startedRun();
      await snapshots.save(run.runId, bytes(5), metadata);
      await snapshots.delete(run.runId);
      expect(await snapshots.load(run.runId)).toBeNull();
    });
  });

  describe('zero retention', () => {
    it('purges user data at terminal and keeps run metadata', async () => {
      const run = await startedRun({ $retention: '0' });
      await runningStep(run.runId, 'a');
      await events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: 'a',
        eventData: { result: bytes(5) },
      });
      await streamer.streams.write(run.runId, 'out', bytes(6, 6));
      await streamer.streams.close(run.runId, 'out');

      const finished = await events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: bytes(7) },
      });
      // The response is the committed run, before the purge.
      expect(finished.run?.status).toBe('completed');

      const purged = await runs.get(run.runId);
      expect(purged.status).toBe('completed');
      expect(purged.workflowName).toBe('wf');
      expect(purged.attributes).toEqual({ $retention: '0' });
      expect(purged.input).toBeUndefined();
      expect(purged.output).toBeUndefined();
      expect(purged.expiredAt).toBeInstanceOf(Date);

      const step = await steps.get(run.runId, 'a');
      expect(step.status).toBe('completed');
      expect(step.input).toBeUndefined();
      expect(step.output).toBeUndefined();

      const log = await allEvents(run.runId);
      expect(log.map((e) => e.eventType)).toEqual([
        'run_created',
        'run_started',
        'step_created',
        'step_started',
        'step_completed',
        'run_completed',
      ]);
      expect(log.filter(hasData)).toEqual([]);
      for (const event of log) {
        expect(event.runId).toBe(run.runId);
        expect(event.createdAt).toBeInstanceOf(Date);
      }
      expect(log[2]?.correlationId).toBe('a');
      // The event mirror holds payloads too, so the purge drops it.
      expect(await redis.exists(`${keyPrefix}events:stream:${run.runId}`)).toBe(0);
      const one = await events.get(run.runId, log[4]?.eventId ?? '');
      expect(one.eventType).toBe('step_completed');

      // Stream entries survive so the stream still ends; their data does not.
      const chunks = await streamer.streams.getChunks(run.runId, 'out');
      expect(chunks.done).toBe(true);
      expect(chunks.data.every((c) => c.data.byteLength === 0)).toBe(true);
      // A write after the purge stores nothing, even on a stream still open.
      await streamer.streams.write(run.runId, 'late', bytes(8));
      expect(await redis.xlen(`${keyPrefix}stream:late`)).toBe(0);
    });

    it('never lets a late step write restore purged data', async () => {
      const run = await startedRun({ $retention: '0' });
      const ids = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5'];
      for (const id of [...ids, 'late']) await runningStep(run.runId, id);

      await Promise.all([
        events.create(run.runId, { eventType: 'run_completed', eventData: { output: bytes(1) } }),
        ...ids.map((id) =>
          events.create(run.runId, {
            eventType: 'step_completed',
            correlationId: id,
            eventData: { result: bytes(9, 9) },
          }),
        ),
      ]);
      // And one after the purge is certainly done.
      const late = await events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: 'late',
        eventData: { result: bytes(9, 9) },
      });
      expect(late.event?.eventType).toBe('step_completed');

      for (const id of [...ids, 'late']) {
        const step = await steps.get(run.runId, id);
        expect(step.status).toBe('completed');
        expect(step.output).toBeUndefined();
        expect(step.input).toBeUndefined();
      }
      expect((await allEvents(run.runId)).filter(hasData)).toEqual([]);
    });

    it('keeps the data for a retention value it does not implement', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const run = await startedRun({ $retention: '7' });
        await events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: bytes(7) },
        });
        const kept = await runs.get(run.runId);
        expect(kept.output).toBeInstanceOf(Uint8Array);
        expect(kept.expiredAt).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeping the data'));
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('runs.deleteDataMany', () => {
    const deleteData = (runIds: string[]) => {
      if (!runs.deleteDataMany) throw new Error('runs.deleteDataMany is not implemented');
      return runs.deleteDataMany({ runIds });
    };

    it('reports one outcome per run and purges only finished runs', async () => {
      const finished = await startedRun();
      await events.create(finished.runId, {
        eventType: 'run_completed',
        eventData: { output: bytes(1) },
      });
      const running = await startedRun();

      const first = await deleteData([finished.runId, running.runId, 'wrun_missing']);
      expect(first.results).toEqual([
        { runId: finished.runId, outcome: 'deleted' },
        { runId: running.runId, outcome: 'skipped', reason: 'run_not_terminal', status: 'running' },
        { runId: 'wrun_missing', outcome: 'not_found' },
      ]);
      expect(first.summary).toMatchObject({ requested: 3, deleted: 1, skipped: 1, notFound: 1 });

      const purged = await runs.get(finished.runId);
      expect(purged.output).toBeUndefined();
      expect((await allEvents(finished.runId)).filter(hasData)).toEqual([]);
      expect((await runs.get(running.runId)).input).toBeInstanceOf(Uint8Array);

      const again = await deleteData([finished.runId]);
      expect(again.results).toEqual([{ runId: finished.runId, outcome: 'already_deleted' }]);
      expect((await runs.get(finished.runId)).expiredAt).toEqual(purged.expiredAt);
    });
  });
});
