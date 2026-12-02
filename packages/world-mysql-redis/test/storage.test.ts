import { SPEC_VERSION_RATE_LIMITS } from '@workflow/world';
import type { CreateEventRequest, Event } from '@workflow/world';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import { IN_BAND_SEQ_AT_RUN_CREATION } from '@workflow/world';
import { capabilities } from '../src/capabilities.js';
import { ulid } from 'ulid';
import { atomicStartHookConformance } from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { lte } from 'drizzle-orm';
import { parse } from '@fantasticfour/shared';
import {
  describeStorageContract,
  expectEventType,
  expectRejectedWith,
} from '@fantasticfour/testing';
import { MySqlContainer } from '@testcontainers/mysql';
import { RedisContainer } from '@testcontainers/redis';
import { EntityConflictError, TooEarlyError } from '@workflow/errors';
import type { Step, Streamer, WorkflowRun } from '@workflow/world';
import {
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  mintedSpecVersion,
  RETENTION_ATTRIBUTE,
  slotToEventId,
} from '@workflow/world';
import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { Redis } from 'ioredis';
import mysql from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { createWorld } from '../src/index.js';
import { createQueue } from '../src/queue.js';
import * as schema from '../src/schema.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createSnapshotsStorage,
  createStepsStorage,
  startPurgeBackstop,
} from '../src/storage.js';
import { createStreamer } from '../src/streamer.js';
import { applyMigrations, MIGRATION_FILES } from '../src/migrate.js';

