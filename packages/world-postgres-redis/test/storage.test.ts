import { SPEC_VERSION_RATE_LIMITS } from '@workflow/world';
import type { CreateEventRequest, Event } from '@workflow/world';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import { IN_BAND_SEQ_AT_RUN_CREATION } from '@workflow/world';
import { capabilities } from '../src/capabilities.js';
import { ulid } from 'ulid';
import { atomicStartHookConformance } from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { lte } from 'drizzle-orm';
import { createStreamer } from '../src/streamer.js';
import { execSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import {
  asEventRequest,
  describeStorageContract,
  expectEventType,
  expectRejectedWith,
} from '@fantasticfour/testing';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { EntityConflictError, TooEarlyError, WorkflowRunNotFoundError } from '@workflow/errors';
import type { Hook, Step, WorkflowRun } from '@workflow/world';
import {
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  mintedSpecVersion,
  RETENTION_ATTRIBUTE,
  slotToEventId,
} from '@workflow/world';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { createClient, Schema } from '../src/drizzle/index.js';
import { createRunUpdateSubscriber } from '../src/notify.js';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createSnapshotsStorage,
  createStepsStorage,
  startPurgeBackstop,
} from '../src/storage.js';

// Helper types for events storage
type EventsStorage = ReturnType<typeof createEventsStorage>;

// Helper functions to create entities through events.create
async function createRun(
  events: EventsStorage,
  data: {
    deploymentId: string;
    workflowName: string;
    input: any[];
    executionContext?: Record<string, unknown>;
  },
): Promise<WorkflowRun> {
  const result = await events.create(null, {
    eventType: 'run_created',
    eventData: data,
  });
  if (!result.run) {
    throw new Error('Expected run to be created');
  }
  return result.run;
}

async function updateRun(
  events: EventsStorage,
  runId: string,
  eventType: 'run_started' | 'run_completed' | 'run_failed',
  eventData?: Record<string, unknown>,
): Promise<WorkflowRun> {
  // `eventType` is the union of all three run transitions here, so no single
  // eventData shape narrows against it; callers pass the payload their case
  // needs. See asEventRequest for why this widening is confined to helpers
  // whose tag is a parameter.
  const result = await events.create(runId, asEventRequest({ eventType, eventData }));
  if (!result.run) {
    throw new Error('Expected run to be updated');
  }
  return result.run;
}

async function createStep(
  events: EventsStorage,
  runId: string,
  data: {
    stepId: string;
    stepName: string;
    input: any[];
  },
): Promise<Step> {
  const result = await events.create(runId, {
    eventType: 'step_created',
    correlationId: data.stepId,
    eventData: { stepName: data.stepName, input: data.input },
  });
  if (!result.step) {
    throw new Error('Expected step to be created');
  }
  return result.step;
}

async function updateStep(
  events: EventsStorage,
  runId: string,
  stepId: string,
  eventType: 'step_started' | 'step_completed' | 'step_failed',
  eventData?: Record<string, unknown>,
): Promise<Step> {
  const result = await events.create(
    runId,
    asEventRequest({ eventType, correlationId: stepId, eventData }),
  );
  if (!result.step) {
    throw new Error('Expected step to be updated');
  }
  return result.step;
}

async function createHook(
  events: EventsStorage,
  runId: string,
  data: {
    hookId: string;
    token: string;
    metadata?: unknown;
  },
): Promise<Hook> {
  const result = await events.create(runId, {
    eventType: 'hook_created',
    correlationId: data.hookId,
    eventData: { token: data.token, metadata: data.metadata },
  });
  if (!result.hook) {
    throw new Error('Expected hook to be created');
  }
  return result.hook;
}

