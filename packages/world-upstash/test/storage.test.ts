import { expectEventType, expectRejectedWith } from '@fantasticfour/testing';
import { RedisContainer } from '@testcontainers/redis';
import { Redis } from '@upstash/redis';
import {
  EntityConflictError,
  HookNotFoundError,
  TooEarlyError,
  WorkflowRunNotFoundError,
} from '@workflow/errors';
import { eventIdToSlot, slotToEventId } from '@workflow/world';
import {
  GenericContainer,
  Network,
  type StartedNetwork,
  type StartedTestContainer,
} from 'testcontainers';
import { decodeTime, ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createStepsStorage,
} from '../src/storage.js';
import { createStreamer } from '../src/streamer.js';

describe('Storage (Upstash Redis integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on docker containers', () => {});
    return;
  }

  let network: StartedNetwork;
  let redisContainer: StartedTestContainer;
  let srhContainer: StartedTestContainer;
  let redis: Redis;
  let runs: ReturnType<typeof createRunsStorage>;
  let steps: ReturnType<typeof createStepsStorage>;
  let events: ReturnType<typeof createEventsStorage>;
  let hooks: ReturnType<typeof createHooksStorage>;
  let streamer: ReturnType<typeof createStreamer>;

  const keyPrefix = 'workflow:test:';
  const SRH_TOKEN = 'test-token';

  async function flushTestKeys() {
    const keys: string[] = [];
    let cursor = '0';

    do {
      const result = await redis.scan(cursor, {
        match: `${keyPrefix}*`,
        count: 100,
      });
      cursor = result[0];
      if (result[1].length > 0) {
        keys.push(...result[1]);
      }
    } while (cursor !== '0');

    if (keys.length > 0) {
      await redis.del(...keys);
    }
  }

  /**
   * Helper: create a run via run_created event and return the run entity.
   */
  async function createRun(opts?: {
    deploymentId?: string;
    workflowName?: string;
    input?: any;
    executionContext?: Record<string, any>;
  }) {
    const result = await events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: opts?.deploymentId ?? 'deployment-123',
        workflowName: opts?.workflowName ?? 'test-workflow',
        input: opts?.input ?? [],
        executionContext: opts?.executionContext,
      },
    });
    return result.run!;
  }

  /**
   * Helper: create a step via step_created event and return the step entity.
   */
  async function createStep(
    runId: string,
    opts?: { stepId?: string; stepName?: string; input?: any },
  ) {
    const stepId = opts?.stepId ?? 'step-123';
    const result = await events.create(runId, {
      eventType: 'step_created',
      correlationId: stepId,
      eventData: {
        stepName: opts?.stepName ?? 'test-step',
        input: opts?.input ?? ['input1'],
      },
    });
    return result.step!;
  }

  beforeAll(async () => {
    // Create a Docker network so the SRH container can reach Redis
    network = await new Network().start();

    // Start Redis container
    redisContainer = await new RedisContainer('redis:7-alpine')
      .withNetwork(network)
      .withNetworkAliases('redis')
      .start();

    // Start serverless-redis-http (Upstash-compatible REST API)
    srhContainer = await new GenericContainer('ghcr.io/vinnymac/serverless-redis-http:latest')
      .withNetwork(network)
      .withEnvironment({
        SRH_MODE: 'env',
        SRH_TOKEN,
        SRH_CONNECTION_STRING: 'redis://redis:6379',
      })
      .withExposedPorts(80)
      .start();

    const srhUrl = `http://${srhContainer.getHost()}:${srhContainer.getMappedPort(80)}`;

    // Initialize Upstash Redis client pointing at the local SRH
    redis = new Redis({
      url: srhUrl,
      token: SRH_TOKEN,
    });

    const config = { redis, keyPrefix };
    runs = createRunsStorage(config);
    steps = createStepsStorage(config);
    events = createEventsStorage(config);
    hooks = createHooksStorage(config);
    streamer = createStreamer({ redis, keyPrefix, pollIntervalMs: 50 });
  }, 120_000);

  beforeEach(async () => {
    await flushTestKeys();
  });

  afterAll(async () => {
    await srhContainer?.stop();
    await redisContainer?.stop();
    await network?.stop();
  });

  describe('Event idempotency', () => {
    it('should throw EntityConflictError for duplicate step_created events', async () => {
      const run = await createRun();
      const stepId = 'step-idempotent-test';

      // First step_created event
      const result1 = await events.create(run.runId, {
        eventType: 'step_created',
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      });
      expect(result1.step).toBeDefined();
      expect(result1.step!.stepId).toBe(stepId);

      // Duplicate step_created event (replay scenario); core catches
      // EntityConflictError (by name) as "step already exists, continuing".
      const err: unknown = await events
        .create(run.runId, {
          eventType: 'step_created',
          correlationId: stepId,
          eventData: { stepName: 'test-step', input: ['input1'] },
        })
        .catch((e: unknown) => e);
      expect(EntityConflictError.is(err)).toBe(true);

      // Only ONE step_created event should exist in the log
      const eventList = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      const stepCreatedEvents = eventList.data.filter((e) => e.eventType === 'step_created');
      expect(stepCreatedEvents).toHaveLength(1);

      // Verify step appears in list query (critical!)
      const listResult = await steps.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(1);
      expect(listResult.data[0].stepId).toBe(stepId);
    });

    it('should throw EntityConflictError for duplicate wait_created events', async () => {
      const run = await createRun();
      const waitId = 'wait-idempotent-test';
      const eventData = {
        eventType: 'wait_created' as const,
        correlationId: waitId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      };

      await events.create(run.runId, eventData);

      // Waits have no entity in this world — the creation-event claim is
      // the only guard against a replayed wait_created duplicating the log.
      const err: unknown = await events.create(run.runId, eventData).catch((e: unknown) => e);
      expect(EntityConflictError.is(err)).toBe(true);

      const eventList = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(eventList.data.filter((e) => e.eventType === 'wait_created')).toHaveLength(1);
    });

    it('should throw EntityConflictError for duplicate run_created events', async () => {
      // First run_created event
      const result1 = await events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'test-workflow-idempotent',
          input: [],
        },
      });
      expect(result1.run).toBeDefined();
      const runId = result1.run!.runId;

      // Duplicate run_created event; core's start() treats
      // EntityConflictError as the benign "run already exists" signal.
      const err: unknown = await events
        .create(runId, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'test-workflow-idempotent',
            input: [],
          },
        })
        .catch((e: unknown) => e);
      expect(EntityConflictError.is(err)).toBe(true);

      // Only ONE run_created event should exist in the log
      const eventList = await events.list({ runId, pagination: { sortOrder: 'asc' } });
      const runCreatedEvents = eventList.data.filter((e) => e.eventType === 'run_created');
      expect(runCreatedEvents).toHaveLength(1);

      const listResult = await runs.list({ workflowName: 'test-workflow-idempotent' });
      expect(listResult.data.some((r) => r.runId === runId)).toBe(true);
    });

    it('should handle duplicate hook_created events with different tokens', async () => {
      const run = await createRun();
      const hookId1 = 'hook-idempotent-test-1';
      const hookId2 = 'hook-idempotent-test-2';

      // Test idempotency by creating two separate hooks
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

      // Both hooks should be in the index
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

  describe('Creation dedup', () => {
    it('concurrent step_created deliveries converge on a single event row', async () => {
      const run = await createRun();
      const stepId = 'step-claim-race';

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          events.create(run.runId, {
            eventType: 'step_created',
            correlationId: stepId,
            eventData: { stepName: 'test-step', input: ['input1'] },
          }),
        ),
      );
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      expectRejectedWith(results, 'EntityConflictError');

      const eventList = await events.list({ runId: run.runId });
      expect(
        eventList.data.filter((e) => e.eventType === 'step_created' && e.correlationId === stepId),
      ).toHaveLength(1);
    });

    it('concurrent hook_created replays converge on one hook_created row', async () => {
      const run = await createRun();
      const hookId = 'hook-replay-race';
      const token = 'token-replay-race';

      const replay = () =>
        events.create(run.runId, {
          eventType: 'hook_created',
          correlationId: hookId,
          eventData: { token },
        });
      const results = await Promise.allSettled([replay(), replay()]);
      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      expectRejectedWith(results, 'EntityConflictError');

      // Exactly one hook_created row, and never a self hook_conflict.
      const eventList = await events.list({ runId: run.runId });
      expect(
        eventList.data.filter((e) => e.eventType === 'hook_created' && e.correlationId === hookId),
      ).toHaveLength(1);
      expect(eventList.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
    });
  });

  describe('Basic functionality', () => {
    it('should create and retrieve a run', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'test-workflow',
      });

      expect(run).toBeDefined();
      expect(run.runId).toBeDefined();
      expect(run.workflowName).toBe('test-workflow');
      expect(run.deploymentId).toBe('test-deployment');
      expect(run.status).toBe('pending');

      const retrieved = await runs.get(run.runId);
      expect(retrieved).toBeDefined();
      expect(retrieved.runId).toBe(run.runId);
    });

    it('should create and retrieve a step', async () => {
      const run = await createRun();
      const step = await createStep(run.runId, {
        stepId: 'test-step-1',
        stepName: 'test-step',
      });

      expect(step).toBeDefined();
      expect(step.stepId).toBe('test-step-1');
      expect(step.stepName).toBe('test-step');
      expect(step.status).toBe('pending');

      const retrieved = await steps.get(run.runId, step.stepId);
      expect(retrieved).toBeDefined();
      expect(retrieved.stepId).toBe(step.stepId);
    });

    it('should list steps for a run', async () => {
      const run = await createRun();
      await createStep(run.runId, { stepId: 'step-1' });
      await createStep(run.runId, { stepId: 'step-2' });
      await createStep(run.runId, { stepId: 'step-3' });

      const listResult = await steps.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(3);
    });
  });

  describe('Error taxonomy (core matches by name)', () => {
    it('runs.get throws WorkflowRunNotFoundError for unknown run', async () => {
      const err: unknown = await runs.get('wrun_does_not_exist').catch((e: unknown) => e);
      expect(WorkflowRunNotFoundError.is(err)).toBe(true);
    });

    it('hooks.get throws HookNotFoundError for unknown hook', async () => {
      const err: unknown = await hooks.get('hook-does-not-exist').catch((e: unknown) => e);
      expect(HookNotFoundError.is(err)).toBe(true);
    });

    it('hooks.getByToken throws HookNotFoundError for unknown token', async () => {
      const err: unknown = await hooks.getByToken('token-does-not-exist').catch((e: unknown) => e);
      expect(HookNotFoundError.is(err)).toBe(true);
    });

    it('hook_received on unknown hook throws HookNotFoundError', async () => {
      const run = await createRun();
      const err: unknown = await events
        .create(run.runId, {
          eventType: 'hook_received',
          correlationId: 'hook-does-not-exist',
          eventData: { payload: {} },
        })
        .catch((e: unknown) => e);
      expect(HookNotFoundError.is(err)).toBe(true);
    });

    it('run_started on a missing run throws WorkflowRunNotFoundError', async () => {
      const err: unknown = await events
        .create('wrun_does_not_exist', { eventType: 'run_started' })
        .catch((e: unknown) => e);
      expect(WorkflowRunNotFoundError.is(err)).toBe(true);
    });

    it('terminal-step transitions throw EntityConflictError', async () => {
      const run = await createRun();
      const step = await createStep(run.runId, { stepId: 'step-terminal' });
      await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      await events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: step.stepId,
        eventData: { result: 'done' },
      });

      const startErr: unknown = await events
        .create(run.runId, { eventType: 'step_started', correlationId: step.stepId })
        .catch((e: unknown) => e);
      expect(EntityConflictError.is(startErr)).toBe(true);

      const completeErr: unknown = await events
        .create(run.runId, {
          eventType: 'step_completed',
          correlationId: step.stepId,
          eventData: { result: 'done-again' },
        })
        .catch((e: unknown) => e);
      expect(EntityConflictError.is(completeErr)).toBe(true);

      const failErr: unknown = await events
        .create(run.runId, {
          eventType: 'step_failed',
          correlationId: step.stepId,
          eventData: { error: 'boom' },
        })
        .catch((e: unknown) => e);
      expect(EntityConflictError.is(failErr)).toBe(true);
    });
  });

  describe('Step retry semantics', () => {
    it('step_started before retryAfter throws TooEarlyError with retryAfter seconds', async () => {
      const run = await createRun();
      const step = await createStep(run.runId, { stepId: 'step-retry' });
      await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });

      const retryAfter = new Date(Date.now() + 60_000);
      await events.create(run.runId, {
        eventType: 'step_retrying',
        correlationId: step.stepId,
        eventData: { error: 'transient', retryAfter },
      });

      const err: unknown = await events
        .create(run.runId, { eventType: 'step_started', correlationId: step.stepId })
        .catch((e: unknown) => e);
      expect(TooEarlyError.is(err)).toBe(true);
      const tooEarly = err as TooEarlyError;
      expect(tooEarly.retryAfter).toBeGreaterThan(0);
      expect(tooEarly.retryAfter).toBeLessThanOrEqual(60);
    });

    it('step_started after retryAfter passes and clears retryAfter', async () => {
      const run = await createRun();
      const step = await createStep(run.runId, { stepId: 'step-retry-past' });
      await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });

      const retryAfter = new Date(Date.now() - 1_000);
      await events.create(run.runId, {
        eventType: 'step_retrying',
        correlationId: step.stepId,
        eventData: { error: 'transient', retryAfter },
      });

      const result = await events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      expect(result.step?.status).toBe('running');
      expect(result.step?.retryAfter).toBeUndefined();
      expect(result.step?.attempt).toBe(2);
    });
  });

  describe('Hook semantics', () => {
    it('same (runId, hookId) replay throws EntityConflictError, not hook_conflict', async () => {
      const run = await createRun();
      const hookId = 'hook-replay';
      const token = 'token-replay';

      const result1 = await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token },
      });
      expect(result1.hook).toBeDefined();
      expect(result1.event?.eventType).toBe('hook_created');

      const err: unknown = await events
        .create(run.runId, {
          eventType: 'hook_created',
          correlationId: hookId,
          eventData: { token },
        })
        .catch((e: unknown) => e);
      expect(EntityConflictError.is(err)).toBe(true);

      // No hook_conflict event may be logged for a self-replay
      const eventList = await events.list({ runId: run.runId });
      expect(eventList.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
      // And exactly one hook_created row: a second one would poison replay
      // with ReplayDivergenceError.
      expect(
        eventList.data.filter((e) => e.eventType === 'hook_created' && e.correlationId === hookId),
      ).toHaveLength(1);
    });

    it('foreign token claim persists hook_conflict with conflictingRunId', async () => {
      const runA = await createRun();
      const runB = await createRun();
      const token = 'token-contested';

      await events.create(runA.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-a',
        eventData: { token },
      });

      const result = await events.create(runB.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-b',
        eventData: { token },
      });
      expect(result.hook).toBeUndefined();
      expect(expectEventType(result.event, 'hook_conflict').eventData).toMatchObject({
        conflictingRunId: runA.runId,
      });
    });

    it('keeps a retained hook past its run until the retention passes', async () => {
      const owner = await createRun();
      const until = new Date(Date.now() + 3_600_000);
      const created = await events.create(owner.runId, {
        eventType: 'hook_created',
        correlationId: 'kept-hook',
        eventData: { token: 'kept-token', tokenRetentionUntil: until },
      });
      expect(created.hook?.tokenRetentionUntil).toEqual(until);
      await events.create(owner.runId, { eventType: 'run_started' });
      await events.create(owner.runId, { eventType: 'run_completed', eventData: { output: [] } });

      expect(await hooks.getByToken('kept-token')).toMatchObject({
        hookId: 'kept-hook',
        runId: owner.runId,
        tokenRetentionUntil: until,
      });
      await expect(
        events.create(owner.runId, {
          eventType: 'hook_received',
          correlationId: 'kept-hook',
          eventData: { token: 'kept-token', payload: ['late'] },
        }),
      ).rejects.toThrow();
      const other = await createRun();
      const conflict = await events.create(other.runId, {
        eventType: 'hook_created',
        correlationId: 'early-hook',
        eventData: { token: 'kept-token' },
      });
      expect(conflict.event).toMatchObject({
        eventType: 'hook_conflict',
        eventData: { conflictingRunId: owner.runId },
      });

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(until.getTime() + 1_000);
        await expect(hooks.getByToken('kept-token')).rejects.toMatchObject({
          name: 'HookNotFoundError',
        });
        const taken = await events.create(other.runId, {
          eventType: 'hook_created',
          correlationId: 'late-hook',
          eventData: { token: 'kept-token' },
        });
        expect(taken.event?.eventType).toBe('hook_created');
        expect(taken.hook?.claimedFrom).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
      expect(await hooks.getByToken('kept-token')).toMatchObject({ hookId: 'late-hook' });
      await expect(hooks.get('kept-hook')).rejects.toMatchObject({ name: 'HookNotFoundError' });
    });

    it('refuses a retention beyond the limit before claiming the token', async () => {
      const owner = await createRun();
      await expect(
        events.create(owner.runId, {
          eventType: 'hook_created',
          correlationId: 'long-hook',
          eventData: {
            token: 'long-token',
            tokenRetentionUntil: new Date(Date.now() + 31 * 86_400_000),
          },
        }),
      ).rejects.toMatchObject({ name: 'WorkflowWorldError', status: 400 });
      await expect(hooks.getByToken('long-token')).rejects.toMatchObject({
        name: 'HookNotFoundError',
      });
    });

    it('transfers a forced token and refuses a resume to the old owner', async () => {
      const victim = await createRun();
      const winner = await createRun({ workflowName: 'winner' });
      await events.create(victim.runId, {
        eventType: 'hook_created',
        correlationId: 'victim-hook',
        eventData: { token: 'forced-token' },
      });
      const claimed = await events.create(winner.runId, {
        eventType: 'hook_created',
        correlationId: 'winner-hook',
        eventData: { token: 'forced-token', force: true },
      });

      const from = {
        runId: victim.runId,
        hookId: 'victim-hook',
        workflowName: 'test-workflow',
        deploymentId: 'deployment-123',
      };
      expect(claimed.hook?.claimedFrom).toMatchObject(from);
      expect(claimed.event).toMatchObject({
        eventType: 'hook_created',
        eventData: { force: true, forceClaimedFrom: from },
      });
      expect(await hooks.getByToken('forced-token')).toMatchObject({
        runId: winner.runId,
        hookId: 'winner-hook',
        claimedFrom: from,
      });
      const victimLog = await events.list({ runId: victim.runId });
      expect(victimLog.data.at(-1)).toMatchObject({
        eventType: 'hook_disposed',
        correlationId: 'victim-hook',
        eventData: {
          token: 'forced-token',
          forceClaimedBy: { runId: winner.runId, hookId: 'winner-hook' },
        },
      });
      await expect(
        events.create(victim.runId, {
          eventType: 'hook_received',
          correlationId: 'victim-hook',
          eventData: { token: 'forced-token', payload: ['late'] },
        }),
      ).rejects.toMatchObject({
        name: 'HookForceClaimedError',
        claimedByRunId: winner.runId,
        claimedByHookId: 'winner-hook',
      });
    });

    it("takes a finished owner's retained token without a disposal", async () => {
      const victim = await createRun();
      const winner = await createRun();
      await events.create(victim.runId, {
        eventType: 'hook_created',
        correlationId: 'done-hook',
        eventData: { token: 'done-token' },
      });
      // Simulate a retained hook on a finished run.
      const runJson = await redis.get<Record<string, unknown>>(`${keyPrefix}run:${victim.runId}`);
      await redis.set(
        `${keyPrefix}run:${victim.runId}`,
        JSON.stringify({ ...runJson, status: 'completed' }),
      );
      const claimed = await events.create(winner.runId, {
        eventType: 'hook_created',
        correlationId: 'fresh-hook',
        eventData: { token: 'done-token', force: true },
      });
      expect(claimed.hook?.claimedFrom).toMatchObject({ runId: victim.runId, hookId: 'done-hook' });
      const victimLog = await events.list({ runId: victim.runId });
      expect(victimLog.data.map((e) => e.eventType)).toEqual(['run_created', 'hook_created']);
    });

    it('refuses a force claim against a live owner on spec seven', async () => {
      const { run: victim } = await events.create(null, {
        eventType: 'run_created',
        specVersion: 7,
        eventData: { deploymentId: 'old', workflowName: 'old-owner', input: [] },
      });
      if (!victim) throw new Error('Expected a run');
      const contender = await createRun();
      await events.create(victim.runId, {
        eventType: 'hook_created',
        correlationId: 'older-hook',
        specVersion: 7,
        eventData: { token: 'older-token' },
      });
      const result = await events.create(contender.runId, {
        eventType: 'hook_created',
        correlationId: 'newer-hook',
        eventData: { token: 'older-token', force: true },
      });
      expect(result.hook).toBeUndefined();
      expect(result.event).toMatchObject({
        eventType: 'hook_conflict',
        eventData: {
          token: 'older-token',
          conflictingRunId: victim.runId,
          forceRefusedReason: 'victim-spec-version',
        },
      });
      expect(await hooks.getByToken('older-token')).toHaveProperty('runId', victim.runId);
      const victimLog = await events.list({ runId: victim.runId });
      expect(victimLog.data.map((e) => e.eventType)).toEqual(['run_created', 'hook_created']);
    });

    it('refuses a delivery that loses the race to a disposal', async () => {
      const run = await createRun();
      await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'raced-hook',
        eventData: { token: 'raced-token' },
      });
      // The delivery's existence read passes, then the hook goes away before
      // its commit: the commit itself must refuse.
      const hookKey = `${keyPrefix}hook:raced-hook`;
      let raced = false;
      const racing = new Proxy(redis, {
        get(target, prop, receiver) {
          if (prop !== 'eval') return Reflect.get(target, prop, receiver);
          return async (script: string, keys: string[], args: unknown[]) => {
            if (!raced && keys.includes(hookKey)) {
              raced = true;
              await target.del(hookKey);
            }
            return target.eval(script, keys, args);
          };
        },
      });
      const racingEvents = createEventsStorage({ redis: racing, keyPrefix });
      await expect(
        racingEvents.create(run.runId, {
          eventType: 'hook_received',
          correlationId: 'raced-hook',
          eventData: { token: 'raced-token', payload: ['late'] },
        }),
      ).rejects.toMatchObject({ name: 'HookNotFoundError' });
      const log = await events.listByCorrelationId({
        correlationId: 'raced-hook',
        runId: run.runId,
      });
      expect(log.data.map((e) => e.eventType)).toEqual(['hook_created']);
    });

    it('persists isWebhook on the hook entity (default false)', async () => {
      const run = await createRun();
      await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-internal',
        eventData: { token: 'token-internal' },
      });
      await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-webhook',
        eventData: { token: 'token-webhook', isWebhook: true },
      });

      const internal = await hooks.get('hook-internal');
      expect(internal.isWebhook).toBe(false);

      const webhook = await hooks.getByToken('token-webhook');
      expect(webhook.isWebhook).toBe(true);
      expect(webhook.hookId).toBe('hook-webhook');
    });

    it('token is claimable again after hook_disposed', async () => {
      const run = await createRun();
      const token = 'token-reuse';
      await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-first',
        eventData: { token },
      });
      await events.create(run.runId, {
        eventType: 'hook_disposed',
        correlationId: 'hook-first',
      });

      const result = await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-second',
        eventData: { token },
      });
      expect(result.event?.eventType).toBe('hook_created');
      expect(result.hook?.hookId).toBe('hook-second');
    });
  });

  describe('Resilient start (run_started bootstrap)', () => {
    it('bootstraps the run from run_started eventData and returns the run entity', async () => {
      const runId = 'wrun_bootstrap_test';
      const result = await events.create(runId, {
        eventType: 'run_started',
        eventData: {
          deploymentId: 'deployment-bootstrap',
          workflowName: 'bootstrap-workflow',
          input: ['arg1'],
          executionContext: {},
        },
      });

      expect(result.run).toBeDefined();
      expect(result.run!.runId).toBe(runId);
      expect(result.run!.status).toBe('running');

      // A synthetic run_created event must precede run_started in the log
      const eventList = await events.list({ runId, pagination: { sortOrder: 'asc' } });
      const types = eventList.data.map((e) => e.eventType);
      expect(types).toContain('run_created');
      expect(types).toContain('run_started');
      expect(types.indexOf('run_created')).toBeLessThan(types.indexOf('run_started'));

      // And the persisted run must be retrievable
      const run = await runs.get(runId);
      expect(run.workflowName).toBe('bootstrap-workflow');
    });
  });

  describe('Streamer', () => {
    it('round-trips string chunks without corruption', async () => {
      const runId = 'wrun_stream_str';
      await streamer.streams.write(runId, 'out', 'hello world');
      await streamer.streams.close(runId, 'out');

      const chunks = await streamer.streams.getChunks(runId, 'out');
      expect(chunks.data).toHaveLength(1);
      expect(new TextDecoder().decode(chunks.data[0].data)).toBe('hello world');
      expect(chunks.done).toBe(true);
    });

    it('round-trips binary chunks, including base64 text that looks like JSON scalars', async () => {
      const runId = 'wrun_stream_bin';
      // 0xd7 0x6d 0xf8 base64-encodes to "1234", which @upstash/redis
      // auto-deserialization would otherwise return as the number 1234.
      const tricky = new Uint8Array([0xd7, 0x6d, 0xf8]);
      const binary = new Uint8Array([0, 1, 2, 253, 254, 255]);
      await streamer.streams.write(runId, 'out', tricky);
      await streamer.streams.write(runId, 'out', binary);
      await streamer.streams.close(runId, 'out');

      const chunks = await streamer.streams.getChunks(runId, 'out');
      expect(chunks.data).toHaveLength(2);
      expect(Array.from(chunks.data[0].data)).toEqual([0xd7, 0x6d, 0xf8]);
      expect(Array.from(chunks.data[1].data)).toEqual([0, 1, 2, 253, 254, 255]);
      expect(chunks.done).toBe(true);
    });

    it('writeMulti lands chunks in order in one operation', async () => {
      const runId = 'wrun_stream_multi';
      await streamer.streams.writeMulti!(runId, 'out', ['a', 'b', 'c']);
      await streamer.streams.close(runId, 'out');

      const chunks = await streamer.streams.getChunks(runId, 'out');
      expect(chunks.data.map((c) => new TextDecoder().decode(c.data))).toEqual(['a', 'b', 'c']);
      expect(await streamer.streams.list(runId)).toEqual(['out']);
    });

    it('getInfo reports done after close', async () => {
      const runId = 'wrun_stream_info';
      await streamer.streams.write(runId, 'out', 'chunk');
      expect((await streamer.streams.getInfo(runId, 'out')).done).toBe(false);
      await streamer.streams.close(runId, 'out');
      const info = await streamer.streams.getInfo(runId, 'out');
      expect(info.done).toBe(true);
      expect(info.tailIndex).toBe(0);
    });

    it('streams.get resolves negative startIndex from the tail', async () => {
      const runId = 'wrun_stream_neg';
      for (const chunk of ['a', 'b', 'c', 'd']) {
        await streamer.streams.write(runId, 'out', chunk);
      }
      await streamer.streams.close(runId, 'out');

      const stream = await streamer.streams.get(runId, 'out', -2);
      const received: string[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        received.push(new TextDecoder().decode(value));
      }
      expect(received).toEqual(['c', 'd']);
    });
  });

  describe('maxEvents (EventResult.maxEvents)', () => {
    it('reports the default per-run event ceiling on run_started', async () => {
      const run = await createRun();
      const result = await events.create(run.runId, { eventType: 'run_started' });
      expect(result.maxEvents).toBe(25_000);
    });

    it('reports the ceiling again on the idempotent run_started replay', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const replay = await events.create(run.runId, { eventType: 'run_started' });
      expect(replay.run?.status).toBe('running');
      expect(replay.maxEvents).toBe(25_000);
    });

    it('honours an explicit maxEventsPerRun config', async () => {
      const scoped = createEventsStorage({ redis, keyPrefix, maxEventsPerRun: 10 });
      const created = await scoped.create(null, {
        eventType: 'run_created',
        eventData: { deploymentId: 'd', workflowName: 'capped', input: [] },
      });
      expect(created.maxEvents).toBe(10);
      const started = await scoped.create(created.run!.runId, { eventType: 'run_started' });
      expect(started.maxEvents).toBe(10);
    });

    it('rejects a maxEventsPerRun that is not a positive integer', () => {
      expect(() => createEventsStorage({ redis, keyPrefix, maxEventsPerRun: 0 })).toThrow(
        TypeError,
      );
      expect(() => createEventsStorage({ redis, keyPrefix, maxEventsPerRun: 1.5 })).toThrow(
        TypeError,
      );
    });
  });

  describe('slot-numbered event ids', () => {
    it('numbers events by position, dense from 1', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const step = await createStep(run.runId, { stepId: 'slot-step' });
      await events.create(run.runId, { eventType: 'step_started', correlationId: step.stepId });

      const page = await events.list({ runId: run.runId, pagination: { sortOrder: 'asc' } });
      const slots = page.data.map((e) => eventIdToSlot(e.eventId));
      expect(slots).toEqual(Array.from({ length: slots.length }, (_, i) => i + 1));
      expect(page.data[0].eventId).toBe(slotToEventId(1));
    });

    it('a concurrent fan-out takes consecutive slots with no holes or dups', async () => {
      const run = await createRun();
      await Promise.all(
        Array.from({ length: 16 }, (_, index) =>
          events.create(run.runId, {
            eventType: 'step_created',
            correlationId: `fanout-step-${index}`,
            eventData: { stepName: 'fanout', input: [index] },
          }),
        ),
      );

      const page = await events.list({ runId: run.runId, pagination: { sortOrder: 'asc' } });
      const slots = page.data.map((e) => eventIdToSlot(e.eventId)).toSorted((a, b) => a! - b!);
      // run_created holds slot 1; the fan-out takes 2..17, no holes, no dups.
      expect(slots).toEqual(Array.from({ length: 17 }, (_, i) => i + 1));
    });

    it('bumps a stale eventCount and reports the skipped span', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await createStep(run.runId, { stepId: 'bump-step' });
      // The writer replayed a 1-event log; slots 2 and 3 are already taken.
      const result = await events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'stale-wait',
          eventData: { resumeAt: new Date() },
        },
        { eventCount: 1 },
      );

      expect(result.event?.eventId).toBe(slotToEventId(4));
      expect(result.events?.map((e) => e.eventId)).toEqual([slotToEventId(2), slotToEventId(3)]);
      expect(result.cursor).toBeNull();
      expect(result.hasMore).toBe(false);
    });

    it('reports nothing when the expected slot was free', async () => {
      const run = await createRun();
      const result = await events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'fresh-wait',
          eventData: { resumeAt: new Date() },
        },
        { eventCount: 1 },
      );
      expect(result.event?.eventId).toBe(slotToEventId(2));
      expect(result.events).toBeUndefined();
    });
  });

  describe('events.listByCorrelationId run scoping', () => {
    const sharedCorrelationId = 'hook-shared-correlation';

    // A hook is addressable from any run, so two runs can emit events under
    // one correlation id. Interleave them three apiece so a scoped lookup
    // has cross-run traffic to exclude.
    async function seedInterleavedRuns() {
      const runA = await createRun({ workflowName: 'scoping-workflow-a' });
      const runB = await createRun({ workflowName: 'scoping-workflow-b' });

      const a1 = await events.create(runA.runId, {
        eventType: 'hook_created',
        correlationId: sharedCorrelationId,
        eventData: { token: 'token-shared-correlation' },
      });
      const b1 = await events.create(runB.runId, {
        eventType: 'hook_received',
        correlationId: sharedCorrelationId,
        eventData: { payload: { request: 1 } },
      });
      const a2 = await events.create(runA.runId, {
        eventType: 'hook_received',
        correlationId: sharedCorrelationId,
        eventData: { payload: { request: 2 } },
      });
      const b2 = await events.create(runB.runId, {
        eventType: 'hook_received',
        correlationId: sharedCorrelationId,
        eventData: { payload: { request: 3 } },
      });
      const a3 = await events.create(runA.runId, {
        eventType: 'hook_received',
        correlationId: sharedCorrelationId,
        eventData: { payload: { request: 4 } },
      });
      const b3 = await events.create(runB.runId, {
        eventType: 'hook_received',
        correlationId: sharedCorrelationId,
        eventData: { payload: { request: 5 } },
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

  describe('events.list eventId ordering', () => {
    const rapidPairCount = 16;

    /**
     * The log must sort by eventId (slot order). Race two event types that
     * need a different number of round trips to reach their append: slots
     * are allocated at the commit, so the returned ids must match commit
     * order exactly regardless of when each create started.
     */
    async function seedRapidEvents(runId: string) {
      const created = await Promise.all(
        Array.from({ length: rapidPairCount }, (_, index) =>
          events.create(runId, {
            eventType: 'step_created',
            correlationId: `step-ordering-${index}`,
            eventData: { stepName: 'ordering-step', input: [index] },
          }),
        ),
      );

      const raced = await Promise.all(
        created.flatMap((result, index) => [
          events.create(runId, {
            eventType: 'step_started',
            correlationId: result.step!.stepId,
          }),
          events.create(runId, {
            eventType: 'wait_created',
            correlationId: `wait-ordering-${index}`,
            eventData: { resumeAt: new Date(Date.now() + 60_000) },
          }),
        ]),
      );

      return [...created, ...raced].map((r) => r.event!.eventId);
    }

    it('returns rapid appends in ascending eventId order, newest last', async () => {
      const run = await createRun();
      const seeded = await seedRapidEvents(run.runId);

      const page = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });

      expect(page.hasMore).toBe(false);
      const eventIds = page.data.map((e) => e.eventId);
      // The seeded events plus the run_created that opened the run.
      expect(eventIds).toHaveLength(seeded.length + 1);
      expect(new Set(eventIds).size).toBe(eventIds.length);

      const ascending = [...eventIds].sort();
      expect(eventIds).toEqual(ascending);
      // Stated on its own because this is the element core actually reads.
      expect(eventIds.at(-1)).toBe(ascending.at(-1));
    });

    it('returns the descending log as the exact reverse', async () => {
      const run = await createRun();
      await seedRapidEvents(run.runId);

      const ascending = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      const descending = await events.list({
        runId: run.runId,
        pagination: { sortOrder: 'desc' },
      });

      expect(descending.data.map((e) => e.eventId)).toEqual(
        ascending.data.map((e) => e.eventId).reverse(),
      );
    });
  });

  describe("resolveData: 'none' event data", () => {
    // `step_created` carries both a ref field (`input`) and display metadata
    // (`stepName`), so it distinguishes stripping refs from dropping eventData
    // wholesale. Event types outside the ref map are a no-op and prove nothing.
    it('strips only the ref field and keeps sibling metadata', async () => {
      const run = await createRun();
      await events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-strip-refs',
        eventData: { stepName: 'chargeCard', input: ['card-1'] },
      });

      const lean = await events.list({
        runId: run.runId,
        pagination: {},
        resolveData: 'none',
      });
      const leanEvent = expectEventType(
        lean.data.find((e) => e.eventType === 'step_created'),
        'step_created',
      );
      expect(leanEvent.eventData).toEqual({ stepName: 'chargeCard' });

      const full = await events.list({ runId: run.runId, pagination: {} });
      const fullEvent = expectEventType(
        full.data.find((e) => e.eventType === 'step_created'),
        'step_created',
      );
      expect(fullEvent.eventData).toEqual({ stepName: 'chargeCard', input: ['card-1'] });
    });
  });

  describe('pre-slot (v4) run routing', () => {
    const indexKeyOf = (runId: string) => `${keyPrefix}events:by_run:${runId}`;

    /** Seed a v4-shaped run raw: entity stamped with a pre-slot specVersion
     * and a `wevt_` ULID log scored by epoch ms, exactly as 4.x wrote it. */
    async function seedV4Run(specVersion = 3) {
      const runId = `wrun_${ulid()}`;
      const now = new Date();
      const entity = {
        runId,
        deploymentId: 'deploy-v4',
        workflowName: 'v4-workflow',
        specVersion,
        input: [],
        status: 'running' as const,
        createdAt: now,
        updatedAt: now,
        startedAt: now,
      };
      await redis.set(`${keyPrefix}run:${runId}`, JSON.stringify(entity));
      const seedEvent = async (eventType: string, eventData?: unknown) => {
        const eventId = `wevt_${ulid()}`;
        await redis.set(
          `${keyPrefix}event:${runId}:${eventId}`,
          JSON.stringify({
            eventType,
            runId,
            eventId,
            createdAt: new Date(),
            specVersion,
            eventData,
          }),
        );
        await redis.zadd(indexKeyOf(runId), {
          score: decodeTime(eventId.slice('wevt_'.length)),
          member: eventId,
        });
        return eventId;
      };
      await seedEvent('run_created', {
        deploymentId: 'deploy-v4',
        workflowName: 'v4-workflow',
        input: [],
      });
      await seedEvent('run_started');
      await seedEvent('step_created', { stepName: 'v4-step', input: [] });
      return { runId };
    }

    it.each([2, 3, 5])(
      'routes appends on a v4 run (specVersion %i) to the legacy wevt_ path',
      async (specVersion) => {
        const { runId } = await seedV4Run(specVersion);
        const before = Date.now();
        const result = await events.create(runId, {
          eventType: 'wait_completed',
          correlationId: 'wait-1',
        });

        // (a) legacy path: wevt_ id with a sane epoch-ms score
        expect(result.event!.eventId).toMatch(/^wevt_/);
        const score = Number(await redis.zscore(indexKeyOf(runId), result.event!.eventId));
        expect(score).toBeGreaterThanOrEqual(before);
        expect(score).toBeLessThanOrEqual(Date.now());

        // (b) the log never gains an evnt_ id
        const members = await redis.zrange<string[]>(indexKeyOf(runId), 0, -1);
        expect(members).toHaveLength(4);
        for (const member of members) {
          expect(member).toMatch(/^wevt_/);
        }
      },
    );

    it('cancels a v4 run via the legacy path without corrupting the log', async () => {
      const { runId } = await seedV4Run();
      const result = await events.create(runId, { eventType: 'run_cancelled' });
      expect(result.run!.status).toBe('cancelled');

      const members = await redis.zrange<string[]>(indexKeyOf(runId), 0, -1);
      expect(members).toHaveLength(3);
      for (const member of members) {
        expect(member).toMatch(/^wevt_/);
      }
    });

    it('cancels a v4 run and releases its hooks and waits in one commit', async () => {
      const { runId } = await seedV4Run();
      const hookId = `hook_${ulid()}`;
      const token = `tok-${ulid()}`;
      await redis.set(`${keyPrefix}hook:${hookId}`, JSON.stringify({ hookId, runId, token }));
      await redis.set(`${keyPrefix}hooks:by_token:${token}`, hookId);
      await redis.zadd(`${keyPrefix}hooks:by_run:${runId}`, { score: 1, member: hookId });
      await redis.set(`${keyPrefix}wait:${runId}:wait-1`, JSON.stringify({ runId }));
      await redis.zadd(`${keyPrefix}waits:by_run:${runId}`, { score: 1, member: 'wait-1' });
      await redis.zadd(`${keyPrefix}runs:by_status:running`, { score: 1, member: runId });

      await events.create(runId, { eventType: 'run_cancelled' });

      expect(
        await redis.exists(
          `${keyPrefix}hook:${hookId}`,
          `${keyPrefix}hooks:by_token:${token}`,
          `${keyPrefix}hooks:by_run:${runId}`,
          `${keyPrefix}wait:${runId}:wait-1`,
          `${keyPrefix}waits:by_run:${runId}`,
        ),
      ).toBe(0);
      expect(await redis.zscore(`${keyPrefix}runs:by_status:running`, runId)).toBeNull();
      expect(await redis.zscore(`${keyPrefix}runs:by_status:cancelled`, runId)).not.toBeNull();
    });

    it('refuses slot-only event types on a v4 run', async () => {
      const { runId } = await seedV4Run();
      await expect(
        events.create(runId, {
          eventType: 'step_created',
          correlationId: 'step-new',
          eventData: { stepName: 'x', input: [] },
        }),
      ).rejects.toThrow(/pre-slot run/);

      const members = await redis.zrange<string[]>(indexKeyOf(runId), 0, -1);
      expect(members).toHaveLength(3);
    });

    it('Lua guard refuses a slot append against a ULID log when routing is bypassed', async () => {
      // step_completed skips the run validation read, so the specVersion
      // router never sees the run; only the in-script tail guard is left.
      const { runId } = await seedV4Run();
      const stepId = 'v4-step-1';
      const now = new Date();
      await redis.set(
        `${keyPrefix}step:${runId}:${stepId}`,
        JSON.stringify({
          runId,
          stepId,
          stepName: 'v4-step',
          status: 'running',
          input: [],
          attempt: 1,
          createdAt: now,
          updatedAt: now,
          startedAt: now,
        }),
      );

      await expect(
        events.create(runId, {
          eventType: 'step_completed',
          correlationId: stepId,
          eventData: { result: 'done' },
        }),
      ).rejects.toThrow(/event log identity conflict/);

      const members = await redis.zrange<string[]>(indexKeyOf(runId), 0, -1);
      expect(members).toHaveLength(3);
      for (const member of members) {
        expect(member).toMatch(/^wevt_/);
      }
    });

    it('Lua guard refuses a legacy-mode write against a slot log', async () => {
      const run = await createRun();
      // Mis-stamp the entity as pre-slot while the log already holds slot
      // ids. The REST client auto-deserializes GET, so mutate the object.
      const stored = await redis.get<Record<string, unknown>>(`${keyPrefix}run:${run.runId}`);
      await redis.set(
        `${keyPrefix}run:${run.runId}`,
        JSON.stringify({ ...stored, specVersion: 3 }),
      );

      await expect(
        events.create(run.runId, { eventType: 'wait_completed', correlationId: 'w1' }),
      ).rejects.toThrow(/refusing to mint a wevt_ id into a slot log/);

      const members = await redis.zrange<string[]>(indexKeyOf(run.runId), 0, -1);
      for (const member of members) {
        expect(member).toMatch(/^evnt_/);
      }
    });

    it('leaves fresh v5 runs on dense slots from 1', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });

      const withScores = await redis.zrange<(string | number)[]>(indexKeyOf(run.runId), 0, -1, {
        withScores: true,
      });
      const ids = withScores.filter((_, i) => i % 2 === 0).map(String);
      const scores = withScores.filter((_, i) => i % 2 === 1).map(Number);
      expect(ids.map((id) => eventIdToSlot(id))).toEqual([1, 2]);
      expect(scores).toEqual([1, 2]);
    });

    it('refuses to create a new run with a pre-slot specVersion', async () => {
      await expect(
        events.create(null, {
          eventType: 'run_created',
          specVersion: 3,
          eventData: { deploymentId: 'deploy-v4', workflowName: 'v4-workflow', input: [] },
        }),
      ).rejects.toThrow(/pre-slot specVersion/);
    });
  });
});