describe('Storage (MySQL + Redis integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on docker containers', () => {});
    return;
  }

  let mysqlContainer: Awaited<ReturnType<MySqlContainer['start']>>;
  let redisContainer: Awaited<ReturnType<RedisContainer['start']>>;
  let connection: mysql.Connection;
  let pool: mysql.Pool;
  let dbUrl: string;
  let redisUrl: string;
  let db: MySql2Database<typeof schema>;
  let redisClient: Redis;
  let runs: ReturnType<typeof createRunsStorage>;
  let steps: ReturnType<typeof createStepsStorage>;
  let hooks: ReturnType<typeof createHooksStorage>;
  let events: ReturnType<typeof createEventsStorage>;
  let streamer: Streamer;

  async function truncateTables() {
    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_start_hook_admissions`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_in_band_fences`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_stream_write_locks`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_snapshots`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_rate_limits`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_events`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_steps`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_hooks`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_runs`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_waits`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_event_slots`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_stream_chunks`');
    await connection.query('TRUNCATE TABLE `workflow`.`workflow_pending_purges`');
    await connection.query('SET FOREIGN_KEY_CHECKS = 1');
    await redisClient.flushdb();
  }

  async function createRun(workflowName = 'test-workflow'): Promise<WorkflowRun> {
    const result = await events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'test-deployment',
        workflowName,
        input: [],
      },
    });
    if (!result.run) throw new Error('Expected run to be created');
    return result.run;
  }

  async function createStep(runId: string, stepId = 'step-123'): Promise<Step> {
    const result = await events.create(runId, {
      eventType: 'step_created',
      correlationId: stepId,
      eventData: { stepName: 'test-step', input: ['input1'] },
    });
    if (!result.step) throw new Error('Expected step to be created');
    return result.step;
  }

  beforeAll(async () => {
    vi.stubEnv('WORKFLOW_SPEC_VERSION', '8');
    mysqlContainer = await new MySqlContainer('mysql:8.0')
      .withDatabase('main')
      .withUsername('testuser')
      .withRootPassword('root')
      .withCommand(['--default-authentication-plugin=mysql_native_password'])
      .start();

    dbUrl = `mysql://root:root@${mysqlContainer.getHost()}:${mysqlContainer.getPort()}/main`;
    connection = await mysql.createConnection(dbUrl);

    await applyMigrations(connection);
    // Second run must be a no-op: the ledger skips every applied file.
    await applyMigrations(connection);

    redisContainer = await new RedisContainer('redis:7-alpine').start();
    redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getFirstMappedPort()}`;
    redisClient = new Redis(redisUrl);

    // A pool, not the single connection: concurrent drizzle transactions on
    // one connection interleave their BEGINs (an implicit commit each time),
    // which breaks every test that races events.create calls. Production
    // (createWorld) always runs on a pool.
    pool = mysql.createPool({ uri: dbUrl, connectionLimit: 20 });
    db = drizzle(pool, { schema, mode: 'default' });
    runs = createRunsStorage(db);
    steps = createStepsStorage(db);
    hooks = createHooksStorage(db);
    events = createEventsStorage(db);
    streamer = createStreamer(db);
  }, 120_000);

  beforeEach(truncateTables);

  afterAll(async () => {
    vi.unstubAllEnvs();
    redisClient?.disconnect();
    await pool?.end();
    await connection?.end();
    await mysqlContainer?.stop();
    await redisContainer?.stop();
  });

  describe('hook resume deduplication', () => {
    const specVersion = mintedSpecVersion(process.env, capabilities);
    const params = { resumeId: 'resume-1', resumePayloadDigest: 'digest-1' };
    const hookId = 'resume-hook';
    const token = 'resume-token';
    const received = {
      eventType: 'hook_received',
      correlationId: hookId,
      eventData: { token, payload: ['resume'] },
    } satisfies CreateEventRequest;

    async function createRunWithHook() {
      const { run } = await events.create(null, {
        eventType: 'run_created',
        specVersion,
        eventData: { deploymentId: 'test', workflowName: 'resume-test', input: [] },
      });
      if (!run) throw new Error('Expected run to be created');
      await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token },
      });
      return run.runId;
    }

    async function listDeliveries(runId: string) {
      const { data } = await events.list({ runId });
      return data.filter((event) => event.eventType === 'hook_received');
    }

    it('returns the first delivery even after the hook is disposed and the run is cancelled', async () => {
      expect(capabilities.hookResumeDedup).toBe(true);
      const runId = await createRunWithHook();
      const { event } = await events.create(runId, received, params);
      if (!event) throw new Error('Expected hook delivery');
      expect(event).toMatchObject({ resumeId: params.resumeId, eventData: received.eventData });
      await events.create(runId, { eventType: 'hook_disposed', correlationId: hookId });
      await events.create(runId, { eventType: 'run_cancelled' });
      const retry = await events.create(runId, received, params);
      expect(retry.event).toEqual(event);
      expect(await events.get(runId, event.eventId)).toEqual(event);
      expect(await listDeliveries(runId)).toEqual([event]);
    });

    it('converges 16 concurrent deliveries without consuming extra slots', async () => {
      const runId = await createRunWithHook();
      const results = await Promise.all(
        Array.from({ length: 16 }, () => events.create(runId, received, params)),
      );
      const [first] = results;
      expect(first?.event).toMatchObject({
        eventId: slotToEventId(3),
        resumeId: params.resumeId,
      });
      for (const result of results) expect(result.event).toEqual(first?.event);
      expect(await listDeliveries(runId)).toEqual([first?.event]);
      const { event } = await events.create(runId, received, { resumeId: 'resume-next' });
      expect(event?.eventId).toBe(slotToEventId(4));
    });

    it('recovers the committed delivery after the write loses its response', async () => {
      const runId = await createRunWithHook();
      const transaction = db.transaction.bind(db);
      const lostResponse = new Error('Lost response after commit');
      const fault = vi.spyOn(db, 'transaction').mockImplementationOnce(async (write, config) => {
        await transaction(write, config);
        throw lostResponse;
      });
      try {
        await expect(events.create(runId, received, params)).rejects.toBe(lostResponse);
      } finally {
        fault.mockRestore();
      }
      const committed = await listDeliveries(runId);
      expect(committed).toHaveLength(1);
      expect(committed[0]).toMatchObject({ resumeId: params.resumeId });
      const retry = await events.create(runId, received, params);
      expect(retry.event).toEqual(committed[0]);
      expect(await listDeliveries(runId)).toEqual(committed);
    });

    it('delivers distinct resume IDs on the same hook', async () => {
      const runId = await createRunWithHook();
      const first = await events.create(runId, received, params);
      const second = await events.create(
        runId,
        { ...received, eventData: { token, payload: ['second'] } },
        { resumeId: 'resume-2', resumePayloadDigest: 'digest-2' },
      );
      expect(second.event).toMatchObject({
        resumeId: 'resume-2',
        eventData: { payload: ['second'] },
      });
      expect(second.event?.eventId).not.toBe(first.event?.eventId);
      expect(await listDeliveries(runId)).toEqual([first.event, second.event]);
    });

    it('rejects reuse of a resume ID with a different hook or digest', async () => {
      const runId = await createRunWithHook();
      const { event } = await events.create(runId, received, params);
      await expect(
        events.create(runId, { ...received, correlationId: 'other-hook' }, params),
      ).rejects.toThrow(EntityConflictError);
      await expect(
        events.create(runId, received, { ...params, resumePayloadDigest: 'other-digest' }),
      ).rejects.toThrow(EntityConflictError);
      expect(await listDeliveries(runId)).toEqual([event]);
    });

    it('appends unkeyed batch hook deliveries independently of keyed deliveries', async () => {
      const runId = await createRunWithHook();
      const { event } = await events.create(runId, received, params);
      const batch = [{ event: received }];
      const first = await events.createBatch?.(runId, batch);
      const second = await events.createBatch?.(runId, batch);
      expect(first).toMatchObject({
        allocated: 1,
        results: [{ status: 200, event: { eventId: slotToEventId(4) } }],
      });
      expect(second).toMatchObject({
        allocated: 1,
        results: [{ status: 200, event: { eventId: slotToEventId(5) } }],
      });
      const deliveries = await listDeliveries(runId);
      expect(deliveries.map((delivery) => delivery.resumeId)).toEqual([
        params.resumeId,
        undefined,
        undefined,
      ]);
      expect((await events.create(runId, received, params)).event).toEqual(event);
      expect(await listDeliveries(runId)).toEqual(deliveries);
    });
  });

  const actualNow = Date.now;
  atomicStartHookConformance({
    name: 'mysql-redis',
    storage: () => ({ events, runs, hooks }),
    capabilities: () => capabilities,
    newRunId: () => `wrun_${ulid(Date.now())}`,
    secondEvents: () => createEventsStorage(db),
    advanceClock(ms) {
      if (ms === 0) vi.useRealTimers();
      else {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(actualNow() + ms);
      }
    },
    async passRetention(until) {
      await db
        .update(schema.hooks)
        .set({ tokenRetentionUntil: new Date(actualNow() - 1000) })
        .where(lte(schema.hooks.tokenRetentionUntil, until));
    },
  });

  inBandFenceConformance({
    name: 'mysql-redis',
    events: () => events,
    capabilities: () => capabilities,
    newRunId: () => `wrun_${ulid()}`,
    atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
    secondEvents: () => createEventsStorage(db),
  });

  it('streams new slots from a second storage instance and stops after unsubscribe', async () => {
    const run = await createRun();
    const sink = vi.fn<(event: Event) => void>();
    const onError = vi.fn();
    if (!events.subscribe) throw new Error('Event subscriptions are unavailable');
    const stop = events.subscribe(run.runId, 1, sink, { onError });
    const writer = createEventsStorage(db);
    const append = (correlationId: string) =>
      writer.create(run.runId, {
        eventType: 'step_created',
        correlationId,
        eventData: { stepName: 'feed-step', input: new Uint8Array([1]) },
      });
    try {
      await Promise.all([append('feed-a'), append('feed-b')]);
      await vi.waitFor(() => expect(sink).toHaveBeenCalledTimes(2));
      expect(sink.mock.calls.map(([event]) => event.eventId)).toEqual([
        slotToEventId(2),
        slotToEventId(3),
      ]);
      stop();
      stop();
      await append('feed-c');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(sink).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('orders session chunks across two writers and waits for durability on close', async () => {
    const run = await createRun();
    const a = createStreamer(db).streams;
    const b = createStreamer(db).streams;
    const writer = a.createWriteSession?.(run.runId, 'ordered', { writerId: 'wrtr_a' });
    const other = b.createWriteSession?.(run.runId, 'ordered', { writerId: 'wrtr_b' });
    if (!writer || !other) throw new Error('Stream write sessions are unavailable');

    const reader = (await a.get(run.runId, 'ordered')).getReader();
    try {
      const first = writer.write(0, [new Uint8Array([1]), new Uint8Array([2])]);
      const second = other.write(0, [new Uint8Array([4]), new Uint8Array([5])]);
      await Promise.all([first, second]);
      const last = writer.write(2, [new Uint8Array([3])]);
      await Promise.all([last, writer.close()]);
      const bytes: number[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes.push(...value);
      }
      expect(bytes).toHaveLength(5);
      expect(bytes.filter((value) => value <= 3)).toEqual([1, 2, 3]);
      expect(bytes.filter((value) => value > 3)).toEqual([4, 5]);
      await expect(writer.write(3, ['closed'])).rejects.toThrow('closed');
    } finally {
      await reader.cancel();
    }
  });

  it('returns ordered outcomes and preserves the reason for bulk cancellation', async () => {
    const running = await createRun();
    const completed = await createRun();
    const missing = `wrun_${ulid()}`;
    await events.create(completed.runId, { eventType: 'run_started' });
    await events.create(completed.runId, {
      eventType: 'run_completed',
      eventData: { output: new Uint8Array([1]) },
    });
    if (!runs.cancelMany) throw new Error('Bulk cancellation is unavailable');
    const request = {
      runIds: [running.runId, missing, completed.runId],
      cancelReason: 'test reason',
    };
    const result = await runs.cancelMany(request);
    expect(result.results).toEqual([
      { runId: running.runId, outcome: 'cancelled' },
      { runId: missing, outcome: 'not_found' },
      { runId: completed.runId, outcome: 'not_cancellable', status: 'completed' },
    ]);
    expect(result.summary).toMatchObject({
      requested: 3,
      cancelled: 1,
      notFound: 1,
      notCancellable: 1,
    });
    expect((await runs.cancelMany(request)).results[0]?.outcome).toBe('already_cancelled');
    const log = await events.list({ runId: running.runId });
    expect(log.data.at(-1)).toMatchObject({
      eventType: 'run_cancelled',
      eventData: { cancelReason: 'test reason' },
    });
  });

  it('round-trips snapshot bytes with their metadata and clears them at termination', async () => {
    const run = await createRun();
    const snapshots = createSnapshotsStorage(db);
    expect(await snapshots.load(run.runId)).toBeNull();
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
    await snapshots.save(run.runId, new Uint8Array([1, 2]), metadata);
    const latest = { ...metadata, eventsCursor: null, eventCount: 2 };
    const data = new Uint8Array([3, 4]);
    await snapshots.save(run.runId, data, latest);
    expect(await snapshots.load(run.runId)).toEqual({ data, metadata: latest });
    await events.create(run.runId, { eventType: 'run_cancelled' });
    await snapshots.save(run.runId, data, latest);
    expect(await snapshots.load(run.runId)).toBeNull();
    await snapshots.delete(run.runId);
  });

  async function createRateLimitedRun() {
    const result = await events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_RATE_LIMITS,
      eventData: { deploymentId: 'rate', workflowName: 'rate', input: new Uint8Array([1]) },
    });
    if (!result.run) throw new Error('Expected a spec 10 run');
    return result.run.runId;
  }

  function rateRequest(
    correlationId: string,
    key: string,
    expiresAt = new Date(Date.now() + 60_000),
  ) {
    return {
      eventType: 'rate_created' as const,
      correlationId,
      eventData: { key, limit: 1, periodMs: 20_000, expiresAt },
    };
  }

  it('reserves a shared key once, refuses stale and early writes, and uses its recorded wake time', async () => {
    const a = await createRateLimitedRun();
    const b = await createRateLimitedRun();
    const other = createEventsStorage(db);
    const fresh = { inBand: true, expectedSeqInBand: 1 };
    const stale = { ...fresh, expectedSeqInBand: 0 };
    const key = 'shared-rate-key';

    await expect(events.create(a, rateRequest('first', key), stale)).rejects.toMatchObject({
      name: 'InBandSupersededError',
    });
    const takes = await Promise.all([
      events.create(a, rateRequest('first', key), fresh),
      other.create(b, rateRequest('second', key), fresh),
    ]);
    const acquired = takes.filter((result) => result.event?.eventType === 'rate_acquired');
    expect(acquired).toHaveLength(1);
    const deferred = takes.find((result) => result.event?.eventType === 'rate_created')?.event;
    if (deferred?.eventType !== 'rate_created' || !deferred.eventData.acquireAt) {
      throw new Error('Expected one deferred rate reservation');
    }

    const wake = {
      eventType: 'rate_acquired' as const,
      correlationId: deferred.correlationId,
      eventData: { createdSlot: 2, acquireAt: new Date(0) },
    };
    const next = { inBand: true, expectedSeqInBand: 2 };
    await expect(events.create(deferred.runId, wake, next)).rejects.toMatchObject({
      name: 'TooEarlyError',
      retryAfter: expect.any(Number),
    });
    if (!events.createBatch) throw new Error('Event batches are unavailable');
    const early = await events.createBatch(deferred.runId, [{ event: wake }], {
      ...next,
      eventCount: 2,
    });
    expect(early).toMatchObject({ allocated: 0, results: [{ status: 425 }] });
    expect((await events.list({ runId: deferred.runId })).snapshot).toEqual({
      seq: 2,
      seqInBand: 2,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(deferred.eventData.acquireAt);
      const settled = await events.create(deferred.runId, wake, next);
      expect(settled.event).toMatchObject({
        eventType: 'rate_acquired',
        eventData: { acquireAt: deferred.eventData.acquireAt, createdSlot: 2 },
      });
    } finally {
      vi.useRealTimers();
    }
    await expect(
      events.create(deferred.runId, wake, { ...next, expectedSeqInBand: 3 }),
    ).rejects.toMatchObject({ name: 'EntityConflictError' });
  });

  it('admits rate events at the end of an atomic batch and reports allocation and skipped slots', async () => {
    const runId = await createRateLimitedRun();
    if (!events.createBatch) throw new Error('Event batches are unavailable');
    await events.create(runId, {
      eventType: 'attr_set',
      eventData: {
        writer: { type: 'step', stepId: 'external', attempt: 1 },
        changes: [{ key: 'oob', value: 'x' }],
      },
    });
    const requests = [
      {
        event: {
          eventType: 'step_created' as const,
          correlationId: 'paired',
          eventData: { stepName: 'paired', input: new Uint8Array([1]) },
        },
      },
      { event: { eventType: 'step_started' as const, correlationId: 'paired' } },
      {
        event: {
          eventType: 'step_started' as const,
          correlationId: 'standalone-inline',
          eventData: { inline: true, stepName: 'inline', input: new Uint8Array([2]) },
        },
      },
      {
        event: {
          eventType: 'step_completed' as const,
          correlationId: 'standalone-inline',
          eventData: { result: new Uint8Array([3]) },
        },
      },
      { event: rateRequest('rate-a', 'batch-key') },
      { event: rateRequest('rate-invalid', '$reserved') },
      { event: rateRequest('rate-b', 'batch-key') },
      { event: rateRequest('rate-c', 'batch-key', new Date(Date.now() + 1000)) },
    ];
    const params = { inBand: true, expectedSeqInBand: 1, eventCount: 1 };
    const batch = await events.createBatch(runId, requests, params);
    expect(batch.allocated).toBe(7);
    expect(batch.results.map((entry) => entry.event?.eventType ?? entry.status)).toEqual([
      'step_created',
      'step_started',
      'step_started',
      'step_completed',
      'rate_acquired',
      400,
      'rate_created',
      'rate_failed',
    ]);
    expect(batch.events?.map((event) => event.eventId)).toEqual([slotToEventId(2)]);
    expect(batch.results[1]?.step?.status).toBe('running');
    const list = await events.list({ runId });
    expect(list.snapshot).toEqual({ seq: 9, seqInBand: 8 });
    expect(list.data.map((event) => event.eventId)).toEqual(
      Array.from({ length: 9 }, (_, index) => slotToEventId(index + 1)),
    );
    await expect(events.createBatch(runId, requests, params)).rejects.toMatchObject({
      name: 'InBandSupersededError',
    });
    const duplicate = await events.createBatch(
      runId,
      [
        requests[0],
        {
          event: {
            eventType: 'step_completed',
            correlationId: 'paired',
            eventData: { result: [] },
          },
        },
      ],
      { inBand: true, expectedSeqInBand: 8, eventCount: 9 },
    );
    expect(duplicate.allocated).toBe(0);
    expect(duplicate.results.map((item) => item.error)).toEqual([
      'conflict',
      'batch-earlier-position-failed',
    ]);
    expect((await events.list({ runId })).snapshot).toEqual(list.snapshot);
  });

  describeStorageContract(() => ({ events, runs, steps }));

  it('matches status arrays and strips only step inputs from create and list', async () => {
    const pending = await createRun();
    const running = await createRun();
    await events.create(running.runId, { eventType: 'run_started' });
    const ids = (await runs.list({ status: ['pending', 'running'] })).data.map((run) => run.runId);
    expect(ids).toEqual(expect.arrayContaining([pending.runId, running.runId]));
    expect((await runs.list({ status: [] })).data).toEqual([]);

    const result = await events.create(
      running.runId,
      {
        eventType: 'step_created',
        correlationId: 'stable-replay',
        eventData: { stepName: 'replay', input: ['step-input'] },
      },
      { resolveData: 'skip-step-inputs' },
    );
    expect(result.step?.input).toEqual(['step-input']);
    expect(result.event).toMatchObject({
      eventType: 'step_created',
      eventData: { stepName: 'replay' },
    });
    expect(result.event).not.toHaveProperty('eventData.input');
    await events.create(running.runId, {
      eventType: 'step_completed',
      correlationId: 'stable-replay',
      eventData: { result: [42] },
    });
    const log = await events.list({ runId: running.runId, resolveData: 'skip-step-inputs' });
    expect(log.data[0]).toHaveProperty('eventData.input');
    expect(log.data[2]).not.toHaveProperty('eventData.input');
    expect(log.data[3]).toHaveProperty('eventData.result', [42]);
  });

  it('recovers a pending retention purge from the database', async () => {
    const { run } = await events.create(null, {
      eventType: 'run_created',
      eventData: { deploymentId: 'stable', workflowName: 'purge-backstop', input: ['secret'] },
    });
    if (!run) throw new Error('Expected a run');
    await events.create(run.runId, { eventType: 'run_cancelled' });
    await db.insert(schema.pendingPurges).values({ runId: run.runId });

    await startPurgeBackstop(db)();

    expect((await runs.get(run.runId)).expiredAt).toBeInstanceOf(Date);
    expect(await db.select().from(schema.pendingPurges)).toEqual([]);
  });

  it('refuses a force claim against a live owner on spec seven', async () => {
    const { run: victim } = await events.create(null, {
      eventType: 'run_created',
      specVersion: 7,
      eventData: { deploymentId: 'stable', workflowName: 'old-owner', input: [] },
    });
    if (!victim) throw new Error('Expected a run');
    const contender = await createRun();
    const token = 'older-hook-token';
    await events.create(victim.runId, {
      eventType: 'hook_created',
      correlationId: 'older-hook',
      specVersion: 7,
      eventData: { token },
    });
    const result = await events.create(contender.runId, {
      eventType: 'hook_created',
      correlationId: 'newer-hook',
      eventData: { token, force: true },
    });
    expect(result.event).toMatchObject({
      eventType: 'hook_conflict',
      eventData: { forceRefusedReason: 'victim-spec-version' },
    });
    expect(await hooks.getByToken(token)).toHaveProperty('runId', victim.runId);
  });

  it('bootstraps run_started at slot one and retains the creation payload', async () => {
    const runId = `wrun_${ulid()}`;
    const code = new Uint8Array([1, 3, 5]);
    const result = await events.create(runId, {
      eventType: 'run_started',
      eventData: {
        deploymentId: 'stable',
        workflowName: 'stable-workflow',
        input: new Uint8Array([0]),
        dynamicWorkflowCode: code,
      },
    });
    expect(result.event?.eventId).toBe(slotToEventId(FIRST_EVENT_SLOT));
    expect(result.run).toMatchObject({ status: 'running', dynamicWorkflowCode: code });
    expect((await events.list({ runId })).data).toEqual([result.event]);
    const lean = await events.list({ runId, resolveData: 'none' });
    expect(lean.data[0]).not.toHaveProperty('eventData.dynamicWorkflowCode');
    expect((await runs.get(runId, { resolveData: 'none' })).dynamicWorkflowCode).toBeUndefined();
  });

  it('purges both possible orderings of a late outcome and a zero-retention finish', async () => {
    const { run } = await events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'test',
        workflowName: 'retention',
        input: ['secret'],
        attributes: { [RETENTION_ATTRIBUTE]: '0' },
        allowReservedAttributes: true,
      },
    });
    if (!run) throw new Error('Expected a run');
    const stream = createStreamer(db).streams;
    await stream.write(run.runId, 'stable-purge', 'secret');
    await createStep(run.runId, 'retention-racing');
    await createStep(run.runId, 'retention-late');
    await Promise.all([
      events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: ['finished'] },
      }),
      events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: 'retention-racing',
        eventData: { result: ['secret'] },
      }),
    ]);
    await events.create(run.runId, {
      eventType: 'step_failed',
      correlationId: 'retention-late',
      eventData: { error: new Uint8Array([1, 2, 3]) },
    });
    await stream.write(run.runId, 'stable-purge', 'late secret');
    const expired = await runs.get(run.runId);
    expect(expired.status).toBe('completed');
    expect(expired.expiredAt).toBeInstanceOf(Date);
    expect(expired.input).toBeUndefined();
    expect(expired.output).toBeUndefined();
    expect((await steps.get(run.runId, 'retention-racing')).output).toBeUndefined();
    expect((await steps.get(run.runId, 'retention-late')).error).toBeUndefined();
    const log = await events.list({ runId: run.runId });
    expect(log.data).toHaveLength(6);
    expect(
      log.data.every((event) => !('eventData' in event) || event.eventData === undefined),
    ).toBe(true);
    expect(await stream.getChunks!(run.runId, 'stable-purge')).toMatchObject({ data: [] });
    expect(await stream.list(run.runId)).toEqual(['stable-purge']);
    expect((await runs.deleteDataMany!({ runIds: [run.runId] })).summary.alreadyDeleted).toBe(1);
  });

  it('transfers hook ownership and directs an in-flight resume to the winner', async () => {
    const victim = await createRun();
    const winner = await createRun();
    const token = 'stable-takeover';
    await events.create(victim.runId, {
      eventType: 'hook_created',
      correlationId: 'victim-hook',
      eventData: { token },
    });
    const claimed = await events.create(winner.runId, {
      eventType: 'hook_created',
      correlationId: 'winner-hook',
      eventData: { token, force: true },
    });
    const from = { runId: victim.runId, hookId: 'victim-hook' };
    expect(claimed.hook?.claimedFrom).toMatchObject(from);
    expect(claimed.event).toMatchObject({ eventData: { forceClaimedFrom: from } });
    expect(await hooks.getByToken(token)).toMatchObject({
      runId: winner.runId,
      hookId: 'winner-hook',
    });
    expect((await events.list({ runId: victim.runId })).data.at(-1)).toMatchObject({
      eventType: 'hook_disposed',
      eventData: { forceClaimedBy: { runId: winner.runId, hookId: 'winner-hook' } },
    });
    await expect(
      events.create(victim.runId, {
        eventType: 'hook_received',
        correlationId: 'victim-hook',
        eventData: { token, payload: ['resume'] },
      }),
    ).rejects.toMatchObject({ name: 'HookForceClaimedError', claimedByRunId: winner.runId });
  });

  describe('migrations', () => {
    it('converges on a database provisioned before the ledger existed', async () => {
      // Simulate a pre-ledger database: schema present, ledger absent. The
      // re-run must classify every statement as already applied (errno
      // tolerance) and rebuild the ledger.
      await connection.query('DROP TABLE `workflow`.`__migrations`');
      await applyMigrations(connection);
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT `tag` FROM `workflow`.`__migrations` ORDER BY `tag`',
      );
      expect(rows.map((row) => row.tag)).toEqual(
        MIGRATION_FILES.map((file) => file.replace(/\.sql$/, '')),
      );
    });
  });

  describe('Event idempotency', () => {
    it('rejects a duplicate run_created with EntityConflictError', async () => {
      const workflowName = 'test-workflow-idempotent';
      const eventData = {
        eventType: 'run_created' as const,
        eventData: { deploymentId: 'test-deployment', workflowName, input: [] },
      };

      const result1 = await events.create(null, eventData);
      expect(result1.run).toBeDefined();
      const runId = result1.run!.runId;

      // A redelivered run_created must not return the existing run AND
      // append a second run_created row; core catches EntityConflictError
      // as "the run already exists" on its concurrent-create path.
      await expect(events.create(runId, eventData)).rejects.toMatchObject({
        name: 'EntityConflictError',
      });

      const listResult = await runs.list({ workflowName });
      expect(listResult.data.some((r) => r.runId === runId)).toBe(true);

      const eventList = await events.list({ runId });
      expect(eventList.data.filter((e) => e.eventType === 'run_created')).toHaveLength(1);
    });

    it('concurrent run_created deliveries leave exactly one event row', async () => {
      const eventData = {
        eventType: 'run_created' as const,
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'test-workflow-run-race',
          input: [],
        },
      };
      const first = await events.create(null, eventData);
      const runId = first.run!.runId;

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => events.create(runId, eventData)),
      );
      expect(results.every((r) => r.status === 'rejected')).toBe(true);
      expectRejectedWith(results, 'EntityConflictError');

      const eventList = await events.list({ runId });
      expect(eventList.data.filter((e) => e.eventType === 'run_created')).toHaveLength(1);
    });

    it('rejects a duplicate step_created with EntityConflictError', async () => {
      const run = await createRun();
      const stepId = 'step-idempotent';
      const eventData = {
        eventType: 'step_created' as const,
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      };

      const result1 = await events.create(run.runId, eventData);
      expect(result1.step).toBeDefined();
      expect(result1.step!.stepId).toBe(stepId);

      // Redelivered step_created: the runtime catches EntityConflictError as
      // its dedup signal. Returning success would append a second step_created
      // row and poison replay with ReplayDivergenceError.
      await expect(events.create(run.runId, eventData)).rejects.toSatisfy((err: unknown) =>
        EntityConflictError.is(err),
      );

      const listResult = await steps.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(1);
      expect(listResult.data[0].stepId).toBe(stepId);

      const eventList = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(eventList.data.filter((e) => e.eventType === 'step_created')).toHaveLength(1);
    });

    it('rejects a duplicate wait_created with EntityConflictError', async () => {
      const run = await createRun();
      const waitId = 'wait-idempotent';
      const eventData = {
        eventType: 'wait_created' as const,
        correlationId: waitId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      };

      await events.create(run.runId, eventData);

      // Waits have no entity table; the event log unique index is the only
      // guard against a replayed wait_created duplicating the log.
      await expect(events.create(run.runId, eventData)).rejects.toSatisfy((err: unknown) =>
        EntityConflictError.is(err),
      );

      const eventList = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(eventList.data.filter((e) => e.eventType === 'wait_created')).toHaveLength(1);
    });

    it('completes a partial step_created write on redelivery', async () => {
      const run = await createRun();
      const stepId = 'step-orphaned';
      const eventData = {
        eventType: 'step_created' as const,
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      };

      await events.create(run.runId, eventData);
      // Simulate a crash between the step INSERT and the event INSERT: the
      // entity row survives but the creation event never became durable.
      await connection.query(
        "DELETE FROM `workflow`.`workflow_events` WHERE `type` = 'step_created' AND `correlation_id` = ?",
        [stepId],
      );

      const result = await events.create(run.runId, eventData);
      expect(result.step?.stepId).toBe(stepId);

      const eventList = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(eventList.data.filter((e) => e.eventType === 'step_created')).toHaveLength(1);
    });

    it('should handle duplicate hook_created events', async () => {
      const run = await createRun();
      const hookId1 = 'hook-idempotent-1';
      const hookId2 = 'hook-idempotent-2';

      const result1 = await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId1,
        eventData: { token: 'test-token-1' },
      });
      expect(result1.hook).toBeDefined();

      const result2 = await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId2,
        eventData: { token: 'test-token-2' },
      });
      expect(result2.hook).toBeDefined();

      const listResult = await hooks.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(2);
      expect(listResult.data.some((h) => h.hookId === hookId1)).toBe(true);
      expect(listResult.data.some((h) => h.hookId === hookId2)).toBe(true);
    });

    it('should not create duplicate run_started event on replay', async () => {
      const run = await createRun();

      // First run_started
      const result1 = await events.create(run.runId, {
        eventType: 'run_started',
      });
      expect(result1.run?.status).toBe('running');
      expect(result1.run?.startedAt).toBeInstanceOf(Date);
      const originalStartedAt = result1.run!.startedAt!;

      // Second run_started (replay scenario, should be idempotent)
      const result2 = await events.create(run.runId, {
        eventType: 'run_started',
      });
      expect(result2.run?.status).toBe('running');
      // startedAt should be preserved from first call
      expect(result2.run!.startedAt!.getTime()).toBe(originalStartedAt.getTime());

      // Only ONE run_started event should exist in the log
      const eventList = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      const runStartedEvents = eventList.data.filter((e) => e.eventType === 'run_started');
      expect(runStartedEvents).toHaveLength(1);
    });
  });

  // v5 slot identity: every event id is the event's dense 1-based position
  // in its run's log, allocated at the commit and settled by the composite
  // primary key. The conformance suite covers the happy path; these pin the
  // MySQL-specific concurrency and bump-and-report behavior.
  describe('slot-numbered event ids', () => {
    it('numbers events densely from 1 in canonical form', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await createStep(run.runId, 'step-slot');

      const list = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(list.data.length).toBeGreaterThanOrEqual(3);
      list.data.forEach((e, i) => {
        expect(eventIdToSlot(e.eventId)).toBe(FIRST_EVENT_SLOT + i);
        expect(e.eventId).toBe(slotToEventId(FIRST_EVENT_SLOT + i));
      });
    });

    it('settles a concurrent fan-out on unique dense slots', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });

      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          events.create(run.runId, {
            eventType: 'step_created',
            correlationId: `step-fanout-${i}`,
            eventData: { stepName: 'fanout', input: [] },
          }),
        ),
      );

      // run_created took slot 1 and run_started slot 2; the fan-out must
      // occupy 3..10 with no duplicates and no holes.
      const slots = results.map((r) => eventIdToSlot(r.event!.eventId)).sort((a, b) => a! - b!);
      expect(slots).toEqual(Array.from({ length: 8 }, (_, i) => i + 3));
    });

    it('bumps a stale eventCount and reports the skipped span', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await createStep(run.runId, 'step-bump-taken'); // takes slot 3

      // Writer whose loaded log held 2 events expects slot 3; the write must
      // commit at 4 and report the event occupying the skipped slot 3.
      const bumped = await events.create(
        run.runId,
        {
          eventType: 'step_created',
          correlationId: 'step-bump-stale',
          eventData: { stepName: 'bumped', input: [] },
        },
        { eventCount: 2 },
      );
      expect(eventIdToSlot(bumped.event!.eventId)).toBe(4);
      expect(bumped.events?.map((e) => e.eventId)).toEqual([slotToEventId(3)]);
      expect(bumped.hasMore).toBe(false);
      expect(bumped.cursor).toBeNull();

      // An up-to-date count reports nothing.
      const clean = await events.create(
        run.runId,
        {
          eventType: 'step_created',
          correlationId: 'step-bump-fresh',
          eventData: { stepName: 'fresh', input: [] },
        },
        { eventCount: 4 },
      );
      expect(eventIdToSlot(clean.event!.eventId)).toBe(5);
      expect(clean.events).toBeUndefined();
    });
  });

  describe('maxEvents', () => {
    it('reports the per-run event ceiling on both run_started paths', async () => {
      const run = await createRun();

      const started = await events.create(run.runId, { eventType: 'run_started' });
      expect(started.maxEvents).toBe(25_000);

      // The idempotent replay path is the easy miss: core reads maxEvents only
      // off the run_started response, so it must be carried here too.
      const replayed = await events.create(run.runId, { eventType: 'run_started' });
      expect(replayed.maxEvents).toBe(25_000);
    });
  });

  it('should create and retrieve entities', async () => {
    const run = await createRun();
    expect(run.runId).toBeDefined();
    expect(run.status).toBe('pending');

    const retrieved = await runs.get(run.runId);
    expect(retrieved.runId).toBe(run.runId);

    const step = await createStep(run.runId, 'test-step-1');
    expect(step.stepId).toBe('test-step-1');
    expect(step.status).toBe('pending');

    const retrievedStep = await steps.get(run.runId, step.stepId);
    expect(retrievedStep.stepId).toBe(step.stepId);
  });

  it('persists specVersion on runs, steps, hooks and events', async () => {
    const run = await createRun();
    expect(run.specVersion).toBeTypeOf('number');

    const step = await createStep(run.runId, 'step-spec-version');
    expect(step.specVersion).toBeTypeOf('number');

    const hookResult = await events.create(run.runId, {
      eventType: 'hook_created',
      correlationId: 'hook-spec-version',
      eventData: { token: 'token-spec-version' },
    });
    expect(hookResult.hook?.specVersion).toBeTypeOf('number');
  });

  it('stamps created runs with the same spec version the world declares', async () => {
    // Single source: the declaration and the stamped default both come from
    // mintedSpecVersion(), so an env-pinned world (WORKFLOW_SEALED_LOG=0)
    // can never stamp a run above what it advertises.
    const run = await createRun();
    expect(run.specVersion).toBe(mintedSpecVersion());

    const world = createWorld({ databaseUrl: dbUrl, redis: redisUrl });
    try {
      expect(world.specVersion).toBe(run.specVersion);
    } finally {
      await world.close();
    }
  });

  describe('Terminal transition guards', () => {
    it('rejects run_failed after run_completed with EntityConflictError', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: ['done'] },
      });

      await expect(
        events.create(run.runId, {
          eventType: 'run_failed',
          eventData: { error: 'boom' },
        }),
      ).rejects.toSatisfy((err: unknown) => EntityConflictError.is(err));

      const retrieved = await runs.get(run.runId);
      expect(retrieved.status).toBe('completed');
    });

    it('rejects step_completed on a terminal step with EntityConflictError', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const step = await createStep(run.runId, 'step-terminal');
      await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      await events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: step.stepId,
        eventData: { result: ['ok'] },
      });

      await expect(
        events.create(run.runId, {
          eventType: 'step_completed',
          correlationId: step.stepId,
          eventData: { result: ['dup'] },
        }),
      ).rejects.toSatisfy((err: unknown) => EntityConflictError.is(err));
    });
  });

  describe('retryAfter backoff', () => {
    it('throws TooEarlyError when step_started arrives before retryAfter', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const step = await createStep(run.runId, 'step-retry');
      await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      await events.create(run.runId, {
        eventType: 'step_retrying',
        correlationId: step.stepId,
        eventData: {
          error: 'transient',
          retryAfter: new Date(Date.now() + 60_000),
        },
      });

      await expect(
        events.create(run.runId, {
          eventType: 'step_started',
          correlationId: step.stepId,
        }),
      ).rejects.toSatisfy(
        (err: unknown) => TooEarlyError.is(err) && (err as TooEarlyError).retryAfter! > 0,
      );
    });

    it('clears retryAfter once the step starts after the backoff window', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const step = await createStep(run.runId, 'step-retry-clear');
      await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      await events.create(run.runId, {
        eventType: 'step_retrying',
        correlationId: step.stepId,
        eventData: {
          error: 'transient',
          retryAfter: new Date(Date.now() - 1_000),
        },
      });

      const restarted = await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      expect(restarted.step?.status).toBe('running');
      expect(restarted.step?.retryAfter).toBeUndefined();
      expect(restarted.step?.attempt).toBe(2);
    });
  });

  describe('hook_created semantics', () => {
    it('throws EntityConflictError on a replayed hook_created for the same hook', async () => {
      const run = await createRun();
      const create = () =>
        events.create(run.runId, {
          eventType: 'hook_created',
          correlationId: 'hook-replay',
          eventData: { token: 'token-replay' },
        });

      const first = await create();
      expect(first.hook?.hookId).toBe('hook-replay');

      await expect(create()).rejects.toSatisfy((err: unknown) => EntityConflictError.is(err));

      // No hook_conflict event may be persisted for the run's own hook
      const eventList = await events.list({ runId: run.runId });
      expect(eventList.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
      // And exactly one hook_created row: a second one would poison replay
      // with ReplayDivergenceError.
      expect(
        eventList.data.filter(
          (e) => e.eventType === 'hook_created' && e.correlationId === 'hook-replay',
        ),
      ).toHaveLength(1);
    });

    it('completes the partial write when the hook row exists without its event', async () => {
      const run = await createRun();
      // Simulate a crash between the hook INSERT and the event INSERT
      await db.insert(schema.hooks).values({
        runId: run.runId,
        hookId: 'hook-orphan',
        token: 'token-orphan',
        ownerId: '',
        projectId: '',
        environment: '',
      });

      const result = await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-orphan',
        eventData: { token: 'token-orphan' },
      });
      expect(result.event?.eventType).toBe('hook_created');
      expect(result.hook?.hookId).toBe('hook-orphan');

      const eventList = await events.list({ runId: run.runId });
      expect(eventList.data.filter((e) => e.eventType === 'hook_created')).toHaveLength(1);
    });

    it('emits hook_conflict with conflictingRunId when another run holds the token', async () => {
      const runA = await createRun();
      const runB = await createRun();

      await events.create(runA.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-owner',
        eventData: { token: 'token-contested' },
      });

      const result = await events.create(runB.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-contender',
        eventData: { token: 'token-contested' },
      });
      expect(result.hook).toBeUndefined();
      expect(expectEventType(result.event, 'hook_conflict').eventData).toMatchObject({
        token: 'token-contested',
        conflictingRunId: runA.runId,
      });
    });
  });
  // `resolveData: 'none'` now projects the payload columns out of the SQL
  // instead of reading them and stripping them in JS. The rows must still
  // satisfy the entity schemas, and 'all' must be unaffected.
  describe("resolveData: 'none' column projection", () => {
    it('omits run input/output but keeps the rest of the entity intact', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: [{ big: 'x'.repeat(1000) }] },
      });

      const full = await runs.get(run.runId);
      expect(full.output).toBeDefined();

      const lean = await runs.get(run.runId, { resolveData: 'none' });
      expect(lean.input).toBeUndefined();
      expect(lean.output).toBeUndefined();
      // Everything else must survive the projection.
      expect(lean.runId).toBe(run.runId);
      expect(lean.workflowName).toBe(full.workflowName);
      expect(lean.deploymentId).toBe(full.deploymentId);
      expect(lean.status).toBe('completed');
      expect(lean.specVersion).toBe(full.specVersion);
      expect(lean.createdAt).toBeInstanceOf(Date);
      expect(lean.completedAt).toBeInstanceOf(Date);
    });

    it('omits step input/output but keeps the rest of the entity intact', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const step = await createStep(run.runId, 'step-projection');
      await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      await events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: step.stepId,
        eventData: { result: [{ big: 'y'.repeat(1000) }] },
      });

      const full = await steps.get(run.runId, step.stepId);
      expect(full.output).toBeDefined();

      const lean = await steps.get(run.runId, step.stepId, { resolveData: 'none' });
      expect(lean.input).toBeUndefined();
      expect(lean.output).toBeUndefined();
      expect(lean.stepId).toBe(step.stepId);
      expect(lean.runId).toBe(run.runId);
      expect(lean.stepName).toBe(full.stepName);
      expect(lean.status).toBe('completed');
      expect(lean.attempt).toBe(full.attempt);
      expect(lean.createdAt).toBeInstanceOf(Date);
    });

    it('projects in list queries too', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await createStep(run.runId, 'step-list-projection');

      const runList = await runs.list({ pagination: { limit: 10 }, resolveData: 'none' });
      expect(runList.data.length).toBeGreaterThan(0);
      for (const r of runList.data) {
        expect(r.input).toBeUndefined();
        expect(r.output).toBeUndefined();
        expect(r.runId).toBeTruthy();
        expect(r.status).toBeTruthy();
      }

      const stepList = await steps.list({
        runId: run.runId,
        pagination: { limit: 10 },
        resolveData: 'none',
      });
      expect(stepList.data.length).toBeGreaterThan(0);
      for (const st of stepList.data) {
        expect(st.input).toBeUndefined();
        expect(st.output).toBeUndefined();
        expect(st.stepId).toBeTruthy();
      }
    });

    it("returns the entity from events.create under resolveData 'none'", async () => {
      const run = await createRun();
      const started = await events.create(
        run.runId,
        { eventType: 'run_started' },
        { resolveData: 'none' },
      );
      expect(started.run?.runId).toBe(run.runId);
      expect(started.run?.status).toBe('running');
      expect(started.run?.input).toBeUndefined();
    });

    // `step_created` carries both a ref field (`input`) and display metadata
    // (`stepName`), so it distinguishes stripping refs from dropping eventData
    // wholesale. Event types outside the ref map are a no-op and prove nothing.
    it('strips only the event ref field and keeps sibling metadata', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-strip-refs',
        eventData: { stepName: 'chargeCard', input: ['card-1'] },
      });

      const lean = await events.list({
        runId: run.runId,
        pagination: { limit: 50 },
        resolveData: 'none',
      });
      const leanEvent = expectEventType(
        lean.data.find((e) => e.eventType === 'step_created'),
        'step_created',
      );
      expect(leanEvent.eventData).toEqual({ stepName: 'chargeCard' });

      const full = await events.list({ runId: run.runId, pagination: { limit: 50 } });
      const fullEvent = expectEventType(
        full.data.find((e) => e.eventType === 'step_created'),
        'step_created',
      );
      expect(fullEvent.eventData).toEqual({ stepName: 'chargeCard', input: ['card-1'] });
    });
  });

  describe('events.listByCorrelationId run scoping', () => {
    const sharedCorrelationId = 'wait-shared-correlation';

    // Both runs can create a wait with the same correlation ID.
    async function seedInterleavedRuns() {
      const runA = await createRun('scoping-workflow-a');
      const runB = await createRun('scoping-workflow-b');

      const a1 = await events.create(runA.runId, {
        eventType: 'wait_created',
        correlationId: sharedCorrelationId,
        eventData: { resumeAt: new Date() },
      });
      const b1 = await events.create(runB.runId, {
        eventType: 'wait_created',
        correlationId: sharedCorrelationId,
        eventData: { resumeAt: new Date() },
      });
      const a2 = await events.create(runA.runId, {
        eventType: 'wait_completed',
        correlationId: sharedCorrelationId,
      });
      const b2 = await events.create(runB.runId, {
        eventType: 'wait_completed',
        correlationId: sharedCorrelationId,
      });
      const a3 = await events.create(runA.runId, {
        eventType: 'attr_set',
        correlationId: sharedCorrelationId,
        eventData: { writer: { type: 'workflow' }, changes: [{ key: 'test', value: 'a' }] },
      });
      const b3 = await events.create(runB.runId, {
        eventType: 'attr_set',
        correlationId: sharedCorrelationId,
        eventData: { writer: { type: 'workflow' }, changes: [{ key: 'test', value: 'b' }] },
      });

      return {
        runA: runA.runId,
        runB: runB.runId,
        a: [a1, a2, a3].map((r) => r.event!.eventId),
        b: [b1, b2, b3].map((r) => r.event!.eventId),
      };
    }

    it('scopes events to the requested run', async () => {
      const seeded = await seedInterleavedRuns();

      const result = await events.listByCorrelationId({
        correlationId: sharedCorrelationId,
        runId: seeded.runA,
        pagination: {},
      });

      expect(result.data.map((e) => e.eventId)).toEqual(seeded.a);
      expect(result.data.every((e) => e.runId === seeded.runA)).toBe(true);
      expect(result.hasMore).toBe(false);
    });

    it('paginates the scoped set without gaps or duplicates', async () => {
      const seeded = await seedInterleavedRuns();

      const page1 = await events.listByCorrelationId({
        correlationId: sharedCorrelationId,
        runId: seeded.runA,
        pagination: { limit: 2 },
      });

      expect(page1.data.map((e) => e.eventId)).toEqual([seeded.a[0], seeded.a[1]]);
      expect(page1.hasMore).toBe(true);
      expect(page1.cursor).toBe(seeded.a[1]);

      const page2 = await events.listByCorrelationId({
        correlationId: sharedCorrelationId,
        runId: seeded.runA,
        pagination: { limit: 2, cursor: page1.cursor ?? undefined },
      });

      expect(page2.data.map((e) => e.eventId)).toEqual([seeded.a[2]]);
      expect(page2.hasMore).toBe(false);
    });
  });

  describe('Streamer', () => {
    async function readAll(stream: ReadableStream<Uint8Array>): Promise<string[]> {
      const reader = stream.getReader();
      const out: string[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        out.push(Buffer.from(value).toString('utf-8'));
      }
      return out;
    }

    async function writeStream(runId: string, name: string, count: number): Promise<string[]> {
      const expected: string[] = [];
      for (let i = 0; i < count; i++) {
        const chunk = `chunk-${String(i).padStart(2, '0')}`;
        expected.push(chunk);
        await streamer.streams.write(runId, name, chunk);
      }
      await streamer.streams.close(runId, name);
      return expected;
    }

    it('delivers bursty same-millisecond chunks in order without loss', async () => {
      const run = await createRun();
      const expected = await writeStream(run.runId, 'strm-order', 25);

      const received = await readAll(await streamer.streams.get(run.runId, 'strm-order'));
      expect(received).toEqual(expected);
    });

    it('honors positive and negative startIndex', async () => {
      const run = await createRun();
      const expected = await writeStream(run.runId, 'strm-offset', 12);

      const fromTen = await readAll(await streamer.streams.get(run.runId, 'strm-offset', 10));
      expect(fromTen).toEqual(expected.slice(10));

      const lastFive = await readAll(await streamer.streams.get(run.runId, 'strm-offset', -5));
      expect(lastFive).toEqual(expected.slice(-5));
    });

    it('implements getInfo, getChunks pagination, and list', async () => {
      const run = await createRun();
      const expected = await writeStream(run.runId, 'strm-meta', 15);

      expect(await streamer.streams.getInfo(run.runId, 'strm-meta')).toEqual({
        tailIndex: 14,
        done: true,
      });

      const pageOne = await streamer.streams.getChunks(run.runId, 'strm-meta', { limit: 10 });
      expect(pageOne.hasMore).toBe(true);
      expect(pageOne.done).toBe(true);
      expect(pageOne.data.map((c) => c.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(pageOne.data.map((c) => Buffer.from(c.data).toString('utf-8'))).toEqual(
        expected.slice(0, 10),
      );

      const pageTwo = await streamer.streams.getChunks(run.runId, 'strm-meta', {
        limit: 10,
        cursor: pageOne.cursor ?? undefined,
      });
      expect(pageTwo.hasMore).toBe(false);
      expect(pageTwo.data.map((c) => c.index)).toEqual([10, 11, 12, 13, 14]);
      expect(pageTwo.data.map((c) => Buffer.from(c.data).toString('utf-8'))).toEqual(
        expected.slice(10),
      );

      expect(await streamer.streams.list(run.runId)).toEqual(['strm-meta']);
    });
  });

  describe('Queue durability', () => {
    it('deduplicates idempotency keys, stores delays durably, and round-trips binary payloads', async () => {
      const queue = createQueue(redisClient, {
        databaseUrl: 'mysql://unused',
        redis: 'redis://unused',
        jobPrefix: 'testq_',
      });

      const input = new Uint8Array([1, 2, 3, 255]);
      const message = {
        runId: 'wrun_queue_test',
        runInput: {
          input,
          deploymentId: 'test-deployment',
          workflowName: 'queue-flow',
          specVersion: 3,
        },
      };

      await queue.queue('__wkf_workflow_wrun_queue_test', message, {
        idempotencyKey: 'idem-1',
      });
      // Duplicate enqueue with the same idempotency key is dropped
      await queue.queue('__wkf_workflow_wrun_queue_test', message, {
        idempotencyKey: 'idem-1',
      });
      expect(await redisClient.llen('testq_flows')).toBe(1);

      // The reservation is a per-key TTL'd string, not an immortal set member
      const ttl = await redisClient.ttl('testq_flows:idempotent:idem-1');
      expect(ttl).toBeGreaterThan(0);

      // The stored envelope round-trips Uint8Array values intact
      const payload = await redisClient.lindex('testq_flows', 0);
      const envelope = parse<{ message: { runInput?: { input: unknown } } }>(payload!);
      expect(envelope.message.runInput?.input).toBeInstanceOf(Uint8Array);
      expect(Array.from(envelope.message.runInput?.input as Uint8Array)).toEqual([1, 2, 3, 255]);

      // Delayed deliveries are persisted in the delayed sorted set, not an
      // in-process timer.
      await queue.queue('__wkf_workflow_wrun_queue_test', message, {
        idempotencyKey: 'idem-2',
        delaySeconds: 60,
      });
      expect(await redisClient.zcard('testq_flows:delayed')).toBe(1);
      expect(await redisClient.llen('testq_flows')).toBe(1);
    });
  });
});