describe('Storage (Postgres integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let sql: ReturnType<typeof postgres>;
  let drizzle: ReturnType<typeof createClient>;
  let runStatusWaiter: ReturnType<typeof createRunUpdateSubscriber>;
  let runs: ReturnType<typeof createRunsStorage>;
  let steps: ReturnType<typeof createStepsStorage>;
  let hooks: ReturnType<typeof createHooksStorage>;
  let events: ReturnType<typeof createEventsStorage>;

  it('matches status arrays and strips only step inputs from create and list', async () => {
    const pending = await createRun(events, {
      deploymentId: 'stable',
      workflowName: 'stable',
      input: [],
    });
    const running = await createRun(events, {
      deploymentId: 'stable',
      workflowName: 'stable',
      input: [],
    });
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
    await drizzle.insert(Schema.pendingPurges).values({ runId: run.runId });

    await startPurgeBackstop(drizzle)();

    expect((await runs.get(run.runId)).expiredAt).toBeInstanceOf(Date);
    expect(await drizzle.select().from(Schema.pendingPurges)).toEqual([]);
  });

  it('refuses a force claim against a live owner on spec seven', async () => {
    const { run: victim } = await events.create(null, {
      eventType: 'run_created',
      specVersion: 7,
      eventData: { deploymentId: 'stable', workflowName: 'old-owner', input: [] },
    });
    if (!victim) throw new Error('Expected a run');
    const contender = await createRun(events, {
      deploymentId: 'stable',
      workflowName: 'stable',
      input: [],
    });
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
    const stream = createStreamer(sql, drizzle).streams;
    await stream.write(run.runId, 'stable-purge', 'secret');
    await createStep(events, run.runId, {
      stepId: 'retention-racing',
      stepName: 'retention',
      input: ['secret'],
    });
    await createStep(events, run.runId, {
      stepId: 'retention-late',
      stepName: 'retention',
      input: ['secret'],
    });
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

  it('releases a retained hook token when its retention ends', async () => {
    const run = await createRun(events, {
      deploymentId: 'stable',
      workflowName: 'stable',
      input: [],
    });
    const token = 'retention-token';
    const hookId = 'retention-hook';
    await events.create(run.runId, {
      eventType: 'hook_created',
      correlationId: hookId,
      eventData: { token, tokenRetentionUntil: new Date(Date.now() + 60_000) },
    });
    await events.create(run.runId, { eventType: 'run_cancelled' });
    expect(await hooks.getByToken(token)).toMatchObject({ hookId });

    await sql`UPDATE workflow.workflow_hooks SET token_retention_until = now() - interval '1 hour'
      WHERE hook_id = ${hookId}`;
    await expect(hooks.getByToken(token)).rejects.toMatchObject({ name: 'HookNotFoundError' });
    await expect(hooks.get(hookId)).rejects.toMatchObject({ name: 'HookNotFoundError' });
    expect((await hooks.list({ runId: run.runId })).data).toEqual([]);

    const next = await createRun(events, {
      deploymentId: 'stable',
      workflowName: 'stable',
      input: [],
    });
    const created = await events.create(next.runId, {
      eventType: 'hook_created',
      correlationId: 'subsequent-hook',
      eventData: { token },
    });
    expect(created.hook?.runId).toBe(next.runId);
  });

  it('transfers hook ownership and directs an in-flight resume to the winner', async () => {
    const victim = await createRun(events, {
      deploymentId: 'stable',
      workflowName: 'stable',
      input: [],
    });
    const winner = await createRun(events, {
      deploymentId: 'stable',
      workflowName: 'stable',
      input: [],
    });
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

  async function truncateTables() {
    await sql`TRUNCATE TABLE workflow.workflow_rate_limits, workflow.workflow_snapshots, workflow.workflow_stream_write_locks, workflow.workflow_in_band_fences, workflow.workflow_start_hook_admissions, workflow.workflow_events, workflow.workflow_event_slots, workflow.workflow_steps, workflow.workflow_hooks, workflow.workflow_waits, workflow.workflow_runs, workflow.workflow_stream_chunks, workflow.workflow_pending_purges RESTART IDENTITY CASCADE`;
  }

  beforeAll(async () => {
    vi.stubEnv('WORKFLOW_SPEC_VERSION', '8');
    // Start PostgreSQL container
    container = await new PostgreSqlContainer('postgres:15-alpine').start();
    const dbUrl = container.getConnectionUri();
    process.env.DATABASE_URL = dbUrl;
    process.env.WORKFLOW_POSTGRES_URL = dbUrl;

    // Apply schema through the real setup CLI, twice: the second run must
    // be a no-op (the applied-migrations ledger skips every file).
    execSync('pnpm db:push', {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: process.env,
    });
    execSync('pnpm db:push', {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: process.env,
    });

    // Initialize database clients and storage
    sql = postgres(dbUrl, { max: 10 });
    drizzle = createClient(sql);
    runStatusWaiter = createRunUpdateSubscriber(sql);
    runs = createRunsStorage(drizzle, runStatusWaiter);
    steps = createStepsStorage(drizzle);
    hooks = createHooksStorage(drizzle);
    events = createEventsStorage(drizzle);
  }, 120_000);

  beforeEach(async () => {
    await truncateTables();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await sql.end();
    await container.stop();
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
      const transaction = drizzle.transaction.bind(drizzle);
      const lostResponse = new Error('Lost response after commit');
      const fault = vi
        .spyOn(drizzle, 'transaction')
        .mockImplementationOnce(async (write, config) => {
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

  it.each([
    { startIndex: -2, expected: [2, 3] },
    { startIndex: -10, expected: [1, 2, 3] },
    { startIndex: 10, expected: [] },
  ])('reads a closed stream from chunk offset $startIndex', async ({ startIndex, expected }) => {
    const run = await createRun(events, {
      deploymentId: 'stream',
      workflowName: 'stream',
      input: [],
    });
    const { streams } = createStreamer(sql, drizzle);
    for (const value of [1, 2, 3]) {
      await streams.write(run.runId, 'offset', new Uint8Array([value]));
    }
    await streams.close(run.runId, 'offset');
    const reader = (await streams.get(run.runId, 'offset', startIndex)).getReader();
    const bytes: number[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes.push(...value);
      }
      expect(bytes).toEqual(expected);
    } finally {
      await reader.cancel();
    }
  });

  const actualNow = Date.now;
  atomicStartHookConformance({
    name: 'postgres-redis',
    storage: () => ({ events, runs, hooks }),
    capabilities: () => capabilities,
    newRunId: () => `wrun_${ulid(Date.now())}`,
    secondEvents: () => createEventsStorage(drizzle),
    advanceClock(ms) {
      if (ms === 0) vi.useRealTimers();
      else {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(actualNow() + ms);
      }
    },
    async passRetention(until) {
      await drizzle
        .update(Schema.hooks)
        .set({ tokenRetentionUntil: new Date(actualNow() - 1000) })
        .where(lte(Schema.hooks.tokenRetentionUntil, until));
    },
  });

  inBandFenceConformance({
    name: 'postgres-redis',
    events: () => events,
    capabilities: () => capabilities,
    newRunId: () => `wrun_${ulid()}`,
    atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
    secondEvents: () => createEventsStorage(drizzle),
  });

  it('streams new slots from a second storage instance and stops after unsubscribe', async () => {
    const run = await createRun(events, { deploymentId: 'feed', workflowName: 'feed', input: [] });
    const sink = vi.fn<(event: Event) => void>();
    const onError = vi.fn();
    if (!events.subscribe) throw new Error('Event subscriptions are unavailable');
    const stop = events.subscribe(run.runId, 1, sink, { onError });
    const writer = createEventsStorage(drizzle);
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
      await setTimeout(200);
      expect(sink).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('orders session chunks across two writers and waits for durability on close', async () => {
    const run = await createRun(events, {
      deploymentId: 'stream',
      workflowName: 'stream',
      input: [],
    });
    const a = createStreamer(sql, drizzle).streams;
    const b = createStreamer(sql, drizzle).streams;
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
    const running = await createRun(events, {
      deploymentId: 'bulk',
      workflowName: 'bulk',
      input: [],
    });
    const completed = await createRun(events, {
      deploymentId: 'bulk',
      workflowName: 'bulk',
      input: [],
    });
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
    const run = await createRun(events, { deploymentId: 'vm', workflowName: 'vm', input: [] });
    const snapshots = createSnapshotsStorage(drizzle);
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
    const other = createEventsStorage(drizzle);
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

  describe('runs', () => {
    describe('create via events', () => {
      it('should create a new workflow run', async () => {
        const run = await createRun(events, {
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          executionContext: { userId: 'user-1' },
          input: ['arg1', 'arg2'],
        });

        expect(run.runId).toMatch(/^wrun_/);
        expect(run.deploymentId).toBe('deployment-123');
        expect(run.status).toBe('pending');
        expect(run.workflowName).toBe('test-workflow');
        expect(run.executionContext).toEqual({ userId: 'user-1' });
        expect(run.input).toEqual(['arg1', 'arg2']);
        expect(run.output).toBeUndefined();
        expect(run.error).toBeUndefined();
        expect(run.startedAt).toBeUndefined();
        expect(run.completedAt).toBeUndefined();
        expect(run.createdAt).toBeInstanceOf(Date);
        expect(run.updatedAt).toBeInstanceOf(Date);
      });

      it('should handle minimal run data', async () => {
        const run = await createRun(events, {
          deploymentId: 'deployment-123',
          workflowName: 'minimal-workflow',
          input: [],
        });

        expect(run.executionContext).toBeUndefined();
        expect(run.input).toEqual([]);
      });
    });

    describe('get', () => {
      it('should retrieve an existing run', async () => {
        const created = await createRun(events, {
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: ['arg'],
        });

        const retrieved = await runs.get(created.runId);
        expect(retrieved.runId).toBe(created.runId);
        expect(retrieved.workflowName).toBe('test-workflow');
        expect(retrieved.input).toEqual(['arg']);
      });

      it('should throw WorkflowRunNotFoundError for non-existent run', async () => {
        await expect(runs.get('missing')).rejects.toSatisfy((error) =>
          WorkflowRunNotFoundError.is(error),
        );
      });
    });

    describe('update via events', () => {
      it('should update run status to running', async () => {
        const created = await createRun(events, {
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        const updated = await updateRun(events, created.runId, 'run_started');
        expect(updated.status).toBe('running');
        expect(updated.startedAt).toBeInstanceOf(Date);
      });

      it('should update run status to completed', async () => {
        const created = await createRun(events, {
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        const updated = await updateRun(events, created.runId, 'run_completed', {
          output: [{ result: 42 }],
        });
        expect(updated.status).toBe('completed');
        expect(updated.completedAt).toBeInstanceOf(Date);
        expect(updated.output).toEqual([{ result: 42 }]);
      });

      it('should update run status to failed', async () => {
        const created = await createRun(events, {
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        const updated = await updateRun(events, created.runId, 'run_failed', {
          error: 'Something went wrong',
        });

        expect(updated.status).toBe('failed');
        // v5 stores the serialized error payload verbatim.
        expect(updated.error).toBe('Something went wrong');
        expect(updated.completedAt).toBeInstanceOf(Date);
      });
    });

    describe('list', () => {
      it('should list all runs', async () => {
        const run1 = await createRun(events, {
          deploymentId: 'deployment-1',
          workflowName: 'workflow-1',
          input: [],
        });

        await setTimeout(2);

        const run2 = await createRun(events, {
          deploymentId: 'deployment-2',
          workflowName: 'workflow-2',
          input: [],
        });

        const result = await runs.list();

        expect(result.data).toHaveLength(2);
        // Should be in descending order (most recent first)
        expect(result.data[0].runId).toBe(run2.runId);
        expect(result.data[1].runId).toBe(run1.runId);
        expect(result.data[0].createdAt.getTime()).toBeGreaterThan(
          result.data[1].createdAt.getTime(),
        );
      });

      it('should filter runs by workflowName', async () => {
        await createRun(events, {
          deploymentId: 'deployment-1',
          workflowName: 'workflow-1',
          input: [],
        });
        const run2 = await createRun(events, {
          deploymentId: 'deployment-2',
          workflowName: 'workflow-2',
          input: [],
        });

        const result = await runs.list({ workflowName: 'workflow-2' });

        expect(result.data).toHaveLength(1);
        expect(result.data[0].runId).toBe(run2.runId);
      });

      it('should support pagination', async () => {
        for (let i = 0; i < 5; i++) {
          await createRun(events, {
            deploymentId: `deployment-${i}`,
            workflowName: `workflow-${i}`,
            input: [],
          });
        }

        const page1 = await runs.list({
          pagination: { limit: 2 },
        });

        expect(page1.data).toHaveLength(2);
        expect(page1.cursor).not.toBeNull();

        const page2 = await runs.list({
          pagination: { limit: 2, cursor: page1.cursor || undefined },
        });

        expect(page2.data).toHaveLength(2);
        expect(page2.data[0].runId).not.toBe(page1.data[0].runId);
      });
    });
  });

  describe('runs.getMany', () => {
    it('returns runs in input order with null for missing ids', async () => {
      const runA = await createRun(events, {
        deploymentId: 'deployment-many-a',
        workflowName: 'many-a',
        input: [],
      });
      const runB = await createRun(events, {
        deploymentId: 'deployment-many-b',
        workflowName: 'many-b',
        input: [],
      });

      const result = await runs.getMany!([runB.runId, 'wrun_missing', runA.runId, runA.runId]);

      expect(result).toHaveLength(4);
      expect(result[0]?.runId).toBe(runB.runId);
      expect(result[1]).toBeNull();
      expect(result[2]?.runId).toBe(runA.runId);
      expect(result[3]?.runId).toBe(runA.runId);
    });

    it('returns an empty array for empty input', async () => {
      expect(await runs.getMany!([])).toEqual([]);
    });

    it('strips input and output with resolveData none', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-many-none',
        workflowName: 'many-none',
        input: ['payload'],
      });

      const [snapshot] = await runs.getMany!([run.runId], { resolveData: 'none' });
      expect(snapshot?.runId).toBe(run.runId);
      expect(snapshot?.input).toBeUndefined();
      expect(snapshot?.output).toBeUndefined();
    });
  });

  describe('runs.waitForTerminalStatus', () => {
    it('returns immediately when the run is already terminal', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-wait-done',
        workflowName: 'wait-done',
        input: [],
      });
      await updateRun(events, run.runId, 'run_completed', { output: ['done'] });

      const startedAt = Date.now();
      const result = await runs.waitForTerminalStatus!(run.runId, { timeoutMs: 5_000 });
      expect(result.status).toBe('completed');
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    });

    it('returns the latest non-terminal snapshot when the timeout elapses', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-wait-timeout',
        workflowName: 'wait-timeout',
        input: [],
      });
      await updateRun(events, run.runId, 'run_started');

      const result = await runs.waitForTerminalStatus!(run.runId, { timeoutMs: 300 });
      expect(result.status).toBe('running');
    });

    it('wakes on the run-update NOTIFY well before the poll backstop', async () => {
      // Push the backstop out of reach so only the NOTIFY can win.
      process.env.WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS = '60000';
      try {
        const run = await createRun(events, {
          deploymentId: 'deployment-wait-notify',
          workflowName: 'wait-notify',
          input: [],
        });
        await updateRun(events, run.runId, 'run_started');

        // Park briefly so the shared LISTEN connection is established before
        // the terminal write fires its notification.
        await runStatusWaiter.wait('wrun_listen_warmup', 250);

        const startedAt = Date.now();
        const wait = runs.waitForTerminalStatus!(run.runId, { timeoutMs: 20_000 });
        await setTimeout(100);
        await updateRun(events, run.runId, 'run_completed', { output: [] });

        const result = await wait;
        expect(result.status).toBe('completed');
        expect(Date.now() - startedAt).toBeLessThan(8_000);
      } finally {
        delete process.env.WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS;
      }
    });

    it('returns promptly when the abort signal fires', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-wait-abort',
        workflowName: 'wait-abort',
        input: [],
      });
      await updateRun(events, run.runId, 'run_started');

      const controller = new AbortController();
      const startedAt = Date.now();
      const wait = runs.waitForTerminalStatus!(run.runId, {
        timeoutMs: 20_000,
        signal: controller.signal,
      });
      await setTimeout(100);
      controller.abort();

      const result = await wait;
      expect(result.status).toBe('running');
      expect(Date.now() - startedAt).toBeLessThan(3_000);
    });

    it('propagates WorkflowRunNotFoundError', async () => {
      await expect(
        runs.waitForTerminalStatus!('wrun_wait_missing', { timeoutMs: 100 }),
      ).rejects.toSatisfy((error) => WorkflowRunNotFoundError.is(error));
    });
  });

  describe('steps', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    describe('create via events', () => {
      it('should create a new step', async () => {
        const step = await createStep(events, testRunId, {
          stepId: 'step-123',
          stepName: 'test-step',
          input: ['input1', 'input2'],
        });

        expect(step.runId).toBe(testRunId);
        expect(step.stepId).toBe('step-123');
        expect(step.stepName).toBe('test-step');
        expect(step.status).toBe('pending');
        expect(step.input).toEqual(['input1', 'input2']);
        expect(step.output).toBeUndefined();
        expect(step.error).toBeUndefined();
        expect(step.attempt).toBe(0); // steps are created with attempt 0
        expect(step.startedAt).toBeUndefined();
        expect(step.completedAt).toBeUndefined();
        expect(step.createdAt).toBeInstanceOf(Date);
        expect(step.updatedAt).toBeInstanceOf(Date);
      });
    });

    describe('get', () => {
      it('should retrieve a step with runId and stepId', async () => {
        const created = await createStep(events, testRunId, {
          stepId: 'step-123',
          stepName: 'test-step',
          input: ['input1'],
        });

        const retrieved = await steps.get(testRunId, 'step-123');

        expect(retrieved.stepId).toBe(created.stepId);
      });

      it('should throw error for non-existent step', async () => {
        await expect(steps.get(testRunId, 'missing-step')).rejects.toMatchObject({ status: 404 });
      });
    });

    describe('update via events', () => {
      it('should update step status to running via step_started event', async () => {
        await createStep(events, testRunId, {
          stepId: 'step-123',
          stepName: 'test-step',
          input: ['input1'],
        });

        const updated = await updateStep(events, testRunId, 'step-123', 'step_started');

        expect(updated.status).toBe('running');
        expect(updated.startedAt).toBeInstanceOf(Date);
        expect(updated.attempt).toBe(1);
      });

      it('should update step status to completed via step_completed event', async () => {
        await createStep(events, testRunId, {
          stepId: 'step-123',
          stepName: 'test-step',
          input: ['input1'],
        });

        const updated = await updateStep(events, testRunId, 'step-123', 'step_completed', {
          result: ['ok'],
        });

        expect(updated.status).toBe('completed');
        expect(updated.completedAt).toBeInstanceOf(Date);
        expect(updated.output).toEqual(['ok']);
      });

      it('should update step status to failed via step_failed event', async () => {
        await createStep(events, testRunId, {
          stepId: 'step-123',
          stepName: 'test-step',
          input: ['input1'],
        });

        const updated = await updateStep(events, testRunId, 'step-123', 'step_failed', {
          error: 'Step failed',
        });

        expect(updated.status).toBe('failed');
        // v5 stores the serialized error payload verbatim.
        expect(updated.error).toBe('Step failed');
        expect(updated.completedAt).toBeInstanceOf(Date);
      });
    });

    describe('list', () => {
      it('should list all steps for a run', async () => {
        const step1 = await createStep(events, testRunId, {
          stepId: 'step-1',
          stepName: 'first-step',
          input: [],
        });
        const step2 = await createStep(events, testRunId, {
          stepId: 'step-2',
          stepName: 'second-step',
          input: [],
        });

        const result = await steps.list({
          runId: testRunId,
        });

        expect(result.data).toHaveLength(2);
        // Should be in descending order
        expect(result.data[0].stepId).toBe(step2.stepId);
        expect(result.data[1].stepId).toBe(step1.stepId);
        expect(result.data[0].createdAt.getTime()).toBeGreaterThanOrEqual(
          result.data[1].createdAt.getTime(),
        );
      });

      it('should support pagination', async () => {
        for (let i = 0; i < 5; i++) {
          await createStep(events, testRunId, {
            stepId: `step-${i}`,
            stepName: `step-name-${i}`,
            input: [],
          });
        }

        const page1 = await steps.list({
          runId: testRunId,
          pagination: { limit: 2 },
        });

        expect(page1.data).toHaveLength(2);
        expect(page1.cursor).not.toBeNull();

        const page2 = await steps.list({
          runId: testRunId,
          pagination: { limit: 2, cursor: page1.cursor || undefined },
        });

        expect(page2.data).toHaveLength(2);
        expect(page2.data[0].stepId).not.toBe(page1.data[0].stepId);
      });
    });
  });

  describe('events', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    describe('create', () => {
      it('should create a new event', async () => {
        await createStep(events, testRunId, {
          stepId: 'corr_123',
          stepName: 'test-step',
          input: [],
        });

        const result = await events.create(testRunId, {
          eventType: 'step_started' as const,
          correlationId: 'corr_123',
        });

        expect(result.event?.runId).toBe(testRunId);
        // run_created took slot 1, step_created slot 2, so this is slot 3.
        expect(result.event?.eventId).toBe(slotToEventId(3));
        expect(result.event?.eventType).toBe('step_started');
        expect(result.event?.correlationId).toBe('corr_123');
        expect(result.event?.createdAt).toBeInstanceOf(Date);
      });

      it('should handle run completed events', async () => {
        const result = await events.create(testRunId, {
          eventType: 'run_completed' as const,
          eventData: { output: [{ result: 42 }] },
        });

        expect(result.event?.eventType).toBe('run_completed');
        expect(result.event?.correlationId).toBeUndefined();
      });

      it('should create a new event with null byte in payload', async () => {
        await createStep(events, testRunId, {
          stepId: 'corr_123_null',
          stepName: 'test-step-null',
          input: [],
        });
        await events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'corr_123_null',
        });

        const result = await events.create(testRunId, {
          eventType: 'step_failed' as const,
          correlationId: 'corr_123_null',
          eventData: { error: 'Error with null byte \u0000 in message' },
        });

        expect(result.event?.runId).toBe(testRunId);
        expect(eventIdToSlot(result.event!.eventId)).not.toBeNull();
        expect(result.event?.eventType).toBe('step_failed');
        expect(result.event?.correlationId).toBe('corr_123_null');
        expect(result.event?.createdAt).toBeInstanceOf(Date);
      });
    });

    describe('list', () => {
      it('should list all events for a run', async () => {
        const result1 = await events.create(testRunId, {
          eventType: 'run_started' as const,
        });

        await setTimeout(2);

        await createStep(events, testRunId, {
          stepId: 'corr-step-1',
          stepName: 'test-step',
          input: [],
        });

        const result2 = await events.create(testRunId, {
          eventType: 'step_started' as const,
          correlationId: 'corr-step-1',
        });

        const result = await events.list({
          runId: testRunId,
          pagination: { sortOrder: 'asc' },
        });

        // 4 events: run_created, run_started, step_created, step_started
        expect(result.data).toHaveLength(4);
        expect(result.data[0].eventType).toBe('run_created');
        expect(result.data[1].eventId).toBe(result1.event?.eventId);
        expect(result.data[3].eventId).toBe(result2.event?.eventId);
        expect(result.data[3].createdAt.getTime()).toBeGreaterThanOrEqual(
          result.data[1].createdAt.getTime(),
        );
      });

      it('should list events in descending order when explicitly requested', async () => {
        await events.create(testRunId, {
          eventType: 'run_started' as const,
        });

        await setTimeout(2);

        await createStep(events, testRunId, {
          stepId: 'corr-step-1',
          stepName: 'test-step',
          input: [],
        });

        const result2 = await events.create(testRunId, {
          eventType: 'step_started' as const,
          correlationId: 'corr-step-1',
        });

        const result = await events.list({
          runId: testRunId,
          pagination: { sortOrder: 'desc' },
        });

        expect(result.data).toHaveLength(4);
        expect(result.data[0].eventId).toBe(result2.event?.eventId);
        expect(result.data[3].eventType).toBe('run_created');
      });

      it('should support pagination', async () => {
        for (let i = 0; i < 5; i++) {
          await createStep(events, testRunId, {
            stepId: `corr_${i}`,
            stepName: `test-step-${i}`,
            input: [],
          });
          await events.create(testRunId, {
            eventType: 'step_started',
            correlationId: `corr_${i}`,
          });
          await events.create(testRunId, {
            eventType: 'step_completed',
            correlationId: `corr_${i}`,
            eventData: { result: [i] },
          });
        }

        const page1 = await events.list({
          runId: testRunId,
          pagination: { limit: 2 },
        });

        expect(page1.data).toHaveLength(2);
        expect(page1.cursor).not.toBeNull();

        const page2 = await events.list({
          runId: testRunId,
          pagination: { limit: 2, cursor: page1.cursor || undefined },
        });

        expect(page2.data).toHaveLength(2);
        expect(page2.data[0].eventId).not.toBe(page1.data[0].eventId);
      });
    });

    describe('listByCorrelationId', () => {
      it('should list all events with a specific correlation ID', async () => {
        const correlationId = 'step-abc123';

        await createStep(events, testRunId, {
          stepId: correlationId,
          stepName: 'test-step',
          input: [],
        });

        const result1 = await events.create(testRunId, {
          eventType: 'step_started',
          correlationId,
        });

        await setTimeout(2);

        const result2 = await events.create(testRunId, {
          eventType: 'step_completed',
          correlationId,
          eventData: { result: ['success'] },
        });

        // Create events with different correlation IDs
        await createStep(events, testRunId, {
          stepId: 'different-step',
          stepName: 'different-step',
          input: [],
        });
        await events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'different-step',
        });
        await events.create(testRunId, {
          eventType: 'run_completed',
          eventData: { output: ['done'] },
        });

        const result = await events.listByCorrelationId({
          correlationId,
          runId: testRunId,
          pagination: {},
        });

        // 3 events: step_created, step_started, step_completed
        expect(result.data).toHaveLength(3);
        expect(result.data[0].eventType).toBe('step_created');
        expect(result.data[1].eventId).toBe(result1.event?.eventId);
        expect(result.data[2].eventId).toBe(result2.event?.eventId);
      });

      it('should return empty list for non-existent correlation ID', async () => {
        await createStep(events, testRunId, {
          stepId: 'existing-step',
          stepName: 'existing-step',
          input: [],
        });
        await events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'existing-step',
        });

        const result = await events.listByCorrelationId({
          correlationId: 'non-existent-correlation-id',
          runId: testRunId,
          pagination: {},
        });

        expect(result.data).toHaveLength(0);
        expect(result.hasMore).toBe(false);
        expect(result.cursor).toBeNull();
      });

      it('should handle hook lifecycle events', async () => {
        const hookId = 'hook_test123';

        const createdResult = await events.create(testRunId, {
          eventType: 'hook_created' as const,
          correlationId: hookId,
          eventData: { token: 'lifecycle-test-token' },
        });

        await setTimeout(2);

        const received1Result = await events.create(testRunId, {
          eventType: 'hook_received' as const,
          correlationId: hookId,
          eventData: { payload: { request: 1 } },
        });

        await setTimeout(2);

        const received2Result = await events.create(testRunId, {
          eventType: 'hook_received' as const,
          correlationId: hookId,
          eventData: { payload: { request: 2 } },
        });

        await setTimeout(2);

        const disposedResult = await events.create(testRunId, {
          eventType: 'hook_disposed' as const,
          correlationId: hookId,
        });

        const result = await events.listByCorrelationId({
          correlationId: hookId,
          runId: testRunId,
          pagination: {},
        });

        expect(result.data).toHaveLength(4);
        expect(result.data[0].eventId).toBe(createdResult.event?.eventId);
        expect(result.data[0].eventType).toBe('hook_created');
        expect(result.data[1].eventId).toBe(received1Result.event?.eventId);
        expect(result.data[1].eventType).toBe('hook_received');
        expect(result.data[2].eventId).toBe(received2Result.event?.eventId);
        expect(result.data[2].eventType).toBe('hook_received');
        expect(result.data[3].eventId).toBe(disposedResult.event?.eventId);
        expect(result.data[3].eventType).toBe('hook_disposed');
      });

      const sharedCorrelationId = 'wait-shared-correlation';

      // Both runs can create a wait with the same correlation ID.
      async function seedInterleavedRuns() {
        const runA = await createRun(events, {
          deploymentId: 'deployment-a',
          workflowName: 'scoping-workflow-a',
          input: [],
        });
        const runB = await createRun(events, {
          deploymentId: 'deployment-b',
          workflowName: 'scoping-workflow-b',
          input: [],
        });

        const a1 = await events.create(runA.runId, {
          eventType: 'wait_created' as const,
          correlationId: sharedCorrelationId,
          eventData: { resumeAt: new Date() },
        });
        const b1 = await events.create(runB.runId, {
          eventType: 'wait_created' as const,
          correlationId: sharedCorrelationId,
          eventData: { resumeAt: new Date() },
        });
        const a2 = await events.create(runA.runId, {
          eventType: 'wait_completed' as const,
          correlationId: sharedCorrelationId,
        });
        const b2 = await events.create(runB.runId, {
          eventType: 'wait_completed' as const,
          correlationId: sharedCorrelationId,
        });
        const a3 = await events.create(runA.runId, {
          eventType: 'attr_set' as const,
          correlationId: sharedCorrelationId,
          eventData: { writer: { type: 'workflow' }, changes: [{ key: 'test', value: 'a' }] },
        });
        const b3 = await events.create(runB.runId, {
          eventType: 'attr_set' as const,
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

      it('should scope events to the requested run', async () => {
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

      it('should paginate the scoped set without gaps or duplicates', async () => {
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
  });

  describe('step terminal state validation', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    it('should reject step_started on completed step', async () => {
      await createStep(events, testRunId, {
        stepId: 'step_terminal_1',
        stepName: 'test-step',
        input: [],
      });
      await updateStep(events, testRunId, 'step_terminal_1', 'step_completed', {
        result: ['ok'],
      });

      await expect(
        updateStep(events, testRunId, 'step_terminal_1', 'step_started'),
      ).rejects.toThrow(/terminal/i);
    });

    it('should reject step_completed on already completed step', async () => {
      await createStep(events, testRunId, {
        stepId: 'step_terminal_2',
        stepName: 'test-step',
        input: [],
      });
      await updateStep(events, testRunId, 'step_terminal_2', 'step_completed', {
        result: ['ok'],
      });

      await expect(
        updateStep(events, testRunId, 'step_terminal_2', 'step_completed', {
          result: ['ok2'],
        }),
      ).rejects.toThrow(/terminal/i);
    });

    it('should reject step_failed on completed step', async () => {
      await createStep(events, testRunId, {
        stepId: 'step_terminal_3',
        stepName: 'test-step',
        input: [],
      });
      await updateStep(events, testRunId, 'step_terminal_3', 'step_completed', {
        result: ['ok'],
      });

      await expect(
        updateStep(events, testRunId, 'step_terminal_3', 'step_failed', {
          error: 'Should not work',
        }),
      ).rejects.toThrow(/terminal/i);
    });

    it('should reject step_started on failed step', async () => {
      await createStep(events, testRunId, {
        stepId: 'step_failed_1',
        stepName: 'test-step',
        input: [],
      });
      await updateStep(events, testRunId, 'step_failed_1', 'step_failed', {
        error: 'Failed permanently',
      });

      await expect(updateStep(events, testRunId, 'step_failed_1', 'step_started')).rejects.toThrow(
        /terminal/i,
      );
    });
  });

  describe('run terminal state validation', () => {
    it('should reject run_started on completed run', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await updateRun(events, run.runId, 'run_completed', { output: ['done'] });

      await expect(updateRun(events, run.runId, 'run_started')).rejects.toThrow(/terminal/i);
    });

    it('should reject step_created on completed run', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await updateRun(events, run.runId, 'run_completed', { output: ['done'] });

      await expect(
        createStep(events, run.runId, {
          stepId: 'new_step',
          stepName: 'test-step',
          input: [],
        }),
      ).rejects.toThrow(/terminal/i);
    });

    it('should reject hook_created on completed run', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await updateRun(events, run.runId, 'run_completed', { output: ['done'] });

      await expect(
        createHook(events, run.runId, {
          hookId: 'new_hook',
          token: 'new-token',
        }),
      ).rejects.toThrow(/terminal/i);
    });

    it('should throw EntityConflictError when failing a completed run', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await updateRun(events, run.runId, 'run_completed', { output: ['done'] });

      await expect(
        events.create(run.runId, {
          eventType: 'run_failed',
          eventData: { error: 'boom' },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

      const persisted = await runs.get(run.runId);
      expect(persisted.status).toBe('completed');
      expect(persisted.output).toEqual(['done']);
    });

    it('should throw EntityConflictError when cancelling a completed run', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await updateRun(events, run.runId, 'run_completed', { output: ['done'] });

      await expect(events.create(run.runId, { eventType: 'run_cancelled' })).rejects.toSatisfy(
        (error) => EntityConflictError.is(error),
      );

      // Run stays parseable and completed, never a cancelled run with output
      const persisted = await runs.get(run.runId);
      expect(persisted.status).toBe('completed');
    });

    it('should allow run_cancelled on already cancelled run (idempotent)', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await events.create(run.runId, { eventType: 'run_cancelled' });

      const result = await events.create(run.runId, {
        eventType: 'run_cancelled',
      });
      expect(result.run?.status).toBe('cancelled');
    });
  });

  describe('event ordering validation', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    it('should reject step_completed before step_created', async () => {
      await expect(
        events.create(testRunId, {
          eventType: 'step_completed',
          correlationId: 'nonexistent_step',
          eventData: { result: ['ok'] },
        }),
      ).rejects.toThrow(/not found/i);
    });

    it('should reject step_started before step_created', async () => {
      await expect(
        events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'nonexistent_step_started',
        }),
      ).rejects.toThrow(/not found/i);
    });

    it('should reject hook_disposed before hook_created', async () => {
      await expect(
        events.create(testRunId, {
          eventType: 'hook_disposed',
          correlationId: 'nonexistent_hook',
        }),
      ).rejects.toThrow(/not found/i);
    });

    it('should reject hook_received before hook_created', async () => {
      await expect(
        events.create(testRunId, {
          eventType: 'hook_received',
          correlationId: 'nonexistent_hook_received',
          eventData: { payload: {} },
        }),
      ).rejects.toThrow(/not found/i);
    });
  });

  describe('step_retrying event handling', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    it('should set step status to pending and record error', async () => {
      await createStep(events, testRunId, {
        stepId: 'step_retry_1',
        stepName: 'test-step',
        input: [],
      });
      await updateStep(events, testRunId, 'step_retry_1', 'step_started');

      const result = await events.create(testRunId, {
        eventType: 'step_retrying',
        correlationId: 'step_retry_1',
        eventData: {
          error: 'Temporary failure',
          retryAfter: new Date(Date.now() + 5000),
        },
      });

      expect(result.step?.status).toBe('pending');
      expect(result.step?.error).toBe('Temporary failure');
      expect(result.step?.retryAfter).toBeInstanceOf(Date);
    });

    it('should throw TooEarlyError when step_started arrives before retryAfter', async () => {
      await createStep(events, testRunId, {
        stepId: 'step_too_early',
        stepName: 'test-step',
        input: [],
      });
      await updateStep(events, testRunId, 'step_too_early', 'step_started');

      await events.create(testRunId, {
        eventType: 'step_retrying',
        correlationId: 'step_too_early',
        eventData: {
          error: 'Temporary failure',
          retryAfter: new Date(Date.now() + 60_000),
        },
      });

      await expect(
        updateStep(events, testRunId, 'step_too_early', 'step_started'),
      ).rejects.toSatisfy((error) => TooEarlyError.is(error));
    });

    it('should clear retryAfter once the step starts again', async () => {
      await createStep(events, testRunId, {
        stepId: 'step_retry_clear',
        stepName: 'test-step',
        input: [],
      });
      await updateStep(events, testRunId, 'step_retry_clear', 'step_started');

      await events.create(testRunId, {
        eventType: 'step_retrying',
        correlationId: 'step_retry_clear',
        eventData: {
          error: 'Temporary failure',
          retryAfter: new Date(Date.now() - 1000),
        },
      });

      const restarted = await updateStep(events, testRunId, 'step_retry_clear', 'step_started');
      expect(restarted.retryAfter).toBeUndefined();
      expect(restarted.attempt).toBe(2);
    });

    it('should increment attempt when step_started is called after step_retrying', async () => {
      await createStep(events, testRunId, {
        stepId: 'step_retry_2',
        stepName: 'test-step',
        input: [],
      });

      const started1 = await updateStep(events, testRunId, 'step_retry_2', 'step_started');
      expect(started1.attempt).toBe(1);

      await events.create(testRunId, {
        eventType: 'step_retrying',
        correlationId: 'step_retry_2',
        eventData: { error: 'Temporary failure' },
      });

      const started2 = await updateStep(events, testRunId, 'step_retry_2', 'step_started');
      expect(started2.attempt).toBe(2);
    });
  });

  describe('hook token conflict', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    it('should return hook_conflict event with conflictingRunId for duplicate token', async () => {
      const token = 'unique-token-test';

      await events.create(testRunId, {
        eventType: 'hook_created' as const,
        correlationId: 'hook_1',
        eventData: { token },
      });

      const run2 = await createRun(events, {
        deploymentId: 'deployment-456',
        workflowName: 'test-workflow-2',
        input: [],
      });

      const result = await events.create(run2.runId, {
        eventType: 'hook_created' as const,
        correlationId: 'hook_2',
        eventData: { token },
      });

      expect(expectEventType(result.event, 'hook_conflict').eventData).toMatchObject({
        token,
        conflictingRunId: testRunId,
      });
      expect(result.hook).toBeUndefined();
    });

    it('should throw EntityConflictError for a re-delivered hook_created of the same hook', async () => {
      const token = 'same-hook-duplicate-token';

      await events.create(testRunId, {
        eventType: 'hook_created' as const,
        correlationId: 'hook_same',
        eventData: { token },
      });

      await expect(
        events.create(testRunId, {
          eventType: 'hook_created' as const,
          correlationId: 'hook_same',
          eventData: { token },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

      // No hook_conflict event may be written into the run's log
      const eventList = await events.list({ runId: testRunId, pagination: { sortOrder: 'asc' } });
      expect(eventList.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
      // And exactly one hook_created row: a second one would poison replay
      // with ReplayDivergenceError.
      expect(
        eventList.data.filter(
          (e) => e.eventType === 'hook_created' && e.correlationId === 'hook_same',
        ),
      ).toHaveLength(1);
    });

    it('should allow token reuse after hook is disposed', async () => {
      const token = 'reusable-token-test';

      await events.create(testRunId, {
        eventType: 'hook_created' as const,
        correlationId: 'hook_reuse_1',
        eventData: { token },
      });

      await events.create(testRunId, {
        eventType: 'hook_disposed' as const,
        correlationId: 'hook_reuse_1',
      });

      const run2 = await createRun(events, {
        deploymentId: 'deployment-789',
        workflowName: 'test-workflow-3',
        input: [],
      });

      const result = await events.create(run2.runId, {
        eventType: 'hook_created' as const,
        correlationId: 'hook_reuse_2',
        eventData: { token },
      });

      expect(result.hook).toBeDefined();
      expect(result.hook?.token).toBe(token);
    });
  });

  describe('Event idempotency - creation events', () => {
    it('rejects a duplicate step_created with EntityConflictError', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-idempotency',
        workflowName: 'test-workflow-idempotency',
        input: [],
      });
      const stepId = 'step-idempotent-test';

      // First step_created event
      const result1 = await events.create(run.runId, {
        eventType: 'step_created',
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      });
      expect(result1.step).toBeDefined();
      expect(result1.step!.stepId).toBe(stepId);

      // Redelivered step_created: the runtime catches EntityConflictError as
      // its dedup signal. Returning success would append a second
      // step_created row and poison replay with ReplayDivergenceError.
      await expect(
        events.create(run.runId, {
          eventType: 'step_created',
          correlationId: stepId,
          eventData: { stepName: 'test-step', input: ['input1'] },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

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
      const run = await createRun(events, {
        deploymentId: 'deployment-idempotency',
        workflowName: 'test-workflow-wait-idempotency',
        input: [],
      });
      const waitId = 'wait-idempotent-test';
      const eventData = {
        eventType: 'wait_created' as const,
        correlationId: waitId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      };

      await events.create(run.runId, eventData);

      // Waits have no entity table; the event log unique index is the only
      // guard against a replayed wait_created duplicating the log.
      await expect(events.create(run.runId, eventData)).rejects.toSatisfy((error) =>
        EntityConflictError.is(error),
      );

      const eventList = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(eventList.data.filter((e) => e.eventType === 'wait_created')).toHaveLength(1);
    });

    it('should handle duplicate run_created events', async () => {
      // First run_created event
      const result1 = await events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'test-workflow-run-idempotent',
          input: [],
        },
      });
      expect(result1.run).toBeDefined();
      const runId = result1.run!.runId;

      // Duplicate run_created (replay scenario): must not return the
      // existing run AND append a second run_created row. Core catches
      // EntityConflictError as "the run already exists".
      await expect(
        events.create(runId, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'test-workflow-run-idempotent',
            input: [],
          },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      const listResult = await runs.list({ workflowName: 'test-workflow-run-idempotent' });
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
      expectRejectedWith(results, 'EntityConflictError');

      const eventList = await events.list({ runId });
      expect(eventList.data.filter((e) => e.eventType === 'run_created')).toHaveLength(1);
    });

    it('should handle duplicate hook_created events with different tokens', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-hooks',
        workflowName: 'test-workflow-hooks',
        input: [],
      });
      const hookId1 = 'hook-idempotent-test-1';
      const hookId2 = 'hook-idempotent-test-2';

      // Test idempotency by creating two separate hooks
      const result1 = await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId1,
        eventData: { token: 'test-token-unique-1' },
      });
      expect(result1.hook).toBeDefined();

      const result2 = await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId2,
        eventData: { token: 'test-token-unique-2' },
      });
      expect(result2.hook).toBeDefined();

      // Both hooks should be in the index
      const listResult = await hooks.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(2);
      expect(listResult.data.some((h) => h.hookId === hookId1)).toBe(true);
      expect(listResult.data.some((h) => h.hookId === hookId2)).toBe(true);
    });

    it('should not create duplicate run_started event on replay', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-run-started',
        workflowName: 'test-workflow-run-started',
        input: [],
      });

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

  describe('slot-numbered event ids', () => {
    async function startRun(workflowName: string): Promise<WorkflowRun> {
      const run = await createRun(events, {
        deploymentId: 'deployment-slots',
        workflowName,
        input: [],
      });
      await updateRun(events, run.runId, 'run_started');
      return run;
    }

    it('numbers the log densely from slot 1 in canonical form', async () => {
      const run = await startRun('slots-dense');
      await createStep(events, run.runId, {
        stepId: 'slot-step',
        stepName: 'slot-step',
        input: [],
      });

      const page = await events.list({ runId: run.runId, pagination: { sortOrder: 'asc' } });
      expect(page.data).toHaveLength(3);
      page.data.forEach((event, index) => {
        expect(event.eventId).toBe(slotToEventId(FIRST_EVENT_SLOT + index));
        expect(eventIdToSlot(event.eventId)).toBe(FIRST_EVENT_SLOT + index);
      });
    });

    it('bumps a stale eventCount and reports the skipped span', async () => {
      const run = await startRun('slots-bump');
      await createStep(events, run.runId, {
        stepId: 'ahead-step',
        stepName: 'ahead-step',
        input: [],
      });

      // The log holds 3 events; a writer whose snapshot held 1 expects slot 2.
      const result = await events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'stale-wait',
          eventData: { resumeAt: new Date() },
        },
        { eventCount: 1 },
      );

      // Committed at the next free slot instead of rejecting.
      expect(eventIdToSlot(result.event!.eventId)).toBe(4);
      expect(result.events?.map((e) => e.eventId)).toEqual([slotToEventId(2), slotToEventId(3)]);
      expect(result.cursor).toBeNull();
      expect(result.hasMore).toBe(false);
    });

    it('accepts a create carrying no eventCount without a report', async () => {
      const run = await startRun('slots-no-count');
      const result = await events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: 'out-of-band-wait',
        eventData: { resumeAt: new Date() },
      });
      expect(eventIdToSlot(result.event!.eventId)).toBe(3);
      expect(result.events).toBeUndefined();
    });

    it('races concurrent creates for a slot without holes or duplicates', async () => {
      const run = await startRun('slots-race');

      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          events.create(run.runId, {
            eventType: 'step_created',
            correlationId: `race-step-${i}`,
            eventData: { stepName: `race-step-${i}`, input: [] },
          }),
        ),
      );

      const slots = results.map((r) => eventIdToSlot(r.event!.eventId));
      expect(new Set(slots).size).toBe(10);

      const page = await events.list({ runId: run.runId, pagination: { sortOrder: 'asc' } });
      expect(page.data.map((e) => e.eventId)).toEqual(
        Array.from({ length: 12 }, (_, i) => slotToEventId(FIRST_EVENT_SLOT + i)),
      );
    });

    it('keeps the ULID scheme for runs that predate slots', async () => {
      const run = await startRun('slots-legacy');
      // Simulate a pre-slot run by removing its slot marker.
      await sql`DELETE FROM workflow.workflow_event_slots WHERE run_id = ${run.runId}`;

      const result = await events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: 'legacy-wait',
        eventData: { resumeAt: new Date() },
      });
      expect(result.event?.eventId).toMatch(/^wevt_/);
    });
  });

  describe('maxEvents', () => {
    it('reports the per-run event ceiling on both run_started paths', async () => {
      const run = await createRun(events, {
        deploymentId: 'deployment-max-events',
        workflowName: 'max-events',
        input: [],
      });

      const started = await events.create(run.runId, { eventType: 'run_started' });
      expect(started.maxEvents).toBe(25_000);

      // The idempotent replay path is the easy miss: core reads maxEvents only
      // off the run_started response, so it must be carried here too.
      const replayed = await events.create(run.runId, { eventType: 'run_started' });
      expect(replayed.maxEvents).toBe(25_000);
    });
  });

  describe('resilient start (run_started bootstrap)', () => {
    it('should bootstrap the run from run_started eventData and return the run entity', async () => {
      const runId = `wrun_bootstrap_${Date.now()}`;

      const result = await events.create(runId, {
        eventType: 'run_started',
        eventData: {
          deploymentId: 'deployment-bootstrap',
          workflowName: 'bootstrap-workflow',
          input: ['arg1'],
        },
      } as Parameters<EventsStorage['create']>[1]);

      expect(result.run).toBeDefined();
      expect(result.run?.runId).toBe(runId);
      expect(result.run?.status).toBe('running');

      const eventList = await events.list({ runId });
      expect(eventList.data).toEqual([
        expect.objectContaining({
          eventType: 'run_started',
          eventId: slotToEventId(FIRST_EVENT_SLOT),
        }),
      ]);
    });
  });
});
