import { setTimeout } from 'node:timers/promises';
import { RedisContainer } from '@testcontainers/redis';
import { expectRejectedWith } from '@fantasticfour/testing';
import type { Event } from '@workflow/world';
import { eventIdToSlot, FIRST_EVENT_SLOT, slotToEventId } from '@workflow/world';
import { Redis } from 'ioredis';
import { decodeTime, ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import {
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createStepsStorage,
} from '../src/storage.js';

describe('Storage (Redis integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<RedisContainer['start']>>;
  let redis: Redis;
  let runs: ReturnType<typeof createRunsStorage>;
  let steps: ReturnType<typeof createStepsStorage>;
  let events: ReturnType<typeof createEventsStorage>;
  let _hooks: ReturnType<typeof createHooksStorage>;

  const keyPrefix = 'workflow:test:';

  async function flushTestKeys() {
    const keys = await redis.keys(`${keyPrefix}*`);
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
    // Start Redis container
    container = await new RedisContainer('redis:7-alpine').start();
    const redisUrl = container.getConnectionUrl();

    // Initialize Redis client and storage
    redis = new Redis(redisUrl);
    const config = { redis, keyPrefix };
    runs = createRunsStorage(config);
    steps = createStepsStorage(config);
    events = createEventsStorage(config);
    _hooks = createHooksStorage(config);
  }, 120_000);

  beforeEach(async () => {
    await flushTestKeys();
  });

  afterAll(async () => {
    await redis.quit();
    await container.stop();
  });

  describe('runs', () => {
    describe('create via event', () => {
      it('should create a new workflow run via run_created event', async () => {
        const run = await createRun({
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
        const run = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'minimal-workflow',
          input: [],
        });

        expect(run.input).toEqual([]);
      });
    });

    describe('get', () => {
      it('should retrieve an existing run', async () => {
        const created = await createRun({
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
        await expect(runs.get('missing')).rejects.toMatchObject({
          name: 'WorkflowRunNotFoundError',
        });
      });
    });

    describe('status transitions via events', () => {
      it('should update run status to running via run_started event', async () => {
        const created = await createRun();

        const result = await events.create(created.runId, {
          eventType: 'run_started',
        });

        expect(result.run?.status).toBe('running');
        expect(result.run?.startedAt).toBeInstanceOf(Date);
      });

      it('should update run status to completed via run_completed event', async () => {
        const created = await createRun();

        await events.create(created.runId, {
          eventType: 'run_started',
        });

        const result = await events.create(created.runId, {
          eventType: 'run_completed',
          eventData: { output: [{ result: 42 }] },
        });

        expect(result.run?.status).toBe('completed');
        expect(result.run?.completedAt).toBeInstanceOf(Date);
      });
    });

    describe('list', () => {
      it('should list all runs', async () => {
        const run1 = await createRun({
          deploymentId: 'deployment-1',
          workflowName: 'workflow-1',
        });

        await setTimeout(5);

        const run2 = await createRun({
          deploymentId: 'deployment-2',
          workflowName: 'workflow-2',
        });

        const result = await runs.list();

        expect(result.data).toHaveLength(2);
        // Should be in descending order (most recent first)
        expect(result.data[0].runId).toBe(run2.runId);
        expect(result.data[1].runId).toBe(run1.runId);
      });

      it('should filter runs by workflowName', async () => {
        await createRun({
          deploymentId: 'deployment-1',
          workflowName: 'workflow-1',
        });
        const run2 = await createRun({
          deploymentId: 'deployment-2',
          workflowName: 'workflow-2',
        });

        const result = await runs.list({ workflowName: 'workflow-2' });

        expect(result.data).toHaveLength(1);
        expect(result.data[0].runId).toBe(run2.runId);
      });
    });

    describe('cancel via event', () => {
      it('should cancel a run via run_cancelled event', async () => {
        const created = await createRun();

        const result = await events.create(created.runId, {
          eventType: 'run_cancelled',
        });

        expect(result.run?.status).toBe('cancelled');
        expect(result.run?.completedAt).toBeInstanceOf(Date);
      });
    });
  });

  describe('steps', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun();
      testRunId = run.runId;
    });

    describe('create via event', () => {
      it('should create a new step via step_created event', async () => {
        const step = await createStep(testRunId, {
          stepId: 'step-123',
          stepName: 'test-step',
          input: ['input1', 'input2'],
        });

        expect(step.runId).toBe(testRunId);
        expect(step.stepId).toBe('step-123');
        expect(step.stepName).toBe('test-step');
        expect(step.status).toBe('pending');
        expect(step.input).toEqual(['input1', 'input2']);
        expect(step.attempt).toBe(0);
      });
    });

    describe('get', () => {
      it('should retrieve a step', async () => {
        const created = await createStep(testRunId, {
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
      it('should update step status to completed via step_completed event', async () => {
        await createStep(testRunId, {
          stepId: 'step-123',
          stepName: 'test-step',
          input: ['input1'],
        });

        // Start the step first
        await events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'step-123',
        });

        const result = await events.create(testRunId, {
          eventType: 'step_completed',
          correlationId: 'step-123',
          eventData: { result: ['ok'] },
        });

        expect(result.step?.status).toBe('completed');
        expect(result.step?.completedAt).toBeInstanceOf(Date);
      });

      it('should increment attempt on step_started', async () => {
        await createStep(testRunId, {
          stepId: 'step-123',
          stepName: 'test-step',
          input: ['input1'],
        });

        const result = await events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'step-123',
        });

        expect(result.step?.attempt).toBe(1);
      });
    });
  });

  describe('events', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun();
      testRunId = run.runId;
    });

    describe('create', () => {
      it('should create a new event', async () => {
        // First create a step so step_started has a target
        await createStep(testRunId, {
          stepId: 'corr_123',
          stepName: 'test-step',
        });

        const result = await events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'corr_123',
        });

        expect(result.event?.runId).toBe(testRunId);
        expect(result.event?.eventId).toMatch(/^evnt_\d{26}$/);
        expect(result.event?.eventType).toBe('step_started');
        expect(result.event?.correlationId).toBe('corr_123');
        expect(result.event?.createdAt).toBeInstanceOf(Date);
      });

      it('mirrors each committed event into the run stream', async () => {
        await createStep(testRunId, { stepId: 'corr_mirror', stepName: 'test-step' });
        await events.create(testRunId, { eventType: 'step_started', correlationId: 'corr_mirror' });

        const logged = await events.list({ runId: testRunId, pagination: {} });
        const mirrored = await redis.xrange(`${keyPrefix}events:stream:${testRunId}`, '-', '+');
        const fields = mirrored.map(([, f]) => ({
          eventId: f[f.indexOf('eventId') + 1],
          eventType: f[f.indexOf('eventType') + 1],
          payloadId: JSON.parse(f[f.indexOf('payload') + 1]).eventId,
        }));
        expect(fields).toEqual(
          logged.data.map((e) => ({
            eventId: e.eventId,
            eventType: e.eventType,
            payloadId: e.eventId,
          })),
        );
        expect(fields.map((f) => f.eventType)).toEqual([
          'run_created',
          'step_created',
          'step_started',
        ]);
      });

      it('should create a new event with null byte in payload', async () => {
        // Create a step first
        await createStep(testRunId, {
          stepId: 'corr_123',
          stepName: 'test-step',
        });

        // Start the step
        await events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'corr_123',
        });

        const result = await events.create(testRunId, {
          eventType: 'step_failed',
          correlationId: 'corr_123',
          eventData: { error: 'Error with null byte \u0000 in message' },
        });

        expect(result.event?.runId).toBe(testRunId);
        expect(result.event?.eventId).toMatch(/^evnt_\d{26}$/);
        expect(result.event?.eventType).toBe('step_failed');
        expect(result.event?.correlationId).toBe('corr_123');
        expect(result.event?.createdAt).toBeInstanceOf(Date);
      });
    });

    describe('list', () => {
      it('should list all events for a run', async () => {
        // The run_created event is already created by createRun
        // Create a second event
        const startResult = await events.create(testRunId, {
          eventType: 'run_started',
        });

        const result = await events.list({
          runId: testRunId,
          pagination: { sortOrder: 'asc' },
        });

        // run_created + run_started
        expect(result.data.length).toBeGreaterThanOrEqual(2);
        expect(result.data[0].eventType).toBe('run_created');
        expect(result.data[1].eventId).toBe(startResult.event?.eventId);
      });
    });

    describe('listByCorrelationId', () => {
      it('should list events by correlation ID', async () => {
        const correlationId = 'step-abc123';

        // Create a step first
        await createStep(testRunId, {
          stepId: correlationId,
          stepName: 'test-step',
        });

        const startResult = await events.create(testRunId, {
          eventType: 'step_started',
          correlationId,
        });

        await setTimeout(5);

        const completeResult = await events.create(testRunId, {
          eventType: 'step_completed',
          correlationId,
          eventData: { result: 'success' },
        });

        const result = await events.listByCorrelationId({
          correlationId,
          runId: testRunId,
          pagination: {},
        });

        // step_created + step_started + step_completed
        expect(result.data).toHaveLength(3);
        expect(result.data[0].eventType).toBe('step_created');
        expect(result.data[1].eventId).toBe(startResult.event?.eventId);
        expect(result.data[2].eventId).toBe(completeResult.event?.eventId);
      });

      it('should handle hook lifecycle events', async () => {
        const hookId = 'hook_test123';

        // Create a typical hook lifecycle
        const createdResult = await events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: hookId,
          eventData: { token: 'test-token-123' },
        });

        await setTimeout(5);

        const received1Result = await events.create(testRunId, {
          eventType: 'hook_received',
          correlationId: hookId,
          eventData: { payload: { request: 1 } },
        });

        await setTimeout(5);

        const received2Result = await events.create(testRunId, {
          eventType: 'hook_received',
          correlationId: hookId,
          eventData: { payload: { request: 2 } },
        });

        await setTimeout(5);

        const disposedResult = await events.create(testRunId, {
          eventType: 'hook_disposed',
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

      const sharedCorrelationId = 'hook-shared-correlation';

      // A hook is addressable from any run, so two runs can emit events under
      // one correlation id. Interleave them three apiece so a scoped lookup
      // has cross-run traffic to exclude.
      async function seedInterleavedRuns() {
        const runA = await createRun();
        const runB = await createRun();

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
        await setTimeout(5);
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
        await setTimeout(5);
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

      it('should keep the other run invisible from either scope', async () => {
        const seeded = await seedInterleavedRuns();

        const result = await events.listByCorrelationId({
          correlationId: sharedCorrelationId,
          runId: seeded.runB,
          pagination: {},
        });

        expect(result.data.map((e) => e.eventId)).toEqual(seeded.b);
        expect(result.data.every((e) => e.runId === seeded.runB)).toBe(true);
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

  describe('Event idempotency', () => {
    it('should reject duplicate step_created events with EntityConflictError', async () => {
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

      // Duplicate step_created event (replay scenario), must reject so the
      // log ends with exactly one creation event. Core matches this error by
      // name and treats it as benign.
      await expect(
        events.create(run.runId, {
          eventType: 'step_created',
          correlationId: stepId,
          eventData: { stepName: 'test-step', input: ['input1'] },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      // Verify step appears in list query (critical!)
      const listResult = await steps.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(1);
      expect(listResult.data[0].stepId).toBe(stepId);

      // Exactly ONE step_created event in the correlation log
      const eventList = await events.listByCorrelationId({
        correlationId: stepId,
        runId: run.runId,
      });
      const created = eventList.data.filter((e) => e.eventType === 'step_created');
      expect(created).toHaveLength(1);
    });

    it('should reject duplicate run_created events with EntityConflictError', async () => {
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

      // Duplicate run_created event (replay scenario)
      await expect(
        events.create(runId, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'test-workflow-idempotent',
            input: [],
          },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      const listResult = await runs.list({ workflowName: 'test-workflow-idempotent' });
      expect(listResult.data.some((r) => r.runId === runId)).toBe(true);

      // Exactly ONE run_created event in the run's log
      const eventList = await events.list({ runId, pagination: { sortOrder: 'asc' } });
      const created = eventList.data.filter((e) => e.eventType === 'run_created');
      expect(created).toHaveLength(1);
    });

    it('should not re-add a run to the pending status index on duplicate run_created', async () => {
      const result = await events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'index-corruption-test',
          input: [],
        },
      });
      const runId = result.run!.runId;

      await events.create(runId, { eventType: 'run_started' });

      // Duplicate run_created after the run has moved on, must not
      // resurrect the run in the pending index.
      await expect(
        events.create(runId, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'index-corruption-test',
            input: [],
          },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      const pending = await runs.list({ status: 'pending' });
      expect(pending.data.some((r) => r.runId === runId)).toBe(false);
      const running = await runs.list({ status: 'running' });
      expect(running.data.some((r) => r.runId === runId)).toBe(true);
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
      const listResult = await _hooks.list({ runId: run.runId });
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

  describe('waits', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun();
      testRunId = run.runId;
    });

    it('should create a wait entity via wait_created', async () => {
      const resumeAt = new Date(Date.now() + 60_000);
      const result = await events.create(testRunId, {
        eventType: 'wait_created',
        correlationId: 'wait-1',
        eventData: { resumeAt },
      });

      expect(result.event?.eventType).toBe('wait_created');
      expect(result.wait).toMatchObject({ runId: testRunId, status: 'waiting' });
      expect(result.wait?.resumeAt?.getTime()).toBe(resumeAt.getTime());
    });

    it('should reject duplicate wait_created with EntityConflictError', async () => {
      await events.create(testRunId, {
        eventType: 'wait_created',
        correlationId: 'wait-dup',
        eventData: { resumeAt: new Date() },
      });

      await expect(
        events.create(testRunId, {
          eventType: 'wait_created',
          correlationId: 'wait-dup',
          eventData: { resumeAt: new Date() },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      const eventList = await events.listByCorrelationId({
        correlationId: 'wait-dup',
        runId: testRunId,
      });
      expect(eventList.data.filter((e) => e.eventType === 'wait_created')).toHaveLength(1);
    });

    it('should complete a wait exactly once', async () => {
      await events.create(testRunId, {
        eventType: 'wait_created',
        correlationId: 'wait-once',
        eventData: { resumeAt: new Date() },
      });

      const completed = await events.create(testRunId, {
        eventType: 'wait_completed',
        correlationId: 'wait-once',
      });
      expect(completed.wait?.status).toBe('completed');
      expect(completed.wait?.completedAt).toBeInstanceOf(Date);

      // Replay: a second wait_completed must reject instead of appending a
      // duplicate event that would corrupt the log on future replays.
      await expect(
        events.create(testRunId, {
          eventType: 'wait_completed',
          correlationId: 'wait-once',
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      const eventList = await events.listByCorrelationId({
        correlationId: 'wait-once',
        runId: testRunId,
      });
      expect(eventList.data.filter((e) => e.eventType === 'wait_completed')).toHaveLength(1);
    });

    it('should reject concurrent duplicate wait_completed replays', async () => {
      await events.create(testRunId, {
        eventType: 'wait_created',
        correlationId: 'wait-race',
        eventData: { resumeAt: new Date() },
      });

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          events.create(testRunId, {
            eventType: 'wait_completed',
            correlationId: 'wait-race',
          }),
        ),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      expect(fulfilled).toHaveLength(1);
      expectRejectedWith(results, 'EntityConflictError');

      const eventList = await events.listByCorrelationId({
        correlationId: 'wait-race',
        runId: testRunId,
      });
      expect(eventList.data.filter((e) => e.eventType === 'wait_completed')).toHaveLength(1);
    });

    it('should throw 404 for wait_completed on unknown wait', async () => {
      await expect(
        events.create(testRunId, {
          eventType: 'wait_completed',
          correlationId: 'wait-missing',
        }),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('hook_created semantics', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun();
      testRunId = run.runId;
    });

    it('should reject a duplicate hook_created for the same run+hook+token', async () => {
      await events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'hook-same-claim',
        eventData: { token: 'same-claim-token' },
      });

      // A redelivered hook_created for the SAME claim must NOT emit a
      // hook_conflict against its own token; that would fail the workflow.
      await expect(
        events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-same-claim',
          eventData: { token: 'same-claim-token' },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      const eventList = await events.listByCorrelationId({
        correlationId: 'hook-same-claim',
        runId: testRunId,
      });
      expect(eventList.data.map((e) => e.eventType)).toEqual(['hook_created']);

      // The token mapping still resolves to the original hook
      const byToken = await _hooks.getByToken('same-claim-token');
      expect(byToken.hookId).toBe('hook-same-claim');
      expect(byToken.runId).toBe(testRunId);
    });

    it('should emit hook_conflict with conflictingRunId when a different run claims the token', async () => {
      await events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'hook-owner',
        eventData: { token: 'contested-token' },
      });

      const otherRun = await createRun({ workflowName: 'other-workflow' });
      const result = await events.create(otherRun.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-challenger',
        eventData: { token: 'contested-token' },
      });

      expect(result.hook).toBeUndefined();
      expect(result.event?.eventType).toBe('hook_conflict');
      expect(
        result.event && 'eventData' in result.event ? result.event.eventData : null,
      ).toMatchObject({
        token: 'contested-token',
        conflictingRunId: testRunId,
      });

      // The rightful owner's token mapping must be untouched
      const byToken = await _hooks.getByToken('contested-token');
      expect(byToken.hookId).toBe('hook-owner');
      expect(byToken.runId).toBe(testRunId);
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

      expect(await _hooks.getByToken('kept-token')).toMatchObject({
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
        await expect(_hooks.getByToken('kept-token')).rejects.toMatchObject({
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
      expect(await _hooks.getByToken('kept-token')).toMatchObject({ hookId: 'late-hook' });
      await expect(_hooks.get('kept-hook')).rejects.toMatchObject({ name: 'HookNotFoundError' });
    });

    it('refuses a retention beyond the limit before claiming the token', async () => {
      await expect(
        events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'long-hook',
          eventData: {
            token: 'long-token',
            tokenRetentionUntil: new Date(Date.now() + 31 * 86_400_000),
          },
        }),
      ).rejects.toMatchObject({ name: 'WorkflowWorldError', status: 400 });
      await expect(_hooks.getByToken('long-token')).rejects.toMatchObject({
        name: 'HookNotFoundError',
      });
    });

    it('transfers a forced token and refuses a resume to the old owner', async () => {
      await events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'victim-hook',
        eventData: { token: 'forced-token' },
      });
      const winner = await createRun({ workflowName: 'winner' });
      const claimed = await events.create(winner.runId, {
        eventType: 'hook_created',
        correlationId: 'winner-hook',
        eventData: { token: 'forced-token', force: true },
      });

      const from = {
        runId: testRunId,
        hookId: 'victim-hook',
        workflowName: 'test-workflow',
        deploymentId: 'deployment-123',
      };
      expect(claimed.hook?.claimedFrom).toMatchObject(from);
      expect(claimed.event).toMatchObject({
        eventType: 'hook_created',
        eventData: { force: true, forceClaimedFrom: from },
      });
      expect(await _hooks.getByToken('forced-token')).toMatchObject({
        runId: winner.runId,
        hookId: 'winner-hook',
        claimedFrom: from,
      });
      const victimLog = await events.list({ runId: testRunId });
      expect(victimLog.data.at(-1)).toMatchObject({
        eventType: 'hook_disposed',
        correlationId: 'victim-hook',
        eventData: {
          token: 'forced-token',
          forceClaimedBy: { runId: winner.runId, hookId: 'winner-hook' },
        },
      });
      await expect(
        events.create(testRunId, {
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

    it('refuses a force claim against a live owner on spec seven', async () => {
      const { run: victim } = await events.create(null, {
        eventType: 'run_created',
        specVersion: 7,
        eventData: { deploymentId: 'old', workflowName: 'old-owner', input: [] },
      });
      if (!victim) throw new Error('Expected a run');
      await events.create(victim.runId, {
        eventType: 'hook_created',
        correlationId: 'older-hook',
        specVersion: 7,
        eventData: { token: 'older-token' },
      });
      const result = await events.create(testRunId, {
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
      expect(await _hooks.getByToken('older-token')).toHaveProperty('runId', victim.runId);
      const victimLog = await events.list({ runId: victim.runId });
      expect(victimLog.data.map((e) => e.eventType)).toEqual(['run_created', 'hook_created']);
    });

    it('refuses a delivery that loses the race to a disposal', async () => {
      await events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'raced-hook',
        eventData: { token: 'raced-token' },
      });
      // The delivery's existence read passes, then the hook goes away before
      // its commit: the commit itself must refuse.
      const original = redis.get.bind(redis);
      const spy = vi.spyOn(redis, 'get').mockImplementation(async (key) => {
        const value = await original(key);
        if (String(key).endsWith('hook:raced-hook')) {
          spy.mockRestore();
          await redis.del(String(key));
        }
        return value;
      });
      await expect(
        events.create(testRunId, {
          eventType: 'hook_received',
          correlationId: 'raced-hook',
          eventData: { token: 'raced-token', payload: ['late'] },
        }),
      ).rejects.toMatchObject({ name: 'HookNotFoundError' });
      const log = await events.listByCorrelationId({
        correlationId: 'raced-hook',
        runId: testRunId,
      });
      expect(log.data.map((e) => e.eventType)).toEqual(['hook_created']);
    });
  });

  describe('error taxonomy', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun();
      testRunId = run.runId;
    });

    it('should throw EntityConflictError when modifying a terminal step', async () => {
      await createStep(testRunId, { stepId: 'step-terminal' });
      await events.create(testRunId, {
        eventType: 'step_started',
        correlationId: 'step-terminal',
      });
      await events.create(testRunId, {
        eventType: 'step_completed',
        correlationId: 'step-terminal',
        eventData: { result: ['done'] },
      });

      // Redelivered step_completed after the step finished; core swallows
      // EntityConflictError and re-enqueues the workflow.
      await expect(
        events.create(testRunId, {
          eventType: 'step_completed',
          correlationId: 'step-terminal',
          eventData: { result: ['done'] },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      await expect(
        events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'step-terminal',
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });

    it('should reject concurrent terminal step transitions exactly once', async () => {
      await createStep(testRunId, { stepId: 'step-race' });
      await events.create(testRunId, {
        eventType: 'step_started',
        correlationId: 'step-race',
      });

      const results = await Promise.allSettled([
        events.create(testRunId, {
          eventType: 'step_completed',
          correlationId: 'step-race',
          eventData: { result: ['a'] },
        }),
        events.create(testRunId, {
          eventType: 'step_failed',
          correlationId: 'step-race',
          eventData: { error: 'boom' },
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      expect(fulfilled).toHaveLength(1);

      const step = await steps.get(testRunId, 'step-race');
      expect(['completed', 'failed']).toContain(step.status);
    });

    it('should gate step_started behind retryAfter with TooEarlyError', async () => {
      await createStep(testRunId, { stepId: 'step-backoff' });
      await events.create(testRunId, {
        eventType: 'step_started',
        correlationId: 'step-backoff',
      });
      await events.create(testRunId, {
        eventType: 'step_retrying',
        correlationId: 'step-backoff',
        eventData: { error: 'transient', retryAfter: new Date(Date.now() + 60_000) },
      });

      await expect(
        events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'step-backoff',
        }),
      ).rejects.toMatchObject({ name: 'TooEarlyError' });
    });

    it('should clear retryAfter once the backoff has elapsed', async () => {
      await createStep(testRunId, { stepId: 'step-backoff-elapsed' });
      await events.create(testRunId, {
        eventType: 'step_started',
        correlationId: 'step-backoff-elapsed',
      });
      await events.create(testRunId, {
        eventType: 'step_retrying',
        correlationId: 'step-backoff-elapsed',
        eventData: { error: 'transient', retryAfter: new Date(Date.now() - 1000) },
      });

      const result = await events.create(testRunId, {
        eventType: 'step_started',
        correlationId: 'step-backoff-elapsed',
      });
      expect(result.step?.status).toBe('running');
      expect(result.step?.attempt).toBe(2);
      expect(result.step?.retryAfter).toBeUndefined();
    });

    it('should throw RunExpiredError for run_started on a terminal run', async () => {
      await events.create(testRunId, { eventType: 'run_started' });
      await events.create(testRunId, {
        eventType: 'run_completed',
        eventData: { output: [] },
      });

      await expect(events.create(testRunId, { eventType: 'run_started' })).rejects.toMatchObject({
        name: 'RunExpiredError',
      });
    });

    it('should throw WorkflowRunNotFoundError for run_started without a run or runInput', async () => {
      await expect(
        events.create('wrun_does_not_exist', { eventType: 'run_started' }),
      ).rejects.toMatchObject({ name: 'WorkflowRunNotFoundError' });
    });

    it('should throw HookNotFoundError for hook getters and hook events on unknown hooks', async () => {
      await expect(_hooks.get('missing-hook')).rejects.toMatchObject({
        name: 'HookNotFoundError',
      });
      await expect(_hooks.getByToken('missing-token')).rejects.toMatchObject({
        name: 'HookNotFoundError',
      });
      await expect(
        events.create(testRunId, {
          eventType: 'hook_received',
          correlationId: 'missing-hook',
          eventData: { payload: {} },
        }),
      ).rejects.toMatchObject({ name: 'HookNotFoundError' });
    });

    it('should allow exactly one terminal run transition', async () => {
      await events.create(testRunId, { eventType: 'run_started' });

      const results = await Promise.allSettled([
        events.create(testRunId, { eventType: 'run_completed', eventData: { output: [] } }),
        events.create(testRunId, { eventType: 'run_cancelled' }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      expect(fulfilled).toHaveLength(1);

      const run = await runs.get(testRunId);
      expect(['completed', 'cancelled']).toContain(run.status);

      // The run must be a member of exactly one status index
      const completed = await runs.list({ status: 'completed' });
      const cancelled = await runs.list({ status: 'cancelled' });
      const memberships = [
        completed.data.some((r) => r.runId === testRunId),
        cancelled.data.some((r) => r.runId === testRunId),
      ].filter(Boolean);
      expect(memberships).toHaveLength(1);
    });
  });

  describe('pagination cursors', () => {
    it('should throw on an invalid runs cursor instead of silently skipping', async () => {
      await createRun();
      await expect(
        runs.list({ pagination: { cursor: 'wrun_bogus_cursor' } }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('should throw on an invalid events cursor', async () => {
      const run = await createRun();
      await expect(
        events.list({ runId: run.runId, pagination: { cursor: 'wevt_bogus' } }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('should paginate combined workflowName+status listings without dropping runs', async () => {
      // 5 completed + 5 pending runs interleaved under one workflow name
      const completedIds: string[] = [];
      for (let i = 0; i < 10; i++) {
        const run = await createRun({ workflowName: 'combined-filter' });
        if (i % 2 === 0) {
          await events.create(run.runId, { eventType: 'run_started' });
          await events.create(run.runId, {
            eventType: 'run_completed',
            eventData: { output: [] },
          });
          completedIds.push(run.runId);
        }
        await setTimeout(2);
      }

      // Page size 2: naive limit+1 candidate fetches under-fetch because the
      // in-memory status filter rejects interleaved pending runs.
      const seen: string[] = [];
      let cursor: string | null | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await runs.list({
          workflowName: 'combined-filter',
          status: 'completed',
          pagination: { limit: 2, ...(cursor ? { cursor } : {}) },
        });
        seen.push(...result.data.map((r) => r.runId));
        if (!result.hasMore) break;
        cursor = result.cursor;
      }

      expect(seen.toSorted()).toEqual(completedIds.toSorted());
    });
  });

  describe('binary payload serialization', () => {
    it('round-trips Uint8Array through storage using the tagged base64 encoding', async () => {
      const payload = new Uint8Array([0, 1, 2, 250, 255]);
      const run = await createRun({ input: [payload] });

      const fetched = await runs.get(run.runId);
      const roundTripped = (fetched.input as unknown[])[0];
      expect(roundTripped).toBeInstanceOf(Uint8Array);
      expect(Array.from(roundTripped as Uint8Array)).toEqual([0, 1, 2, 250, 255]);

      const raw = await redis.get(`${keyPrefix}run:${run.runId}`);
      expect(raw).toContain('"__type":"Uint8Array"');
      expect(raw).not.toContain('__uint8array');
    });

    it('still reads the legacy number-array encoding already in Redis', async () => {
      const run = await createRun({ input: [new Uint8Array([1, 2, 3])] });
      const raw = await redis.get(`${keyPrefix}run:${run.runId}`);
      const legacy = raw!.replace(
        /\{"__type":"Uint8Array","data":"[^"]*"\}/,
        '{"__uint8array":true,"data":[1,2,3]}',
      );
      expect(legacy).toContain('__uint8array');
      await redis.set(`${keyPrefix}run:${run.runId}`, legacy);

      const fetched = await runs.get(run.runId);
      const roundTripped = (fetched.input as unknown[])[0];
      expect(roundTripped).toBeInstanceOf(Uint8Array);
      expect(Array.from(roundTripped as Uint8Array)).toEqual([1, 2, 3]);
    });

    it('round-trips a fat binary payload through a step result', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const step = await createStep(run.runId, { stepId: 'fat-step' });
      await events.create(run.runId, { eventType: 'step_started', correlationId: step.stepId });

      const payload = new Uint8Array(64 * 1024);
      for (let i = 0; i < payload.length; i++) {
        payload[i] = i % 256;
      }
      const result = await events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: step.stepId,
        eventData: { result: payload },
      });

      const output = result.step?.output as Uint8Array;
      expect(output).toBeInstanceOf(Uint8Array);
      expect(output.length).toBe(payload.length);
      expect(output[1000]).toBe(payload[1000]);

      const raw = await redis.get(`${keyPrefix}step:${run.runId}:${step.stepId}`);
      expect(raw).toContain('"__type":"Uint8Array"');
      expect(raw).not.toContain('__uint8array');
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
    it('numbers the log densely from slot 1 in canonical form', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await createStep(run.runId, { stepId: 'slot-step' });

      const page = await events.list({ runId: run.runId, pagination: { sortOrder: 'asc' } });
      expect(page.data.length).toBe(3);
      page.data.forEach((event, index) => {
        expect(event.eventId).toBe(slotToEventId(FIRST_EVENT_SLOT + index));
        expect(eventIdToSlot(event.eventId)).toBe(FIRST_EVENT_SLOT + index);
      });
    });

    it('settles a concurrent fan-out on distinct consecutive slots', async () => {
      const run = await createRun();
      const results = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          events.create(run.runId, {
            eventType: 'step_created',
            correlationId: `fan-${i}`,
            eventData: { stepName: 'fan', input: [] },
          }),
        ),
      );

      const slots = results.map((r) => eventIdToSlot(r.event!.eventId)).toSorted((a, b) => a! - b!);
      // run_created holds slot 1; the fan-out takes 2..17, no holes, no dups.
      expect(slots).toEqual(Array.from({ length: 16 }, (_, i) => i + 2));
    });

    it('bumps a stale eventCount and reports the skipped span', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      await createStep(run.runId, { stepId: 'ahead-step' });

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

      expect(result.event?.eventId).toBe(slotToEventId(4));
      expect(result.events?.map((e) => e.eventId)).toEqual([slotToEventId(2), slotToEventId(3)]);
      expect(result.cursor).toBeNull();
      expect(result.hasMore).toBe(false);
    });

    it('reports nothing when the expected slot was free', async () => {
      const run = await createRun();
      const result = await events.create(
        run.runId,
        { eventType: 'run_started' },
        { eventCount: 1, skipPreload: true },
      );
      expect(result.event?.eventId).toBe(slotToEventId(2));
      expect(result.events).toBeUndefined();
    });

    it('accepts a create carrying no eventCount', async () => {
      const run = await createRun();
      const result = await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-no-count',
        eventData: { token: 'token-no-count' },
      });
      expect(result.event?.eventId).toBe(slotToEventId(2));
      expect(result.events).toBeUndefined();
    });

    it('returns the delta after sinceCursor on the success response', async () => {
      const run = await createRun();
      const started = await events.create(run.runId, {
        eventType: 'run_started',
      });
      const cursor = started.event!.eventId;
      await createStep(run.runId, { stepId: 'delta-step' });

      const result = await events.create(
        run.runId,
        {
          eventType: 'hook_created',
          correlationId: 'hook-delta',
          eventData: { token: 'token-delta' },
        },
        { sinceCursor: cursor },
      );

      // Everything strictly after the cursor: the step_created plus the
      // hook_created this call committed.
      expect(result.events?.map((e) => e.eventType)).toEqual(['step_created', 'hook_created']);
      expect(result.cursor).toBe(result.event?.eventId);
      expect(result.hasMore).toBe(false);
    });
  });

  describe('events.list eventId ordering', () => {
    const rapidPairCount = 16;

    /**
     * Core derives `stateUpdatedAt` from the LAST event the log returns rather
     * than the maximum, so the log has to sort by eventId. Race two event types
     * that need a different number of round trips to reach their append: the
     * cheaper ones land ahead of events minted before them, which an index
     * scored by append time would preserve.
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

  describe("resolveData: 'none' strips refs, not metadata", () => {
    /** Read `eventData` without pinning a concrete event type. */
    function dataOf(event: Event | undefined): unknown {
      return event && 'eventData' in event ? event.eventData : undefined;
    }

    /** Whether the event still carries an `eventData` key at all. */
    function carriesData(event: Event | undefined): boolean {
      return event !== undefined && 'eventData' in event;
    }

    it('drops the step_created input ref and keeps the display metadata', async () => {
      const run = await createRun();
      const created = await events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'strip-step',
        eventData: { stepName: 'chargeCard', input: [{ amount: 100 }] },
      });
      const eventId = created.event!.eventId;

      const lean = await events.get(run.runId, eventId, { resolveData: 'none' });
      expect(dataOf(lean)).toEqual({ stepName: 'chargeCard' });

      const full = await events.get(run.runId, eventId);
      expect(dataOf(full)).toEqual({ stepName: 'chargeCard', input: [{ amount: 100 }] });
    });

    it('drops the run_created input ref and keeps deploymentId and workflowName', async () => {
      const created = await events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'deployment-strip',
          workflowName: 'strip-workflow',
          input: [{ big: 'payload' }],
        },
      });
      const runId = created.run!.runId;

      const lean = await events.get(runId, created.event!.eventId, { resolveData: 'none' });
      expect(dataOf(lean)).toEqual({
        deploymentId: 'deployment-strip',
        workflowName: 'strip-workflow',
      });
    });

    it('omits eventData entirely when the ref was its only field', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const created = await events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: ['done'] },
      });

      const lean = await events.get(run.runId, created.event!.eventId, { resolveData: 'none' });
      expect(carriesData(lean)).toBe(false);
    });

    it('leaves wait_created untouched because it declares no ref fields', async () => {
      const run = await createRun();
      const resumeAt = new Date(Date.now() + 60_000);
      const created = await events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: 'strip-wait',
        eventData: { resumeAt },
      });

      const lean = await events.get(run.runId, created.event!.eventId, { resolveData: 'none' });
      expect(dataOf(lean)).toEqual({ resumeAt });
    });

    it('applies the same stripping to create, list and listByCorrelationId', async () => {
      const run = await createRun();
      const created = await events.create(
        run.runId,
        {
          eventType: 'step_created',
          correlationId: 'strip-surfaces',
          eventData: { stepName: 'sendEmail', input: [{ to: 'a@b.c' }] },
        },
        { resolveData: 'none' },
      );
      expect(dataOf(created.event)).toEqual({ stepName: 'sendEmail' });

      const listed = await events.list({ runId: run.runId, resolveData: 'none' });
      const fromList = listed.data.find((e) => e.eventId === created.event!.eventId);
      expect(dataOf(fromList)).toEqual({ stepName: 'sendEmail' });

      const byCorrelation = await events.listByCorrelationId({
        correlationId: 'strip-surfaces',
        runId: run.runId,
        resolveData: 'none',
      });
      expect(byCorrelation.data).toHaveLength(1);
      expect(dataOf(byCorrelation.data[0])).toEqual({ stepName: 'sendEmail' });

      const fullList = await events.list({ runId: run.runId });
      const fullEvent = fullList.data.find((e) => e.eventId === created.event!.eventId);
      expect(dataOf(fullEvent)).toEqual({ stepName: 'sendEmail', input: [{ to: 'a@b.c' }] });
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
        await redis.zadd(
          indexKeyOf(runId),
          String(decodeTime(eventId.slice('wevt_'.length))),
          eventId,
        );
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
        const members = await redis.zrange(indexKeyOf(runId), 0, '-1');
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

      const members = await redis.zrange(indexKeyOf(runId), 0, '-1');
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
      await redis.zadd(`${keyPrefix}hooks:by_run:${runId}`, '1', hookId);
      await redis.set(`${keyPrefix}wait:${runId}:wait-1`, JSON.stringify({ runId }));
      await redis.zadd(`${keyPrefix}waits:by_run:${runId}`, '1', 'wait-1');
      await redis.zadd(`${keyPrefix}runs:by_status:running`, '1', runId);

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

      const members = await redis.zrange(indexKeyOf(runId), 0, '-1');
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

      const members = await redis.zrange(indexKeyOf(runId), 0, '-1');
      expect(members).toHaveLength(3);
      for (const member of members) {
        expect(member).toMatch(/^wevt_/);
      }
    });

    it('Lua guard refuses a legacy-mode write against a slot log', async () => {
      const run = await createRun();
      // Mis-stamp the entity as pre-slot while the log already holds slot ids
      const raw = await redis.get(`${keyPrefix}run:${run.runId}`);
      await redis.set(
        `${keyPrefix}run:${run.runId}`,
        raw!.replace(/"specVersion":\d+/, '"specVersion":3'),
      );

      await expect(
        events.create(run.runId, { eventType: 'wait_completed', correlationId: 'w1' }),
      ).rejects.toThrow(/refusing to mint a wevt_ id into a slot log/);

      const members = await redis.zrange(indexKeyOf(run.runId), 0, '-1');
      for (const member of members) {
        expect(member).toMatch(/^evnt_/);
      }
    });

    it('leaves fresh v5 runs on dense slots from 1', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });

      const members = await redis.zrange(indexKeyOf(run.runId), 0, '-1', 'WITHSCORES');
      const ids = members.filter((_, i) => i % 2 === 0);
      const scores = members.filter((_, i) => i % 2 === 1).map(Number);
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
