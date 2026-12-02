/**
 * Real Cloudflare Workers tests
 * These tests run in the Workers runtime using @cloudflare/vitest-pool-workers
 * and test REAL Durable Objects with SQLite storage; the same applyEvent
 * transaction and streamer RPC protocol used in production.
 */

import { expectEventType } from '@fantasticfour/testing';
import { eventIdToSlot, SPEC_VERSION_MAX_SUPPORTED } from '@workflow/world';
import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApplyEventOutcome, ApplyEventRequest } from '../src/apply-event.js';
import { createWorld } from '../src/index.js';
import { createStreamer } from '../src/streamer.js';
import type { WorkflowRunDOStub } from '../src/storage.js';

interface InflightClaimStubLike {
  claimInflight(params: { messageId: string; staleMs: number }): Promise<{ claimed: boolean }>;
  releaseInflight(messageId: string): Promise<void>;
}

type RunStub = WorkflowRunDOStub & InflightClaimStubLike;

function getRunStub(name: string): RunStub {
  const id = env.WORKFLOW_DB.idFromName(name);
  return env.WORKFLOW_DB.get(id) as unknown as RunStub;
}

function expectOk(outcome: ApplyEventOutcome): Extract<ApplyEventOutcome, { ok: true }> {
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) throw new Error(`Expected ok outcome, got ${outcome.code}`);
  return outcome;
}

function expectFailure(outcome: ApplyEventOutcome): Extract<ApplyEventOutcome, { ok: false }> {
  expect(outcome.ok).toBe(false);
  if (outcome.ok) throw new Error('Expected failure outcome');
  return outcome;
}

