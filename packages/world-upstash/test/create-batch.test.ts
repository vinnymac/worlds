/** events.createBatch against Redis behind an Upstash-compatible REST proxy. */
import { RedisContainer } from '@testcontainers/redis';
import type { BatchEventRequest, CreateEventRequest, Event } from '@workflow/world';
import {
  eventIdToSlot,
  RETENTION_ATTRIBUTE,
  RETENTION_ZERO,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { Redis } from '@upstash/redis';
import {
  GenericContainer,
  Network,
  type StartedNetwork,
  type StartedTestContainer,
} from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test } from 'vitest';
import { capabilities } from '../src/capabilities.js';
import { MAX_BATCH_ITEMS } from '../src/event-batch.js';
import { createEventsStorage, createRunsStorage, createStepsStorage } from '../src/storage.js';

describe('events.createBatch (Upstash Redis integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let network: StartedNetwork;
  let redisContainer: StartedTestContainer;
  let srhContainer: StartedTestContainer;
  let redis: Redis;
  let evalOverride: ((...args: unknown[]) => unknown) | undefined;
  let events: ReturnType<typeof createEventsStorage>;
  let runs: ReturnType<typeof createRunsStorage>;
  let steps: ReturnType<typeof createStepsStorage>;
  const keyPrefix = 'workflow:batch:';

  beforeAll(async () => {
    network = await new Network().start();
    redisContainer = await new RedisContainer('redis:7-alpine')
      .withNetwork(network)
      .withNetworkAliases('redis')
      .start();
    srhContainer = await new GenericContainer('ghcr.io/vinnymac/serverless-redis-http:latest')
      .withNetwork(network)
      .withEnvironment({
        SRH_MODE: 'env',
        SRH_TOKEN: 'test-token',
        SRH_CONNECTION_STRING: 'redis://redis:6379',
      })
      .withExposedPorts(80)
      .start();
    redis = new Redis({
      url: `http://${srhContainer.getHost()}:${srhContainer.getMappedPort(80)}`,
      token: 'test-token',
    });
    // The client is itself a Proxy that ignores instance overrides, so the
    // storage reads `eval` through one the tests can swap.
    const client = new Proxy(redis, {
      get: (target, prop) => {
        if (prop === 'eval' && evalOverride) return evalOverride;
        const value: unknown = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const config = { redis: client, keyPrefix };
    events = createEventsStorage(config);
    runs = createRunsStorage(config);
    steps = createStepsStorage(config);
  }, 120_000);

  beforeEach(async () => {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, { match: `${keyPrefix}*`, count: 500 });
      cursor = String(next);
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
  });

  afterAll(async () => {
    await srhContainer?.stop();
    await redisContainer?.stop();
    await network?.stop();
  });

  const createBatch = (...args: Parameters<NonNullable<typeof events.createBatch>>) => {
    if (!events.createBatch) throw new Error('Expected createBatch');
    return events.createBatch(...args);
  };

  /** Run `body` with the storage's batch script evaluations replaced by `wrap(original)`. */
  async function withApplyBatch<T>(
    wrap: (original: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => unknown,
    body: () => Promise<T>,
  ): Promise<T> {
    const call = (...args: unknown[]): Promise<unknown> =>
      Reflect.apply(
        Reflect.get(redis, 'eval') as (...a: unknown[]) => Promise<unknown>,
        redis,
        args,
      );
    const wrapped = wrap(call);
    const isBatch = (script: unknown) =>
      typeof script === 'string' && script.includes('local plan = cjson.decode(ARGV[1])');
    evalOverride = (...args: unknown[]) => (isBatch(args[0]) ? wrapped(...args) : call(...args));
    try {
      return await body();
    } finally {
      evalOverride = undefined;
    }
  }

  async function createRun(
    specVersion = SPEC_VERSION_RATE_LIMITS,
    attributes?: Record<string, string>,
  ): Promise<string> {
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
    await events.create(
      result.run.runId,
      { eventType: 'run_started' },
      { inBand: true, expectedSeqInBand: 1 },
    );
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

  const fenced = async (runId: string) => {
    const snap = await snapshot(runId);
    return { inBand: true, expectedSeqInBand: snap.seqInBand, eventCount: snap.seq };
  };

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

  it('declares createBatch and in-batch rate events', () => {
    expect(capabilities.rateEventsInBatch).toBe(true);
    expect(typeof events.createBatch).toBe('function');
  });

  it('commits a block of consecutive slots under 16 racing single writers', async () => {
    // Several rounds, so a block split across two commits is caught.
    for (let round = 0; round < 6; round++) {
      const runId = await createRun();
      const before = await snapshot(runId);
      const items = Array.from({ length: 8 }, (_, i) => stepCreated(`batch-${i}`));
      // Each writer keeps appending until the batch settles, so some single
      // write is always in flight around the batch's commit.
      let settled = false;
      let singles = 0;
      const writer = async (w: number) => {
        for (let n = 0; !settled || n === 0; n++) {
          singles += 1;
          await events.create(runId, {
            eventType: 'step_created',
            correlationId: `single-${w}-${n}`,
            eventData: { stepName: 'work', input: [w, n] },
          });
        }
      };
      const writers = Array.from({ length: 16 }, (_, w) => writer(w));
      const batch = await createBatch(runId, items).finally(() => {
        settled = true;
      });
      await Promise.all(writers);

      expect(batch.results.map((r) => r.status)).toEqual(items.map(() => 200));
      const batchSlots = batch.results.map((r) => slot(r.event));
      expect(batchSlots).toEqual(batchSlots.map((_, i) => (batchSlots[0] ?? 0) + i));
      const all = await log(runId);
      expect(all.map(slot)).toEqual(all.map((_, i) => i + 1));
      expect(all).toHaveLength(before.seq + 8 + singles);
      for (const [i, id] of batchSlots.entries()) {
        expect(all[id - 1]?.correlationId).toBe(`batch-${i}`);
      }
    }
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
        { event: { eventType: 'step_completed', correlationId: 'dup', eventData: { result: 1 } } },
      ],
      { inBand: true, expectedSeqInBand: before.seqInBand, eventCount: before.seq },
    );

    expect(result.results.map((r) => r.status)).toEqual([200, 409, 200, 409]);
    expect(result.results[1]).toMatchObject({ error: 'conflict' });
    expect(result.results[3]).toMatchObject({ error: 'batch-earlier-position-failed' });
    expect(result.allocated).toBe(2);
    expect(slot(result.results[2]?.event)).toBe(slot(result.results[0]?.event) + 1);
    expect((await snapshot(runId)).seqInBand).toBe(before.seqInBand + 2);
    expect(result.results[0]?.step).toMatchObject({ stepId: 'first', status: 'pending' });
    expect((await steps.get(runId, 'dup')).status).toBe('pending');
  });

  it('answers a refused item with the status its single write gets', async () => {
    const runId = await createRun();
    const result = await createBatch(runId, [
      stepCreated('ok'),
      { event: { eventType: 'step_completed', correlationId: 'ghost', eventData: { result: 1 } } },
    ]);
    expect(result.results[0]?.status).toBe(200);
    expect(result.results[1]).toMatchObject({ status: 404 });
    expect(result.allocated).toBe(1);
  });

  it('commits a step_created + step_started pair as one group and returns the started step', async () => {
    const runId = await createRun();
    const result = await createBatch(runId, [
      stepCreated('pair'),
      { event: { eventType: 'step_started', correlationId: 'pair' } },
    ]);
    expect(result.results.map((r) => r.status)).toEqual([200, 200]);
    expect(result.results[1]?.step).toMatchObject({
      stepId: 'pair',
      status: 'running',
      attempt: 1,
    });
    expect(slot(result.results[1]?.event)).toBe(slot(result.results[0]?.event) + 1);
  });

  it('refuses a stale fence for the whole block with 412 and writes nothing', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    const logBefore = await log(runId);
    for (const expectedSeqInBand of [before.seqInBand + 1, before.seqInBand - 1]) {
      await expect(
        createBatch(runId, [stepCreated('a'), stepCreated('b')], {
          inBand: true,
          expectedSeqInBand,
          eventCount: before.seq,
        }),
      ).rejects.toMatchObject({ name: 'InBandSupersededError', status: 412 });
    }
    expect(await snapshot(runId)).toEqual(before);
    expect(await log(runId)).toEqual(logBefore);
    await expect(steps.get(runId, 'a')).rejects.toThrow();
  });

  it('refuses a stale fence even when every item would be refused', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    await expect(
      createBatch(
        runId,
        [
          {
            event: {
              eventType: 'step_completed',
              correlationId: 'ghost',
              eventData: { result: 1 },
            },
          },
        ],
        { inBand: true, expectedSeqInBand: before.seqInBand + 1, eventCount: before.seq },
      ),
    ).rejects.toMatchObject({ status: 412 });
  });

  it('reports the slots another writer took below the block', async () => {
    const runId = await createRun();
    const known = await fenced(runId);
    for (const id of ['unseen-1', 'unseen-2']) {
      await events.create(runId, {
        eventType: 'step_created',
        correlationId: id,
        eventData: { stepName: 'work', input: [] },
      });
    }
    const result = await createBatch(runId, [stepCreated('mine-1'), stepCreated('mine-2')], known);

    expect(result.results.map((r) => r.status)).toEqual([200, 200]);
    expect(result.events?.map((e) => e.correlationId)).toEqual(['unseen-1', 'unseen-2']);
    expect(result.hasMore).toBe(false);
    expect(slot(result.results[0]?.event)).toBe(known.eventCount + 3);

    const current = await fenced(runId);
    const quiet = await createBatch(runId, [stepCreated('mine-3')], current);
    expect(quiet.events).toBeUndefined();
  });

  it('commits a batch that ends the run and answers with the finished run', async () => {
    const runId = await createRun();
    await events.create(runId, {
      eventType: 'wait_created',
      correlationId: 'open-wait',
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    });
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
      ],
      await fenced(runId),
    );
    expect(result.results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(result.results[3]?.run).toMatchObject({ status: 'completed', output: ['out'] });
    expect((await runs.get(runId)).status).toBe('completed');
    expect((await steps.get(runId, 's1')).status).toBe('completed');
    expect(await redis.zscore(`${keyPrefix}runs:by_status:running`, runId)).toBeNull();
    expect(await redis.zscore(`${keyPrefix}runs:by_status:completed`, runId)).not.toBeNull();
    // The run's end released its wait in the same commit.
    expect(await redis.exists(`${keyPrefix}wait:${runId}:open-wait`)).toBe(0);
    // Items behind the terminal event are refused as their single writes are.
    const after = await createBatch(
      runId,
      [stepCreated('too-late'), { event: { eventType: 'run_failed', eventData: { error: {} } } }],
      await fenced(runId),
    );
    expect(after.results.map((r) => r.status)).toEqual([409, 409]);
    expect(after.allocated).toBe(0);
  });

  it('refuses later items of a batch whose earlier item ended the run', async () => {
    const runId = await createRun();
    const result = await createBatch(
      runId,
      [
        { event: { eventType: 'run_completed', eventData: { output: [] } } },
        stepCreated('after-end'),
      ],
      await fenced(runId),
    );
    expect(result.results.map((r) => r.status)).toEqual([200, 409]);
    expect(result.allocated).toBe(1);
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
    ]);
    const stored = await runs.get(runId);
    expect(stored.status).toBe('completed');
    expect(stored.output).toBeUndefined();
    expect((await steps.get(runId, 'step-p')).input).toBeUndefined();
    expect(JSON.stringify(await log(runId))).not.toMatch(/gone|secret/);
    const raw = await redis.mget(
      ...(await redis.keys(`${keyPrefix}event:${runId}:*`)).concat(`${keyPrefix}run:${runId}`),
    );
    expect(JSON.stringify(raw)).not.toMatch(/gone|secret/);
  });

  it('completes a wait late on a finished run, inside a batch', async () => {
    const runId = await createRun();
    await events.create(
      runId,
      { eventType: 'wait_created', correlationId: 'w', eventData: { resumeAt: new Date() } },
      { inBand: true, expectedSeqInBand: (await snapshot(runId)).seqInBand },
    );
    await events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
    const late = await createBatch(
      runId,
      [{ event: { eventType: 'wait_completed', correlationId: 'w' } }],
      await fenced(runId),
    );
    expect(late.results[0]).toMatchObject({ status: 200 });
    expect(late.results[0]?.wait).toBeUndefined();
    const duplicate = await createBatch(
      runId,
      [{ event: { eventType: 'wait_completed', correlationId: 'w' } }],
      await fenced(runId),
    );
    expect(duplicate.results[0]).toMatchObject({ status: 409, error: 'conflict' });
    expect(duplicate.allocated).toBe(0);
    const outOfBand = await createBatch(runId, [
      { event: { eventType: 'wait_completed', correlationId: 'w' } },
    ]);
    expect(outOfBand.results[0]).toMatchObject({
      status: 409,
      error: 'wait-completion-in-band-only',
    });
  });

  it('completes a wait it created earlier in the same batch', async () => {
    const runId = await createRun();
    const result = await createBatch(
      runId,
      [
        {
          event: {
            eventType: 'wait_created',
            correlationId: 'w',
            eventData: { resumeAt: new Date() },
          },
        },
        { event: { eventType: 'wait_completed', correlationId: 'w' } },
        { event: { eventType: 'wait_completed', correlationId: 'w' } },
      ],
      await fenced(runId),
    );
    expect(result.results.map((r) => r.status)).toEqual([200, 200, 409]);
    expect(result.results[1]?.wait).toMatchObject({ status: 'completed' });
    // Its own group: the earlier group committed, so this is a plain duplicate.
    expect(result.results[2]).toMatchObject({ error: 'conflict' });
  });

  it('decides trailing rate events in order against the key the batch moves', async () => {
    const runId = await createRun();
    const before = await snapshot(runId);
    const result = await createBatch(
      runId,
      [stepCreated('before-rates'), rateCreated('r0', 'shared'), rateCreated('r1', 'shared')],
      { inBand: true, expectedSeqInBand: before.seqInBand, eventCount: before.seq },
    );
    expect(result.results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(result.results[1]?.event?.eventType).toBe('rate_acquired');
    expect(result.results[2]?.event?.eventType).toBe('rate_created');
    expect(result.allocated).toBe(3);
    expect((await snapshot(runId)).seqInBand).toBe(before.seqInBand + 3);

    // A single write on another run now queues behind both.
    const other = await createRun();
    const single = await events.create(other, rateCreated('r', 'shared').event, {
      inBand: true,
      expectedSeqInBand: (await snapshot(other)).seqInBand,
    });
    expect(single.event?.eventType).toBe('rate_created');
  });

  it('defers rate items whose key keeps moving, committing the rest', async () => {
    const runId = await createRun();
    const rival = await createRun();
    let calls = 0;
    const result = await withApplyBatch(
      (original) =>
        async (...args) => {
          // Another run reserves the same key between every plan and commit.
          calls += 1;
          await events.create(rival, rateCreated(`rival-${calls}`, 'hot').event, {
            inBand: true,
            expectedSeqInBand: (await snapshot(rival)).seqInBand,
          });
          return original(...args);
        },
      async () =>
        createBatch(
          runId,
          [stepCreated('kept'), rateCreated('r-hot', 'hot'), rateCreated('r-cold', 'cold')],
          await fenced(runId),
        ),
    );
    expect(result.results[0]?.status).toBe(200);
    expect(result.results[1]).toMatchObject({ status: 503, error: 'rate-batch-deferred' });
    expect(result.results[2]).toMatchObject({ status: 503, error: 'rate-batch-deferred' });
    expect(result.allocated).toBe(1);
    const logged = await log(runId);
    expect(logged.some((e) => e.correlationId?.startsWith('r-'))).toBe(false);
    expect(await redis.exists(`${keyPrefix}events:by_correlation:${runId}:r-hot`)).toBe(0);
  });

  it('refuses a rate event that is not at the end, or out of band', async () => {
    const runId = await createRun();
    await expect(
      createBatch(runId, [rateCreated('r', 'k'), stepCreated('late')], await fenced(runId)),
    ).rejects.toMatchObject({ status: 400 });
    const outOfBand = await createBatch(runId, [rateCreated('r', 'k')]);
    expect(outOfBand.results[0]).toMatchObject({ status: 400 });
  });

  it('converges when the response to a committed batch is lost and the batch is retried', async () => {
    const runId = await createRun();
    const params = await fenced(runId);
    const items = [
      stepCreated('lost-1'),
      stepCreated('lost-2'),
      { event: { eventType: 'run_completed', eventData: { output: [] } } } as const,
    ];
    await expect(
      withApplyBatch(
        (original) =>
          async (...args) => {
            await original(...args);
            throw new Error('connection reset');
          },
        () => createBatch(runId, items, params),
      ),
    ).rejects.toThrow('connection reset');
    const committed = await log(runId);
    expect(committed.map((e) => e.correlationId ?? e.eventType).slice(-3)).toEqual([
      'lost-1',
      'lost-2',
      'run_completed',
    ]);

    // The in-band retry learns it was superseded; a plain replay converges to 409s.
    await expect(createBatch(runId, items, params)).rejects.toMatchObject({ status: 412 });
    const replay = await createBatch(runId, items);
    expect(replay.results.map((r) => r.status)).toEqual([409, 409, 409]);
    expect(replay.allocated).toBe(0);
    expect(await log(runId)).toEqual(committed);
  });

  it('refuses an oversized batch and the event types a batch cannot carry', async () => {
    const runId = await createRun();
    const big = Array.from({ length: MAX_BATCH_ITEMS + 1 }, (_, i) => stepCreated(`big-${i}`));
    await expect(createBatch(runId, big)).rejects.toMatchObject({ status: 400 });
    for (const event of [
      { eventType: 'hook_created', correlationId: 'h', eventData: { token: 't' } },
      { eventType: 'attr_set', eventData: { changes: [] } },
      { eventType: 'hook_received', correlationId: 'h', eventData: { payload: 1 } },
      { eventType: 'run_cancelled' },
    ]) {
      await expect(
        createBatch(runId, [{ event: event as unknown as CreateEventRequest }]),
      ).rejects.toMatchObject({ status: 400 });
    }
    await expect(
      createBatch(runId, [stepCreated('twice'), stepCreated('twice')]),
    ).rejects.toMatchObject({ status: 400 });
    await expect(createBatch(runId, [stepCreated('x')], { inBand: true })).rejects.toMatchObject({
      status: 400,
    });
    await expect(createBatch('wrun_missing', [stepCreated('x')])).rejects.toMatchObject({
      name: 'WorkflowRunNotFoundError',
    });
    expect((await log(runId)).some((e) => e.correlationId?.startsWith('big-'))).toBe(false);
  });
});