describe('Real Cloudflare Durable Objects', () => {
  let runId: string;
  let stub: RunStub;

  it('commits several rate decisions at consecutive positions after one fence check', async () => {
    const world = createWorld({ env });
    const { run } = await world.events.create(null, {
      eventType: 'run_created',
      specVersion: 10,
      eventData: { workflowName: 'batch', deploymentId: 'd', input: [] },
    });
    if (!run || !world.events.createBatch) throw new Error('Missing batch support');
    const key = crypto.randomUUID();
    const items = ['a', 'b'].map((correlationId) => ({
      event: {
        eventType: 'rate_created' as const,
        correlationId,
        eventData: { key, limit: 1, periodMs: 10000, expiresAt: new Date(Date.now() + 60000) },
      },
    }));
    const fence = { inBand: true, expectedSeqInBand: 1, eventCount: 1 };
    const result = await world.events.createBatch(run.runId, items, fence);
    expect(
      result.results.map((r) => [r.event?.eventType, r.event && eventIdToSlot(r.event.eventId)]),
    ).toEqual([
      ['rate_acquired', 2],
      ['rate_created', 3],
    ]);
    await expect(world.events.createBatch(run.runId, items, fence)).rejects.toMatchObject({
      name: 'InBandSupersededError',
    });
  });

  it('appends a fenced late wait completion through the batch API', async () => {
    const world = createWorld({ env });
    const { run } = await world.events.create(null, {
      eventType: 'run_created',
      specVersion: 9,
      eventData: { workflowName: 'wait', deploymentId: 'd', input: [] },
    });
    if (!run || !world.events.createBatch) throw new Error('Missing batch support');
    await world.events.create(run.runId, {
      eventType: 'wait_created',
      correlationId: 'w',
      eventData: { resumeAt: new Date() },
    });
    await world.events.create(run.runId, { eventType: 'run_cancelled' });
    const items = [
      { event: { eventType: 'wait_completed' as const, correlationId: 'w', eventData: {} } },
    ];
    const write = (expectedSeqInBand: number) =>
      world.events.createBatch!(run.runId, items, {
        inBand: true,
        expectedSeqInBand,
        eventCount: 3,
      });
    expect(await world.events.createBatch(run.runId, items)).toMatchObject({
      allocated: 0,
      results: [{ status: 409, error: 'wait-completion-in-band-only' }],
    });
    await expect(write(0)).rejects.toMatchObject({ status: 412 });
    const result = await write(1);
    expect(result.allocated).toBe(1);
    expect(eventIdToSlot(result.results[0]!.event!.eventId)).toBe(4);
    expect(await write(2)).toMatchObject({ allocated: 0, results: [{ status: 409 }] });
  });

  const runCreated = (): ApplyEventRequest => ({
    runId,
    data: {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'test-deployment',
        workflowName: 'test-workflow',
        input: ['test-input'],
      },
    },
  });

  beforeEach(() => {
    // vitest-pool-workers 0.18+ (vitest 4) no longer resets DO storage
    // between tests, so each test gets its own DO instance via a unique name.
    runId = `wrun_${crypto.randomUUID()}`;
    stub = getRunStub(runId);
  });

  it('serializes rate reservations across SQLite run objects', async () => {
    const world = createWorld({ env });
    const key = crypto.randomUUID();
    const call = async () => {
      const { run } = await world.events.create(null, {
        eventType: 'run_created',
        specVersion: 10,
        eventData: { workflowName: 'rate', deploymentId: 'd', input: [] },
      });
      const id = run!.runId;
      const request = {
        eventType: 'rate_created' as const,
        correlationId: key,
        eventData: { key, limit: 1, periodMs: 60000, expiresAt: new Date(Date.now() + 120000) },
      };
      const result = await world.events.create(id, request, { inBand: true, expectedSeqInBand: 1 });
      expect((await world.events.list({ runId: id })).snapshot).toEqual({ seq: 2, seqInBand: 2 });
      return result.event!.eventType;
    };
    expect((await Promise.all([call(), call()])).sort()).toEqual(['rate_acquired', 'rate_created']);
  });
  it('commits a forced transfer between SQLite objects and redirects late deliveries', async () => {
    const world = createWorld({ env });
    const token = crypto.randomUUID();
    const run = async () =>
      (
        await world.events.create(null, {
          eventType: 'run_created',
          eventData: { workflowName: 'takeover', deploymentId: 'd', input: [] },
        })
      ).run!.runId;
    const victim = await run();
    const winner = await run();
    const oldId = 'hook_' + crypto.randomUUID();
    const newId = 'hook_' + crypto.randomUUID();
    await world.events.create(victim, {
      eventType: 'hook_created',
      correlationId: oldId,
      eventData: { token },
    });
    await world.events.create(winner, {
      eventType: 'hook_created',
      correlationId: newId,
      eventData: { token, force: true },
    });
    expect(await world.hooks.getByToken(token)).toMatchObject({
      runId: winner,
      claimedFrom: { runId: victim, hookId: oldId },
    });
    await expect(
      world.events.create(victim, {
        eventType: 'hook_received',
        correlationId: oldId,
        eventData: { token, payload: [] },
      }),
    ).rejects.toMatchObject({ name: 'HookForceClaimedError', claimedByHookId: newId });
  });
  it('purges a run with an in-flight step while preserving a namesake stream owned by another run', async () => {
    const world = createWorld({ env, deploymentId: 'd' });
    const { run } = await world.events.create(null, {
      eventType: 'run_created',
      eventData: {
        workflowName: 'retention',
        deploymentId: 'd',
        input: ['secret'],
        attributes: { $retention: '0' },
        allowReservedAttributes: true,
      },
    });
    const id = run!.runId;
    const { event } = await world.events.create(
      id,
      {
        eventType: 'step_started',
        correlationId: 's',
        eventData: { stepName: 's', input: ['secret'] },
      },
      { resolveData: 'skip-step-inputs' },
    );
    expect(event).not.toHaveProperty('eventData.input');
    const replay = await world.events.list({ runId: id, resolveData: 'skip-step-inputs' });
    expect(replay.data[0]).toHaveProperty('eventData.input', ['secret']);
    expect(replay.data[1]).not.toHaveProperty('eventData.input');
    await world.streams.write(id, 'output', 'secret');
    await world.streams.write(runId, 'output', 'other');
    await Promise.allSettled([
      world.events.create(id, { eventType: 'run_completed', eventData: { output: 'secret' } }),
      world.events.create(id, {
        eventType: 'step_completed',
        correlationId: 's',
        eventData: { result: 'late' },
      }),
    ]);
    expect((await world.runs.get(id)).expiredAt).toBeInstanceOf(Date);
    expect((await world.steps.get(id, 's')).output).toBeUndefined();
    expect((await world.events.list({ runId: id })).data.every((e) => !('eventData' in e))).toBe(
      true,
    );
    await expect(world.streams.getChunks(id, 'output')).rejects.toThrow('purged');
    expect((await world.streams.getChunks(runId, 'output')).data).toHaveLength(1);
    expect((await world.runs.deleteDataMany!({ runIds: [id] })).summary.alreadyDeleted).toBe(1);
  });

  it('rejects oversized SQLite values without committing a partial event or stream chunk', async () => {
    const input = new Uint8Array(9 * 1024 * 1024);
    const request = {
      runId,
      data: {
        eventType: 'run_created' as const,
        eventData: { deploymentId: 'd', workflowName: 'size', input },
      },
    };
    expect(expectFailure(await stub.applyEvent(request)).code).toBe('VALUE_TOO_LARGE');
    expect(await stub.getRun()).toBeNull();
    expect((await stub.listEvents()).data).toHaveLength(0);
    expectOk(await stub.applyEvent(runCreated()));
    const world = createWorld({ env });
    if (!world.events.createBatch) throw new Error('Missing batch support');
    await expect(
      world.events.createBatch(runId, [
        {
          event: {
            eventType: 'wait_created',
            correlationId: 'prefix',
            eventData: { resumeAt: new Date() },
          },
        },
        {
          event: {
            eventType: 'step_created',
            correlationId: 'oversized',
            eventData: { stepName: 's', input },
          },
        },
      ]),
    ).rejects.toThrow();
    expect((await stub.listEvents()).data.map((e) => e.eventType)).toEqual(['run_created']);
    const stream = env.WORKFLOW_STREAMS.get(env.WORKFLOW_STREAMS.idFromName(runId));
    expect(await stream.writeChunk(input)).toBe('too-large');
    expect(await stream.getInfo()).toMatchObject({ tailIndex: -1 });
  });

  it('arbitrates concurrent token owners and ignores a stale release', async () => {
    const token = crypto.randomUUID();
    const coordinator = getRunStub('token:' + token);
    const runs = [runId, crypto.randomUUID()];
    for (const id of runs)
      expectOk(await getRunStub(id).applyEvent({ ...runCreated(), runId: id }));
    const results = await Promise.all(
      runs.map((id) =>
        coordinator.createTokenHook(token, {
          runId: id,
          data: { eventType: 'hook_created', correlationId: 'hook_' + id, eventData: { token } },
        }),
      ),
    );
    expect(results.map((res) => expectOk(res).event?.eventType).sort()).toEqual([
      'hook_conflict',
      'hook_created',
    ]);
    const first = await coordinator.getTokenHook(token);
    if (!first) throw new Error('missing token owner');
    await coordinator.releaseTokenHook(token, first.runId, first.hookId);
    const second = runs.find((id) => id !== first.runId)!;
    expectOk(
      await coordinator.createTokenHook(token, {
        runId: second,
        data: { eventType: 'hook_created', correlationId: 'other', eventData: { token } },
      }),
    );
    await coordinator.releaseTokenHook(token, first.runId, first.hookId);
    expect((await coordinator.getTokenHook(token))?.runId).toBe(second);
  });

  describe('WorkflowRunDO.applyEvent - run lifecycle', () => {
    it('should create and retrieve a workflow run', async () => {
      const outcome = expectOk(await stub.applyEvent(runCreated()));

      expect(outcome.run).toMatchObject({
        runId,
        workflowName: 'test-workflow',
        input: ['test-input'],
        deploymentId: 'test-deployment',
        status: 'pending',
      });
      expect(outcome.run?.createdAt).toBeInstanceOf(Date);
      expect(outcome.event?.eventType).toBe('run_created');
      expect(outcome.runCreated?.workflowName).toBe('test-workflow');

      const retrieved = await stub.getRun();
      expect(retrieved?.runId).toBe(runId);
      expect(retrieved?.status).toBe('pending');
      expect(retrieved?.createdAt).toBeInstanceOf(Date);
    });

    it('should reject a duplicate run_created with the conflict outcome', async () => {
      expectOk(await stub.applyEvent(runCreated()));
      const replay = expectFailure(await stub.applyEvent(runCreated()));

      // Mapped to EntityConflictError at the storage layer; core treats the
      // 409 as benign ("the run already exists").
      expect(replay.code).toBe('ENTITY_CONFLICT');
      // No duplicate run_created event in the log
      const events = await stub.listEvents();
      expect(events.data.filter((e) => e.eventType === 'run_created')).toHaveLength(1);
    });

    it('should transition through start and completion with cleared error/output on running', async () => {
      expectOk(await stub.applyEvent(runCreated()));

      const started = expectOk(
        await stub.applyEvent({ runId, data: { eventType: 'run_started' } }),
      );
      expect(started.run?.status).toBe('running');
      expect(started.run?.startedAt).toBeInstanceOf(Date);
      expect(started.run?.completedAt).toBeUndefined();
      expect(started.run?.output).toBeUndefined();
      expect(started.run?.error).toBeUndefined();
      // run_started preloads the event log
      expect(started.eventPage?.events.map((e) => e.eventType)).toEqual([
        'run_created',
        'run_started',
      ]);

      const completed = expectOk(
        await stub.applyEvent({
          runId,
          data: { eventType: 'run_completed', eventData: { output: ['result'] } },
        }),
      );
      expect(completed.run?.status).toBe('completed');
      expect(completed.run?.output).toEqual(['result']);
      expect(completed.run?.completedAt).toBeInstanceOf(Date);
    });

    it('should reject run_started on a terminal run with RUN_EXPIRED and append no event', async () => {
      expectOk(await stub.applyEvent(runCreated()));
      expectOk(await stub.applyEvent({ runId, data: { eventType: 'run_started' } }));
      expectOk(
        await stub.applyEvent({
          runId,
          data: { eventType: 'run_completed', eventData: { output: [] } },
        }),
      );

      const before = await stub.listEvents();
      const failure = expectFailure(
        await stub.applyEvent({ runId, data: { eventType: 'run_started' } }),
      );
      expect(failure.code).toBe('RUN_EXPIRED');

      // The guarded transaction wrote nothing
      const after = await stub.listEvents();
      expect(after.data).toHaveLength(before.data.length);
      const run = await stub.getRun();
      expect(run?.status).toBe('completed');
    });

    it('should not append a duplicate run_started event on replay', async () => {
      expectOk(await stub.applyEvent(runCreated()));
      expectOk(await stub.applyEvent({ runId, data: { eventType: 'run_started' } }));
      const replay = expectOk(await stub.applyEvent({ runId, data: { eventType: 'run_started' } }));

      expect(replay.event).toBeUndefined();
      expect(replay.run?.status).toBe('running');
      const events = await stub.listEvents();
      expect(events.data.filter((e) => e.eventType === 'run_started')).toHaveLength(1);
    });

    it('should store run_failed errors verbatim with errorCode', async () => {
      expectOk(await stub.applyEvent(runCreated()));
      expectOk(await stub.applyEvent({ runId, data: { eventType: 'run_started' } }));

      const failed = expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'run_failed',
            eventData: { error: 'boom', errorCode: 'REPLAY_TIMEOUT' },
          },
        }),
      );
      expect(failed.run?.status).toBe('failed');
      expect(failed.run?.error).toBe('boom');
      expect(failed.run?.errorCode).toBe('REPLAY_TIMEOUT');
    });

    it('should return RUN_NOT_FOUND for events on a missing run', async () => {
      const failure = expectFailure(
        await stub.applyEvent({ runId, data: { eventType: 'run_started' } }),
      );
      expect(failure.code).toBe('RUN_NOT_FOUND');
      // Nothing persisted
      const events = await stub.listEvents();
      expect(events.data).toHaveLength(0);
    });

    it('should bootstrap the run from run_started eventData (resilient start)', async () => {
      const outcome = expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'run_started',
            eventData: {
              deploymentId: 'test-deployment',
              workflowName: 'bootstrap-workflow',
              input: [new Uint8Array([1, 2, 3])],
            },
          },
        }),
      );

      expect(outcome.run?.status).toBe('running');
      expect(outcome.runCreated?.workflowName).toBe('bootstrap-workflow');
      const events = await stub.listEvents();
      expect(events.data.map((e) => e.eventType)).toEqual(['run_created', 'run_started']);
      // Binary input survives the DO round-trip
      const run = await stub.getRun();
      const input = run?.input as Uint8Array[];
      expect(input[0]).toBeInstanceOf(Uint8Array);
      expect(Array.from(input[0])).toEqual([1, 2, 3]);
    });
  });

  describe('WorkflowRunDO.applyEvent - step lifecycle', () => {
    beforeEach(async () => {
      expectOk(await stub.applyEvent(runCreated()));
      expectOk(await stub.applyEvent({ runId, data: { eventType: 'run_started' } }));
    });

    it('should create, start, and complete steps with real storage', async () => {
      const created = expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_created',
            correlationId: 'step-001',
            eventData: { stepName: 'test-step', input: ['step-input'] },
          },
        }),
      );
      expect(created.step).toMatchObject({
        stepId: 'step-001',
        stepName: 'test-step',
        status: 'pending',
        attempt: 0,
      });

      const started = expectOk(
        await stub.applyEvent({
          runId,
          data: { eventType: 'step_started', correlationId: 'step-001' },
        }),
      );
      expect(started.step).toMatchObject({ status: 'running', attempt: 1 });
      expect(started.step?.startedAt).toBeInstanceOf(Date);

      const completed = expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_completed',
            correlationId: 'step-001',
            eventData: { result: ['step-result'] },
          },
        }),
      );
      expect(completed.step).toMatchObject({ status: 'completed', output: ['step-result'] });

      const retrieved = await stub.getStep('step-001');
      expect(retrieved?.status).toBe('completed');
    });

    it('should reject a duplicate step_created without overwriting the step', async () => {
      expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_created',
            correlationId: 'step-001',
            eventData: { stepName: 'test-step', input: [] },
          },
        }),
      );
      expectOk(
        await stub.applyEvent({
          runId,
          data: { eventType: 'step_started', correlationId: 'step-001' },
        }),
      );

      const failure = expectFailure(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_created',
            correlationId: 'step-001',
            eventData: { stepName: 'test-step', input: [] },
          },
        }),
      );
      expect(failure.code).toBe('ENTITY_CONFLICT');

      // Step was NOT reset to pending/attempt 0
      const step = await stub.getStep('step-001');
      expect(step).toMatchObject({ status: 'running', attempt: 1 });
    });

    it('should return TOO_EARLY for step_started before retryAfter', async () => {
      expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_created',
            correlationId: 'step-001',
            eventData: { stepName: 'test-step', input: [] },
          },
        }),
      );
      expectOk(
        await stub.applyEvent({
          runId,
          data: { eventType: 'step_started', correlationId: 'step-001' },
        }),
      );
      expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_retrying',
            correlationId: 'step-001',
            eventData: { error: 'transient', retryAfter: new Date(Date.now() + 120_000) },
          },
        }),
      );

      const failure = expectFailure(
        await stub.applyEvent({
          runId,
          data: { eventType: 'step_started', correlationId: 'step-001' },
        }),
      );
      expect(failure.code).toBe('TOO_EARLY');
      expect(failure.retryAfterSeconds).toBeGreaterThan(0);
    });

    it('should reject events on a terminal step', async () => {
      expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_created',
            correlationId: 'step-001',
            eventData: { stepName: 'test-step', input: [] },
          },
        }),
      );
      expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_failed',
            correlationId: 'step-001',
            eventData: { error: { message: 'fatal', stack: 'at test' } },
          },
        }),
      );

      const failure = expectFailure(
        await stub.applyEvent({
          runId,
          data: { eventType: 'step_started', correlationId: 'step-001' },
        }),
      );
      expect(failure.code).toBe('ENTITY_CONFLICT');

      const step = await stub.getStep('step-001');
      expect(step?.status).toBe('failed');
      expect(step?.error).toEqual({ message: 'fatal', stack: 'at test' });
    });

    it('should return STEP_NOT_FOUND for lifecycle events on unknown steps', async () => {
      const failure = expectFailure(
        await stub.applyEvent({
          runId,
          data: { eventType: 'step_started', correlationId: 'missing-step' },
        }),
      );
      expect(failure.code).toBe('STEP_NOT_FOUND');
    });
  });

  describe('WorkflowRunDO.applyEvent - hooks', () => {
    beforeEach(async () => {
      expectOk(await stub.applyEvent(runCreated()));
    });

    it('should create hooks, reject duplicates, and release tokens on dispose', async () => {
      const created = expectOk(
        await stub.applyEvent({
          runId,
          tokenHolder: null,
          data: {
            eventType: 'hook_created',
            correlationId: 'hook-001',
            eventData: { token: 'test-token-123' },
          },
        }),
      );
      expect(created.hook).toMatchObject({ hookId: 'hook-001', token: 'test-token-123' });
      expect(created.hookToIndex?.token).toBe('test-token-123');

      // Exact duplicate (token index says we hold it, event already logged)
      const duplicate = expectFailure(
        await stub.applyEvent({
          runId,
          tokenHolder: { runId, hookId: 'hook-001' },
          data: {
            eventType: 'hook_created',
            correlationId: 'hook-001',
            eventData: { token: 'test-token-123' },
          },
        }),
      );
      expect(duplicate.code).toBe('ENTITY_CONFLICT');

      const disposed = expectOk(
        await stub.applyEvent({
          runId,
          data: { eventType: 'hook_disposed', correlationId: 'hook-001' },
        }),
      );
      expect(disposed.releasedHooks).toEqual([{ hookId: 'hook-001', token: 'test-token-123' }]);

      const hooks = await stub.listHooks();
      expect(hooks.data).toHaveLength(0);
    });

    it('should write a hook_conflict event when a different run holds the token', async () => {
      const outcome = expectOk(
        await stub.applyEvent({
          runId,
          tokenHolder: { runId: 'wrun_other', hookId: 'their-hook' },
          data: {
            eventType: 'hook_created',
            correlationId: 'hook-001',
            eventData: { token: 'contested-token' },
          },
        }),
      );

      expect(outcome.hook).toBeUndefined();
      expect(expectEventType(outcome.event, 'hook_conflict').eventData).toMatchObject({
        token: 'contested-token',
        conflictingRunId: 'wrun_other',
      });
    });

    it('should release all hook tokens when the run completes', async () => {
      expectOk(await stub.applyEvent({ runId, data: { eventType: 'run_started' } }));
      expectOk(
        await stub.applyEvent({
          runId,
          tokenHolder: null,
          data: {
            eventType: 'hook_created',
            correlationId: 'hook-001',
            eventData: { token: 'token-a' },
          },
        }),
      );

      const completed = expectOk(
        await stub.applyEvent({
          runId,
          data: { eventType: 'run_completed', eventData: { output: [] } },
        }),
      );
      expect(completed.releasedHooks).toEqual([{ hookId: 'hook-001', token: 'token-a' }]);
    });
  });

  describe('WorkflowRunDO - event pagination with real SQLite storage', () => {
    it('should page through events by eventId without loss, asc and desc', async () => {
      expectOk(await stub.applyEvent(runCreated()));
      for (let i = 0; i < 9; i++) {
        expectOk(
          await stub.applyEvent({
            runId,
            data: {
              eventType: 'step_created',
              correlationId: `step-${i}`,
              eventData: { stepName: `step-${i}`, input: [i] },
            },
          }),
        );
      }

      // 10 events total (run_created + 9 step_created)
      const seen: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await stub.listEvents({ limit: 4, cursor, sortOrder: 'asc' });
        seen.push(...page.data.map((e) => e.eventId));
        if (!page.hasMore) break;
        expect(page.data).toHaveLength(4);
        cursor = page.cursor ?? undefined;
      }
      expect(seen).toHaveLength(10);
      expect(new Set(seen).size).toBe(10);
      expect([...seen].sort()).toEqual(seen);

      const descPage = await stub.listEvents({ limit: 3, sortOrder: 'desc' });
      expect(descPage.data.map((e) => e.eventId)).toEqual(seen.slice(-3).reverse());
      const descPage2 = await stub.listEvents({
        limit: 3,
        sortOrder: 'desc',
        cursor: descPage.cursor ?? undefined,
      });
      expect(descPage2.data.map((e) => e.eventId)).toEqual(seen.slice(-6, -3).reverse());
    });

    it('should handle rapid successive event writes', async () => {
      expectOk(await stub.applyEvent(runCreated()));

      const creates = Array.from({ length: 20 }, (_, i) =>
        stub.applyEvent({
          runId,
          data: {
            eventType: 'step_created',
            correlationId: `step-${i}`,
            eventData: { stepName: `step-${i}`, input: [] },
          },
        }),
      );
      const outcomes = await Promise.all(creates);
      for (const outcome of outcomes) expectOk(outcome);

      const events = await stub.listEvents({ limit: 100 });
      expect(events.data).toHaveLength(21);
      const steps = await stub.listSteps({ limit: 100 });
      expect(steps.data).toHaveLength(20);
    });
  });

  describe('WorkflowRunDO - inflight queue claims', () => {
    it('should fence duplicate messages while allowing same-message re-entry', async () => {
      const claimStub = getRunStub(`claim:test-queue:${crypto.randomUUID()}`);

      const first = await claimStub.claimInflight({ messageId: 'msg_a', staleMs: 60_000 });
      expect(first.claimed).toBe(true);

      // Same message re-enters (redelivery after transient failure)
      const reentry = await claimStub.claimInflight({ messageId: 'msg_a', staleMs: 60_000 });
      expect(reentry.claimed).toBe(true);

      // Different message with the same key is fenced
      const duplicate = await claimStub.claimInflight({ messageId: 'msg_b', staleMs: 60_000 });
      expect(duplicate.claimed).toBe(false);

      // Stale claims are stolen
      const stolen = await claimStub.claimInflight({ messageId: 'msg_b', staleMs: 0 });
      expect(stolen.claimed).toBe(true);

      await claimStub.releaseInflight('msg_a');
      expect((await claimStub.claimInflight({ messageId: 'msg_c', staleMs: 60000 })).claimed).toBe(
        false,
      );
      await claimStub.releaseInflight('msg_b');
      const afterRelease = await claimStub.claimInflight({ messageId: 'msg_c', staleMs: 60_000 });
      expect(afterRelease.claimed).toBe(true);
    });
  });

  describe('Slot allocation against real DO transactions', () => {
    it('numbers events by position, dense from 1', async () => {
      expectOk(await stub.applyEvent(runCreated()));
      expectOk(await stub.applyEvent({ runId, data: { eventType: 'run_started' } }));
      expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'step_created',
            correlationId: 'step-001',
            eventData: { stepName: 'a', input: [] },
          },
        }),
      );

      const events = await stub.listEvents();
      expect(events.data.map((e) => eventIdToSlot(e.eventId))).toEqual([1, 2, 3]);
      expect(events.data[0].eventId).toBe('evnt_00000000000000000000000001');
    });

    it('arbitrates a concurrent fan-out onto dense slots with bump-and-report', async () => {
      expectOk(await stub.applyEvent(runCreated()));
      expectOk(await stub.applyEvent({ runId, data: { eventType: 'run_started' } }));

      // Five writers race from the same 2-event snapshot for slot 3. The DO
      // storage transaction is the arbiter; none may reject or leave a hole.
      const outcomes = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          stub.applyEvent({
            runId,
            eventCount: 2,
            data: {
              eventType: 'step_created',
              correlationId: `fan-step-${i}`,
              eventData: { stepName: `fan-${i}`, input: [] },
            },
          }),
        ),
      );

      const slots = outcomes
        .map((o) => eventIdToSlot(expectOk(o).event!.eventId))
        .sort((a, b) => (a ?? 0) - (b ?? 0));
      expect(slots).toEqual([3, 4, 5, 6, 7]);

      for (const outcome of outcomes) {
        const ok = expectOk(outcome);
        const slot = eventIdToSlot(ok.event!.eventId)!;
        if (slot === 3) {
          expect(ok.eventPage).toBeUndefined();
        } else {
          // The report names exactly the slots this writer skipped over.
          expect(ok.eventPage?.events.map((e) => eventIdToSlot(e.eventId))).toEqual(
            Array.from({ length: slot - 3 }, (_, i) => i + 3),
          );
          expect(ok.eventPage?.cursor).toBeNull();
          expect(ok.eventPage?.hasMore).toBe(false);
        }
      }

      const events = await stub.listEvents();
      expect(events.data.map((e) => eventIdToSlot(e.eventId))).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });
  });

  describe('WorkflowRunDO.setAttributes', () => {
    it('merges attributes transactionally and reports failures structurally', async () => {
      const missing = await stub.setAttributes([{ key: 'a', value: '1' }]);
      expect(missing).toMatchObject({ ok: false, code: 'RUN_NOT_FOUND' });

      expectOk(await stub.applyEvent(runCreated()));
      const merged = await stub.setAttributes([{ key: 'a', value: '1' }]);
      expect(merged).toEqual({ ok: true, attributes: { a: '1' } });

      const reserved = await stub.setAttributes([{ key: '$secret', value: 'x' }]);
      expect(reserved).toMatchObject({ ok: false, code: 'ATTRIBUTE_INVALID' });

      const run = await stub.getRun();
      expect(run?.attributes).toEqual({ a: '1' });
    });

    it('refuses attribute mutation on a run stamped beyond the supported spec', async () => {
      expectOk(
        await stub.applyEvent({
          runId,
          data: {
            eventType: 'run_created',
            specVersion: SPEC_VERSION_MAX_SUPPORTED + 1,
            eventData: {
              deploymentId: 'test-deployment',
              workflowName: 'future-spec-workflow',
              input: [],
            },
          },
        }),
      );

      const refused = await stub.setAttributes([{ key: 'k', value: 'v' }]);
      expect(refused).toMatchObject({
        ok: false,
        code: 'RUN_NOT_SUPPORTED',
        runSpecVersion: SPEC_VERSION_MAX_SUPPORTED + 1,
      });

      const run = await stub.getRun();
      expect(run?.attributes ?? {}).not.toHaveProperty('k');
    });
  });

  describe('Streamer against the real StreamDO', () => {
    let streamer: ReturnType<typeof createStreamer>;
    let streamName: string;
    let streamRunId: string;

    beforeEach(() => {
      streamer = createStreamer({ env: { WORKFLOW_STREAMS: env.WORKFLOW_STREAMS } });
      streamName = `test-stream-${crypto.randomUUID()}`;
      streamRunId = `wrun_${crypto.randomUUID()}`;
    });

    it('commits each writer sequence once across overlapping groups', async () => {
      const session = streamer.streams.createWriteSession!('group-run', 'output', {
        writerId: 'wrtr_group',
      });
      await session.write(0, ['a', 'b']);
      await session.write(1, ['b', 'c']);
      await expect(session.write(4, ['gap'])).rejects.toThrow('Invalid stream writer sequence');
      const writing = session.write(3, ['d']);
      await Promise.all([writing, session.close()]);
      const page = await streamer.streams.getChunks('group-run', 'output');
      expect(page.data.map((c) => new TextDecoder().decode(c.data))).toEqual(['a', 'b', 'c', 'd']);
      expect(page.done).toBe(true);
    });

    it('should write and read a stream end-to-end', async () => {
      await streamer.streams.write(streamRunId, streamName, 'Hello, ');
      await streamer.streams.write(
        streamRunId,
        streamName,
        new Uint8Array([119, 111, 114, 108, 100]),
      );
      await streamer.streams.close(streamRunId, streamName);

      const stream = await streamer.streams.get(streamRunId, streamName);
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        chunks.push(result.value);
      }

      expect(chunks).toHaveLength(2);
      const text = chunks.map((c) => new TextDecoder().decode(c)).join('');
      expect(text).toBe('Hello, world');
    });

    it('should expose stream info and reject writes after close', async () => {
      let info = await streamer.streams.getInfo(streamRunId, streamName);
      expect(info).toEqual({ tailIndex: -1, done: false });

      await streamer.streams.write(streamRunId, streamName, 'data');
      await streamer.streams.close(streamRunId, streamName);

      info = await streamer.streams.getInfo(streamRunId, streamName);
      expect(info).toEqual({ tailIndex: 0, done: true });

      await expect(streamer.streams.write(streamRunId, streamName, 'late')).rejects.toThrow();
    });

    it('should paginate stored chunks via streams.getChunks', async () => {
      for (let i = 0; i < 5; i++) {
        await streamer.streams.write(streamRunId, streamName, `chunk-${i}`);
      }
      await streamer.streams.close(streamRunId, streamName);

      const page1 = await streamer.streams.getChunks(streamRunId, streamName, { limit: 3 });
      expect(page1.data.map((c) => c.index)).toEqual([0, 1, 2]);
      expect(page1.hasMore).toBe(true);
      expect(page1.done).toBe(true);

      const page2 = await streamer.streams.getChunks(streamRunId, streamName, {
        limit: 3,
        cursor: page1.cursor ?? undefined,
      });
      expect(page2.data.map((c) => c.index)).toEqual([3, 4]);
      expect(page2.hasMore).toBe(false);
      expect(new TextDecoder().decode(page2.data[1].data)).toBe('chunk-4');
    });

    it('should list streams by run id', async () => {
      await streamer.streams.write(streamRunId, `${streamName}-a`, 'a');
      await streamer.streams.write(streamRunId, `${streamName}-b`, 'b');

      const streams = await streamer.streams.list(streamRunId);
      expect(streams.sort()).toEqual([`${streamName}-a`, `${streamName}-b`]);

      const empty = await streamer.streams.list(`wrun_${crypto.randomUUID()}`);
      expect(empty).toEqual([]);
    });
  });
});
