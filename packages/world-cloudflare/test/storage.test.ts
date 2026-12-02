import { setTimeout } from 'node:timers/promises';
import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import { asEventRequest, describeStorageContract, expectEventType } from '@fantasticfour/testing';
import {
  AttributeValidationError,
  eventIdToSlot,
  slotToEventId,
  SPEC_VERSION_MAX_SUPPORTED,
} from '@workflow/world';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createStorage } from '../src/storage.js';
import { clearMockData, createMockEnv } from '../src/test-mocks.js';

describe('Storage (Cloudflare Durable Objects integration)', () => {
  let storage: ReturnType<typeof createStorage>;
  let mockEnv: any;

  describeStorageContract(() => storage);

  it('refuses out-of-band rate events without consuming a slot', async () => {
    const created = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: { deploymentId: 'deployment', workflowName: 'rate', input: [] },
    });
    const runId = created.run!.runId;
    await expect(
      storage.events.create(runId, {
        eventType: 'rate_acquired',
        correlationId: 'call',
        eventData: { createdSlot: 1 },
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await storage.events.list({ runId })).data).toHaveLength(1);
  });

  beforeAll(() => {
    mockEnv = createMockEnv();

    storage = createStorage({
      env: mockEnv,
      deploymentId: 'test-deployment',
    });
  });

  beforeEach(() => {
    clearMockData();
  });

  afterAll(() => {
    // Cleanup
  });

  /**
   * Helper: create a run via the event-sourced API.
   */
  async function createRun(opts: {
    deploymentId: string;
    workflowName: string;
    input: unknown;
    executionContext?: Record<string, unknown>;
  }) {
    const result = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: opts.deploymentId,
        workflowName: opts.workflowName,
        input: opts.input,
        executionContext: opts.executionContext,
      },
    });
    return result.run!;
  }

  it('atomically replaces snapshot bytes and metadata and purges them with the run', async () => {
    const run = await createRun({ deploymentId: 'snap', workflowName: 'snap', input: [] });
    const snapshots = storage.experimental_snapshots!;
    const metadata = { createdAt: new Date(), eventsCursor: null, eventCount: 1 };
    const data = new Uint8Array(1_100_000).fill(42);
    await snapshots.save(run.runId, data, metadata);
    const restored = await snapshots.load(run.runId);
    expect(restored?.metadata).toEqual(metadata);
    expect(Buffer.from(restored!.data).equals(data)).toBe(true);
    const newer = { ...metadata, eventCount: 2 };
    await snapshots.save(run.runId, new Uint8Array([9]), newer);
    expect(await snapshots.load(run.runId)).toEqual({ data: new Uint8Array([9]), metadata: newer });
    await storage.events.create(run.runId, { eventType: 'run_cancelled' });
    await storage.runs.deleteDataMany!({ runIds: [run.runId] });
    expect(await snapshots.load(run.runId)).toBeNull();
    await snapshots.delete(run.runId);
    await expect(snapshots.save(run.runId, data, metadata)).rejects.toThrow();
  });

  it('reports ordered bulk cancellation outcomes and cancels a run once', async () => {
    const run = await createRun({ deploymentId: 'd', workflowName: 'bulk', input: [] });
    const results = await storage.runs.cancelMany!({
      runIds: [run.runId, 'missing-bulk'],
      cancelReason: 'bulk test',
    });
    expect(results.results.map((r) => r.outcome)).toEqual(['cancelled', 'not_found']);
    expect(results.summary).toMatchObject({ requested: 2, cancelled: 1, notFound: 1 });
    const repeated = await storage.runs.cancelMany!({ runIds: [run.runId] });
    expect(repeated.summary.alreadyCancelled).toBe(1);
    expect(
      (await storage.events.list({ runId: run.runId })).data.filter(
        (e) => e.eventType === 'run_cancelled',
      ),
    ).toHaveLength(1);
  });
  it('returns ordered bulk snapshots including repeated and missing ids', async () => {
    const run = await createRun({
      deploymentId: 'test',
      workflowName: 'bulk-read',
      input: ['private'],
    });
    const rows = await storage.runs.getMany!([run.runId, 'missing', run.runId], {
      resolveData: 'none',
    });
    expect(rows.map((row) => row?.runId ?? null)).toEqual([run.runId, null, run.runId]);
    expect(rows[0]?.input).toBeUndefined();
  });
  it('wakes a terminal status reader and respects an empty timeout', async () => {
    const run = await createRun({ deploymentId: 'test', workflowName: 'watch', input: [] });
    expect((await storage.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 0 })).status).toBe(
      'pending',
    );
    const waiting = storage.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 2000 });
    await storage.events.create(run.runId, { eventType: 'run_cancelled' });
    expect((await waiting).status).toBe('cancelled');
  });

  it('replays the feed from a slot and stops inside the delivery callback', async () => {
    const run = await createRun({ deploymentId: 'test', workflowName: 'feed', input: [] });
    await storage.events.create(run.runId, { eventType: 'run_started' });
    const slots: (number | null)[] = [];
    const received = new Promise<void>((resolve, reject) => {
      const stop = storage.events.subscribe!(
        run.runId,
        1,
        (event) => {
          slots.push(eventIdToSlot(event.eventId));
          if (slots.length === 2) {
            stop();
            resolve();
          }
        },
        { onError: reject },
      );
    });
    await storage.events.create(run.runId, { eventType: 'run_cancelled' });
    await received;
    expect(slots).toEqual([2, 3]);
  });
  it('purges user payloads at finish and refuses a late step result', async () => {
    const { run } = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: {
        workflowName: 'purged',
        deploymentId: 'd',
        input: ['secret'],
        attributes: { $retention: '0' },
        allowReservedAttributes: true,
      },
    });
    const id = run!.runId;
    await storage.events.create(id, {
      eventType: 'step_started',
      correlationId: 'step',
      eventData: { stepName: 's', input: ['secret'] },
    });
    await storage.events.create(id, {
      eventType: 'run_completed',
      eventData: { output: 'secret' },
    });
    await expect(
      storage.events.create(id, {
        eventType: 'step_completed',
        correlationId: 'step',
        eventData: { result: 'late' },
      }),
    ).rejects.toMatchObject({ name: 'RunExpiredError' });
    const row = await storage.runs.get(id);
    expect(row.expiredAt).toBeInstanceOf(Date);
    expect(row.output).toBeUndefined();
    expect(row.input).toBeUndefined();
    expect((await storage.steps.get(id, 'step')).input).toBeUndefined();
    expect(
      (await storage.events.list({ runId: id })).data.every((event) => !('eventData' in event)),
    ).toBe(true);
  });

  it('omits step inputs during replay and filters by multiple run statuses', async () => {
    const result = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: { workflowName: 'status-array', deploymentId: 'd', input: ['run input'] },
    });
    const runId = result.run!.runId;
    const step = await storage.events.create(
      runId,
      {
        eventType: 'step_created',
        correlationId: 's',
        eventData: { stepName: 's', input: ['secret'] },
      },
      { resolveData: 'skip-step-inputs' },
    );
    expect(
      step.event && ('eventData' in step.event ? step.event.eventData : {}),
    ).not.toHaveProperty('input');
    const page = await storage.events.list({ runId, resolveData: 'skip-step-inputs' });
    expect(page.data[0]).toHaveProperty('eventData.input', ['run input']);
    expect(page.data[1]).not.toHaveProperty('eventData.input');
    expect((await storage.runs.list({ status: [], workflowName: 'status-array' })).data).toEqual(
      [],
    );
    expect(
      (
        await storage.runs.list({ status: ['running', 'pending'], workflowName: 'status-array' })
      ).data.map((r) => r.runId),
    ).toContain(runId);
  });

  describe('runs', () => {
    describe('create via events', () => {
      it('should create a new workflow run via run_created event', async () => {
        const result = await storage.events.create(null, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'deployment-123',
            workflowName: 'test-workflow',
            input: ['arg1', 'arg2'],
            executionContext: { userId: 'user-1' },
          },
        });

        expect(result.run).toBeDefined();
        expect(result.event).toBeDefined();
        const run = result.run!;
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
        const result = await storage.events.create(null, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'deployment-123',
            workflowName: 'minimal-workflow',
            input: [],
          },
        });

        const run = result.run!;
        expect(run.executionContext).toBeUndefined();
        expect(run.input).toEqual([]);
      });

      it('should store run in Durable Object', async () => {
        const run = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        // Verify it's retrievable via storage API
        const retrievedRun = await storage.runs.get(run.runId);
        expect(retrievedRun).toBeDefined();
        expect(retrievedRun.runId).toBe(run.runId);
      });

      it('should create index entry in KV', async () => {
        const run = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        // Verify KV index
        const indexKey = `run:test-workflow:${run.runId}`;
        const indexValue = await mockEnv.WORKFLOW_INDEX.get(indexKey);
        expect(indexValue).toBeDefined();
        const parsed = JSON.parse(indexValue as string);
        expect(parsed.runId).toBe(run.runId);
      });
    });

    describe('get', () => {
      it('should retrieve an existing run', async () => {
        const created = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: ['arg'],
        });

        const retrieved = await storage.runs.get(created.runId);
        expect(retrieved.runId).toBe(created.runId);
        expect(retrieved.workflowName).toBe('test-workflow');
        expect(retrieved.input).toEqual(['arg']);
      });

      it('should throw WorkflowRunNotFoundError for non-existent run', async () => {
        await expect(storage.runs.get('wrun_missing')).rejects.toSatisfy((error) =>
          WorkflowRunNotFoundError.is(error),
        );
      });
    });

    describe('update via events', () => {
      it('should update run status to running via run_started event', async () => {
        const created = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        const result = await storage.events.create(created.runId, {
          eventType: 'run_started',
        });
        const updated = result.run!;
        expect(updated.status).toBe('running');
        expect(updated.startedAt).toBeInstanceOf(Date);
      });

      it('should update run status to completed via run_completed event', async () => {
        const created = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        const result = await storage.events.create(created.runId, {
          eventType: 'run_completed',
          eventData: { output: [{ result: 42 }] },
        });
        const updated = result.run!;
        expect(updated.status).toBe('completed');
        expect(updated.completedAt).toBeInstanceOf(Date);
        expect(updated.output).toEqual([{ result: 42 }]);
      });

      it('should update run status to failed via run_failed event', async () => {
        const created = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        const result = await storage.events.create(created.runId, {
          eventType: 'run_failed',
          eventData: {
            error: {
              message: 'Something went wrong',
              code: 'ERR_001',
            },
          },
        });

        const updated = result.run!;
        expect(updated.status).toBe('failed');
        // v5 stores the serialized error payload verbatim.
        expect(updated.error).toEqual({ message: 'Something went wrong', code: 'ERR_001' });
        expect(updated.completedAt).toBeInstanceOf(Date);
      });
    });

    describe('cancel via events', () => {
      it('should cancel a run via run_cancelled event', async () => {
        const created = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });

        const result = await storage.events.create(created.runId, {
          eventType: 'run_cancelled',
        });

        const cancelled = result.run!;
        expect(cancelled.status).toBe('cancelled');
        expect(cancelled.completedAt).toBeInstanceOf(Date);
      });
    });

    describe('list', () => {
      it('should list all runs for a workflow', async () => {
        await createRun({
          deploymentId: 'deployment-1',
          workflowName: 'workflow-1',
          input: [],
        });

        await setTimeout(5);

        await createRun({
          deploymentId: 'deployment-2',
          workflowName: 'workflow-1',
          input: [],
        });

        const result = await storage.runs.list({ workflowName: 'workflow-1' });

        expect(result.data.length).toBeGreaterThanOrEqual(2);
      });
    });
  });

  describe('steps', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    describe('create via events', () => {
      it('should create a new step via step_created event', async () => {
        const result = await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'step-123',
          eventData: {
            stepName: 'test-step',
            input: ['input1', 'input2'],
          },
        });

        const step = result.step!;
        expect(step.runId).toBe(testRunId);
        expect(step.stepId).toBe('step-123');
        expect(step.stepName).toBe('test-step');
        expect(step.status).toBe('pending');
        expect(step.input).toEqual(['input1', 'input2']);
        expect(step.output).toBeUndefined();
        expect(step.error).toBeUndefined();
        // Upstream contract: steps are created at attempt 0; step_started
        // increments the counter.
        expect(step.attempt).toBe(0);
        expect(step.createdAt).toBeInstanceOf(Date);
        expect(step.updatedAt).toBeInstanceOf(Date);
      });
    });

    describe('get', () => {
      it('should retrieve a step', async () => {
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'step-123',
          eventData: {
            stepName: 'test-step',
            input: ['input1'],
          },
        });

        const retrieved = await storage.steps.get(testRunId, 'step-123');

        expect(retrieved.stepId).toBe('step-123');
      });

      it('should throw error for non-existent step', async () => {
        await expect(storage.steps.get(testRunId, 'missing-step')).rejects.toMatchObject({
          status: 404,
        });
      });
    });

    describe('update via events', () => {
      it('should update step status to completed via step_completed event', async () => {
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'step-123',
          eventData: {
            stepName: 'test-step',
            input: ['input1'],
          },
        });

        const result = await storage.events.create(testRunId, {
          eventType: 'step_completed',
          correlationId: 'step-123',
          eventData: { result: ['ok'] },
        });

        const updated = result.step!;
        expect(updated.status).toBe('completed');
        expect(updated.completedAt).toBeInstanceOf(Date);
        expect(updated.output).toEqual(['ok']);
      });

      it('should increment attempt via step_started and reset to pending via step_retrying', async () => {
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'step-123',
          eventData: {
            stepName: 'test-step',
            input: ['input1'],
          },
        });

        const started = await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'step-123',
        });
        expect(started.step!.attempt).toBe(1);
        expect(started.step!.status).toBe('running');
        expect(started.step!.startedAt).toBeInstanceOf(Date);

        const result = await storage.events.create(testRunId, {
          eventType: 'step_retrying',
          correlationId: 'step-123',
          eventData: {
            error: 'retry error',
          },
        });

        const updated = result.step!;
        // step_retrying records the error and returns to pending; the attempt
        // counter only advances on step_started.
        expect(updated.status).toBe('pending');
        expect(updated.attempt).toBe(1);
        expect(updated.error).toBe('retry error');

        const restarted = await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'step-123',
        });
        expect(restarted.step!.attempt).toBe(2);
      });
    });

    describe('list', () => {
      it('should list all steps for a run', async () => {
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'step-1',
          eventData: {
            stepName: 'first-step',
            input: [],
          },
        });

        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'step-2',
          eventData: {
            stepName: 'second-step',
            input: [],
          },
        });

        const result = await storage.steps.list({
          runId: testRunId,
        });

        expect(result.data).toHaveLength(2);
      });
    });
  });

  describe('events', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    describe('create', () => {
      it('should create a new event', async () => {
        // First create the step so step_started can find it
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'corr_123',
          eventData: { stepName: 'test-step', input: [] },
        });

        const result = await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'corr_123',
        });

        const event = result.event!;
        expect(event.runId).toBe(testRunId);
        expect(event.eventId).toMatch(/^evnt_\d{26}$/);
        expect(event.eventType).toBe('step_started');
        expect(event.correlationId).toBe('corr_123');
        expect(event.createdAt).toBeInstanceOf(Date);
      });

      it('should create a new event with null byte in payload', async () => {
        // First create the step so step_failed can find it
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'corr_123',
          eventData: { stepName: 'test-step', input: [] },
        });

        const result = await storage.events.create(testRunId, {
          eventType: 'step_failed',
          correlationId: 'corr_123',
          eventData: { error: 'Error with null byte \u0000 in message' },
        });

        const event = result.event!;
        expect(event.runId).toBe(testRunId);
        expect(event.eventId).toMatch(/^evnt_\d{26}$/);
        expect(event.eventType).toBe('step_failed');
        expect(event.correlationId).toBe('corr_123');
        expect(event.createdAt).toBeInstanceOf(Date);
      });
    });

    describe('list', () => {
      it('should list all events for a run', async () => {
        await storage.events.create(testRunId, {
          eventType: 'run_started',
        });

        // Create step first so step_started can update it
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'corr-step-1',
          eventData: { stepName: 'test-step', input: [] },
        });

        await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'corr-step-1',
        });

        const result = await storage.events.list({
          runId: testRunId,
          pagination: { sortOrder: 'asc' },
        });

        // run_created event + run_started + step_started = 3 events
        expect(result.data.length).toBeGreaterThanOrEqual(2);
      });
    });

    describe('listByCorrelationId', () => {
      /** Interleave two correlation ids in one run: step_created plus
       * `cycles` x (step_started, step_retrying) per id. */
      async function seedInterleaved(runId: string, ids: string[], cycles: number) {
        for (const correlationId of ids) {
          await storage.events.create(runId, {
            eventType: 'step_created',
            correlationId,
            eventData: { stepName: correlationId, input: [] },
          });
        }
        for (let i = 0; i < cycles; i++) {
          for (const correlationId of ids) {
            await storage.events.create(runId, { eventType: 'step_started', correlationId });
          }
          for (const correlationId of ids) {
            await storage.events.create(runId, {
              eventType: 'step_retrying',
              correlationId,
              eventData: { error: `retry ${i}` },
            });
          }
        }
      }

      it('returns only the scoped run events carrying the correlation id', async () => {
        const other = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });
        await seedInterleaved(testRunId, ['corr-a', 'corr-b'], 3);
        await seedInterleaved(other.runId, ['corr-a'], 3);

        const result = await storage.events.listByCorrelationId({
          correlationId: 'corr-a',
          runId: testRunId,
        });

        // step_created + 3 x (step_started, step_retrying)
        expect(result.data).toHaveLength(7);
        expect(result.hasMore).toBe(false);
        expect(result.cursor).toBeNull();
        expect(result.data.every((e) => e.runId === testRunId)).toBe(true);
        expect(result.data.every((e) => e.correlationId === 'corr-a')).toBe(true);
      });

      it('paginates over the filtered set without dropping matches', async () => {
        await seedInterleaved(testRunId, ['corr-a', 'corr-b'], 3);

        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        for (;;) {
          const page = await storage.events.listByCorrelationId({
            correlationId: 'corr-a',
            runId: testRunId,
            pagination: { limit: 2, cursor, sortOrder: 'asc' },
          });
          expect(page.data.every((e) => e.correlationId === 'corr-a')).toBe(true);
          seen.push(...page.data.map((e) => e.eventId));
          pages++;
          if (!page.hasMore) break;
          cursor = page.cursor ?? undefined;
        }

        // 7 matches over pages of 2 -> 4 pages, none dropped at a boundary
        expect(pages).toBe(4);
        expect(seen).toHaveLength(7);
        expect(new Set(seen).size).toBe(7);
        expect([...seen].sort()).toEqual(seen);
      });

      it('reports hasMore against the filtered set, not the run log', async () => {
        await seedInterleaved(testRunId, ['corr-a', 'corr-b'], 3);

        const exact = await storage.events.listByCorrelationId({
          correlationId: 'corr-a',
          runId: testRunId,
          pagination: { limit: 7 },
        });
        expect(exact.data).toHaveLength(7);
        expect(exact.hasMore).toBe(false);

        const short = await storage.events.listByCorrelationId({
          correlationId: 'corr-a',
          runId: testRunId,
          pagination: { limit: 6 },
        });
        expect(short.data).toHaveLength(6);
        expect(short.hasMore).toBe(true);
        expect(short.cursor).toBe(short.data.at(-1)?.eventId);
      });

      it('keeps scanning past internal page boundaries to find sparse matches', async () => {
        // 110 non-matching events force more than one DO listEvents round trip
        // before the first match is reached.
        for (let i = 0; i < 110; i++) {
          await storage.events.create(testRunId, {
            eventType: 'step_created',
            correlationId: `noise-${i}`,
            eventData: { stepName: `noise-${i}`, input: [] },
          });
        }
        await seedInterleaved(testRunId, ['corr-late'], 1);

        const result = await storage.events.listByCorrelationId({
          correlationId: 'corr-late',
          runId: testRunId,
          pagination: { limit: 2 },
        });

        // step_created + step_started + step_retrying = 3 matches
        expect(result.data).toHaveLength(2);
        expect(result.hasMore).toBe(true);

        const next = await storage.events.listByCorrelationId({
          correlationId: 'corr-late',
          runId: testRunId,
          pagination: { limit: 2, cursor: result.cursor ?? undefined },
        });
        expect(next.data).toHaveLength(1);
        expect(next.hasMore).toBe(false);
      });

      it('returns matches in descending order when requested', async () => {
        await seedInterleaved(testRunId, ['corr-a', 'corr-b'], 3);

        const result = await storage.events.listByCorrelationId({
          correlationId: 'corr-a',
          runId: testRunId,
          pagination: { limit: 3, sortOrder: 'desc' },
        });

        const ids = result.data.map((e) => e.eventId);
        expect(ids).toHaveLength(3);
        expect(result.hasMore).toBe(true);
        expect([...ids].sort().reverse()).toEqual(ids);
      });

      it('throws when no runId scopes the lookup', async () => {
        await seedInterleaved(testRunId, ['corr-a'], 1);

        await expect(
          storage.events.listByCorrelationId({ correlationId: 'corr-a', runId: '' }),
        ).rejects.toSatisfy((error) => WorkflowWorldError.is(error) && error.status === 400);
      });
    });

    describe('resolveData', () => {
      // step_created is a ref-bearing type: `input` is the ref field, `stepName`
      // is display metadata that must survive a 'none' read.
      /** Seed one event that carries eventData and return its id. */
      async function seedEventWithData(correlationId: string) {
        const result = await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId,
          eventData: { stepName: 'data-step', input: [{ big: 'payload' }] },
        });
        return result.event!.eventId;
      }

      it('get strips only the input ref when resolveData is none', async () => {
        const eventId = await seedEventWithData('corr-resolve-get');

        const event = await storage.events.get(testRunId, eventId, { resolveData: 'none' });

        expect(event.eventId).toBe(eventId);
        expect(expectEventType(event, 'step_created').eventData).toEqual({
          stepName: 'data-step',
        });
      });

      it('get leaves event types without ref fields untouched when resolveData is none', async () => {
        // step_started is absent from the ref-field map, so 'none' is a no-op.
        await seedEventWithData('corr-resolve-noop');
        const created = await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'corr-resolve-noop',
          eventData: { stepName: 'noop-step', attempt: 1 },
        });

        const event = await storage.events.get(testRunId, created.event!.eventId, {
          resolveData: 'none',
        });

        expect(expectEventType(event, 'step_started').eventData).toEqual({
          stepName: 'noop-step',
          attempt: 1,
        });
      });

      it('get returns eventData by default', async () => {
        const eventId = await seedEventWithData('corr-resolve-get-all');

        const omitted = await storage.events.get(testRunId, eventId);
        const explicit = await storage.events.get(testRunId, eventId, { resolveData: 'all' });

        expect(expectEventType(omitted, 'step_created').eventData).toEqual({
          stepName: 'data-step',
          input: [{ big: 'payload' }],
        });
        expect(expectEventType(explicit, 'step_created').eventData).toEqual({
          stepName: 'data-step',
          input: [{ big: 'payload' }],
        });
      });

      it('list strips only the input ref when resolveData is none', async () => {
        const eventId = await seedEventWithData('corr-resolve-list');

        const stripped = await storage.events.list({ runId: testRunId, resolveData: 'none' });

        expect(stripped.data.length).toBeGreaterThan(0);
        const found = stripped.data.find((e) => e.eventId === eventId);
        expect(expectEventType(found, 'step_created').eventData).toEqual({
          stepName: 'data-step',
        });
      });

      it('list returns eventData by default', async () => {
        const eventId = await seedEventWithData('corr-resolve-list-all');

        const result = await storage.events.list({ runId: testRunId });

        const found = result.data.find((e) => e.eventId === eventId);
        expect(expectEventType(found, 'step_created').eventData).toEqual({
          stepName: 'data-step',
          input: [{ big: 'payload' }],
        });
      });

      it('listByCorrelationId strips only the input ref when resolveData is none', async () => {
        const eventId = await seedEventWithData('corr-resolve-corr');

        const stripped = await storage.events.listByCorrelationId({
          correlationId: 'corr-resolve-corr',
          runId: testRunId,
          resolveData: 'none',
        });

        expect(stripped.data.length).toBeGreaterThan(0);
        const found = stripped.data.find((e) => e.eventId === eventId);
        expect(expectEventType(found, 'step_created').eventData).toEqual({
          stepName: 'data-step',
        });
      });

      it('listByCorrelationId returns eventData by default', async () => {
        const eventId = await seedEventWithData('corr-resolve-corr-all');

        const result = await storage.events.listByCorrelationId({
          correlationId: 'corr-resolve-corr-all',
          runId: testRunId,
        });

        const found = result.data.find((e) => e.eventId === eventId);
        expect(expectEventType(found, 'step_created').eventData).toEqual({
          stepName: 'data-step',
          input: [{ big: 'payload' }],
        });
      });
    });
  });

  describe('hooks', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    describe('create via events', () => {
      it('should create a new hook via hook_created event', async () => {
        const result = await storage.events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-123',
          eventData: {
            token: 'token-abc',
          },
        });

        const hook = result.hook!;
        expect(hook.runId).toBe(testRunId);
        expect(hook.hookId).toBe('hook-123');
        expect(hook.token).toBe('token-abc');
        expect(hook.createdAt).toBeInstanceOf(Date);
      });
    });

    describe('list', () => {
      it('should list all hooks for a run', async () => {
        await storage.events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-1',
          eventData: { token: 'token-1' },
        });

        await storage.events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-2',
          eventData: { token: 'token-2' },
        });

        const result = await storage.hooks.list({
          runId: testRunId,
        });

        expect(result.data).toHaveLength(2);
      });
    });
  });

  describe('Event idempotency', () => {
    it('should reject duplicate step_created events with EntityConflictError', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      const stepId = 'step-idempotent-test';

      // First step_created event
      const result1 = await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      });
      expect(result1.step).toBeDefined();
      expect(result1.step!.stepId).toBe(stepId);

      // Duplicate step_created (replay scenario): core catches
      // EntityConflictError for this exact case and continues.
      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: stepId,
          eventData: { stepName: 'test-step', input: ['input1'] },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

      // The original step must be untouched (not reset to a fresh pending step)
      const listResult = await storage.steps.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(1);
      expect(listResult.data[0].stepId).toBe(stepId);

      // And only ONE step_created event exists in the log
      const events = await storage.events.list({ runId: run.runId, pagination: {} });
      expect(events.data.filter((e) => e.eventType === 'step_created')).toHaveLength(1);
    });

    it('should reject duplicate wait_created events with EntityConflictError', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      const waitId = 'wait-idempotent-test';
      const eventData = {
        eventType: 'wait_created' as const,
        correlationId: waitId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      };

      const first = await storage.events.create(run.runId, eventData);
      expect(first.wait?.status).toBe('waiting');

      // The wait entity is the guard against a replayed wait_created
      // duplicating the log.
      await expect(storage.events.create(run.runId, eventData)).rejects.toSatisfy((error) =>
        EntityConflictError.is(error),
      );

      const events = await storage.events.list({ runId: run.runId, pagination: {} });
      expect(events.data.filter((e) => e.eventType === 'wait_created')).toHaveLength(1);
    });

    it('rejects a duplicate run_created with EntityConflictError', async () => {
      // First run_created event
      const result1 = await storage.events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'test-workflow-idempotent',
          input: [],
        },
      });
      expect(result1.run).toBeDefined();
      const runId = result1.run!.runId;

      // Duplicate run_created (replay scenario): must not return the
      // existing run; core catches EntityConflictError as "the run already
      // exists" on its concurrent-create path.
      await expect(
        storage.events.create(runId, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'test-workflow-idempotent',
            input: [],
          },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

      const listResult = await storage.runs.list({ workflowName: 'test-workflow-idempotent' });
      expect(listResult.data.some((r) => r.runId === runId)).toBe(true);

      const events = await storage.events.list({ runId, pagination: {} });
      expect(events.data.filter((e) => e.eventType === 'run_created')).toHaveLength(1);
    });

    it('should handle duplicate hook_created events with different tokens', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      const hookId1 = 'hook-idempotent-test-1';
      const hookId2 = 'hook-idempotent-test-2';

      // Test idempotency by creating two separate hooks
      const result1 = await storage.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId1,
        eventData: { token: 'test-token-1' },
      });
      expect(result1.hook).toBeDefined();

      const result2 = await storage.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId2,
        eventData: { token: 'test-token-2' },
      });
      expect(result2.hook).toBeDefined();

      // Both hooks should be in the index
      const listResult = await storage.hooks.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(2);
      expect(listResult.data.some((h) => h.hookId === hookId1)).toBe(true);
      expect(listResult.data.some((h) => h.hookId === hookId2)).toBe(true);
    });

    it('should not create duplicate run_started event on replay', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });

      // First run_started
      const result1 = await storage.events.create(run.runId, {
        eventType: 'run_started',
      });
      expect(result1.run?.status).toBe('running');
      expect(result1.run?.startedAt).toBeInstanceOf(Date);
      const originalStartedAt = result1.run!.startedAt!;

      // Second run_started (replay scenario, should be idempotent)
      const result2 = await storage.events.create(run.runId, {
        eventType: 'run_started',
      });
      expect(result2.run?.status).toBe('running');
      // startedAt should be preserved from first call
      expect(result2.run!.startedAt!.getTime()).toBe(originalStartedAt.getTime());

      // Only ONE run_started event should exist in the log
      const eventList = await storage.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      const runStartedEvents = eventList.data.filter((e) => e.eventType === 'run_started');
      expect(runStartedEvents).toHaveLength(1);
    });
  });

  describe('Terminal-state guards', () => {
    async function createCompletedRun() {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: ['done'] },
      });
      return run;
    }

    it('should throw RunExpiredError for run_started on a terminal run', async () => {
      const run = await createCompletedRun();

      await expect(
        storage.events.create(run.runId, { eventType: 'run_started' }),
      ).rejects.toSatisfy((error) => RunExpiredError.is(error));

      // The run must NOT be resurrected to running
      const current = await storage.runs.get(run.runId);
      expect(current.status).toBe('completed');
    });

    it('should throw EntityConflictError for terminal transitions on a terminal run', async () => {
      const run = await createCompletedRun();

      await expect(
        storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: ['again'] },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

      await expect(
        storage.events.create(run.runId, {
          eventType: 'run_failed',
          eventData: { error: 'late failure' },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

      await expect(
        storage.events.create(run.runId, { eventType: 'run_cancelled' }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));
    });

    it('should treat run_cancelled as idempotent on an already-cancelled run', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_cancelled' });

      const result = await storage.events.create(run.runId, { eventType: 'run_cancelled' });
      expect(result.run?.status).toBe('cancelled');
    });

    it('should reject step_created and hook_created on a terminal run', async () => {
      const run = await createCompletedRun();

      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: 'late-step',
          eventData: { stepName: 'late', input: [] },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

      await expect(
        storage.events.create(run.runId, {
          eventType: 'hook_created',
          correlationId: 'late-hook',
          eventData: { token: 'late-token' },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));
    });

    const terminalStepEventTypes: Array<
      [string, 'step_started' | 'step_completed' | 'step_failed']
    > = [
      ['step_started', 'step_started'],
      ['step_completed', 'step_completed'],
      ['step_failed', 'step_failed'],
    ];

    it.each(terminalStepEventTypes)(
      'should reject %s on a terminal step',
      async (_label, eventType) => {
        const run = await createRun({
          deploymentId: 'deployment-123',
          workflowName: 'test-workflow',
          input: [],
        });
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: 'step-1',
          eventData: { stepName: 'test-step', input: [] },
        });
        await storage.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: 'step-1',
        });
        await storage.events.create(run.runId, {
          eventType: 'step_completed',
          correlationId: 'step-1',
          eventData: { result: ['ok'] },
        });

        await expect(
          storage.events.create(
            run.runId,
            // `eventType` arrives from test.each as the union of all terminal
            // step events, so no single eventData shape narrows against it.
            // The payload is deliberately a superset: the conflict is detected
            // on step state, before payload validation.
            asEventRequest({
              eventType,
              correlationId: 'step-1',
              eventData: { result: [], error: 'x', stepName: 'test-step', input: [] },
            }),
          ),
        ).rejects.toSatisfy((error) => EntityConflictError.is(error));

        // Step state is untouched
        const step = await storage.steps.get(run.runId, 'step-1');
        expect(step.status).toBe('completed');
        expect(step.output).toEqual(['ok']);
      },
    );

    it('should throw TooEarlyError for step_started before retryAfter', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-1',
        eventData: { stepName: 'test-step', input: [] },
      });
      await storage.events.create(run.runId, {
        eventType: 'step_started',
        correlationId: 'step-1',
      });
      await storage.events.create(run.runId, {
        eventType: 'step_retrying',
        correlationId: 'step-1',
        eventData: {
          error: 'transient',
          retryAfter: new Date(Date.now() + 60_000),
        },
      });

      let caught: unknown;
      try {
        await storage.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: 'step-1',
        });
      } catch (error) {
        caught = error;
      }
      expect(TooEarlyError.is(caught)).toBe(true);
    });

    it('should throw WorkflowRunNotFoundError for events on a missing run', async () => {
      await expect(
        storage.events.create('wrun_missing', { eventType: 'run_started' }),
      ).rejects.toSatisfy((error) => WorkflowRunNotFoundError.is(error));

      await expect(
        storage.events.create('wrun_missing', {
          eventType: 'run_completed',
          eventData: { output: [] },
        }),
      ).rejects.toSatisfy((error) => WorkflowRunNotFoundError.is(error));
    });
  });

  describe('run_failed error mapping', () => {
    it('should store the error verbatim and errorCode on the run', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });

      const result = await storage.events.create(run.runId, {
        eventType: 'run_failed',
        eventData: {
          error: 'plain string failure',
          errorCode: 'MAX_DELIVERIES_EXCEEDED',
        },
      });

      expect(result.run?.status).toBe('failed');
      expect(result.run?.error).toBe('plain string failure');
      expect(result.run?.errorCode).toBe('MAX_DELIVERIES_EXCEEDED');
    });

    it('should store the error verbatim on step_failed', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-1',
        eventData: { stepName: 'test-step', input: [] },
      });

      const result = await storage.events.create(run.runId, {
        eventType: 'step_failed',
        correlationId: 'step-1',
        eventData: { error: { message: 'step failure', stack: 'at somewhere' } },
      });

      expect(result.step?.error).toEqual({ message: 'step failure', stack: 'at somewhere' });
    });
  });

  describe('Hook semantics', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    it('should resolve hooks by token and by hookId', async () => {
      await storage.events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'hook-1',
        eventData: { token: 'token-1', metadata: { kind: 'test' } },
      });

      const byToken = await storage.hooks.getByToken('token-1');
      expect(byToken.hookId).toBe('hook-1');
      expect(byToken.runId).toBe(testRunId);

      const byId = await storage.hooks.get('hook-1');
      expect(byId.token).toBe('token-1');
    });

    it('should reject an exact duplicate hook_created with EntityConflictError', async () => {
      await storage.events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'hook-1',
        eventData: { token: 'token-1' },
      });

      await expect(
        storage.events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-1',
          eventData: { token: 'token-1' },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));

      // The original hook still resolves to the original run
      const hook = await storage.hooks.getByToken('token-1');
      expect(hook.runId).toBe(testRunId);

      // Exactly one hook_created row and no self hook_conflict: a second
      // creation event would poison replay with ReplayDivergenceError.
      const eventList = await storage.events.list({ runId: testRunId, pagination: {} });
      expect(
        eventList.data.filter(
          (e) => e.eventType === 'hook_created' && e.correlationId === 'hook-1',
        ),
      ).toHaveLength(1);
      expect(eventList.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
    });

    it('should record hook_conflict with conflictingRunId when another run holds the token', async () => {
      await storage.events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'hook-1',
        eventData: { token: 'shared-token' },
      });

      const otherRun = await createRun({
        deploymentId: 'deployment-456',
        workflowName: 'other-workflow',
        input: [],
      });

      const result = await storage.events.create(otherRun.runId, {
        eventType: 'hook_created',
        correlationId: 'other-hook',
        eventData: { token: 'shared-token' },
      });

      // No hook entity for the thief; a hook_conflict event instead
      expect(result.hook).toBeUndefined();
      expect(expectEventType(result.event, 'hook_conflict').eventData).toMatchObject({
        token: 'shared-token',
        conflictingRunId: testRunId,
      });

      // Token still routes to the legitimate holder
      const hook = await storage.hooks.getByToken('shared-token');
      expect(hook.runId).toBe(testRunId);
    });

    it('should release the token on hook_disposed', async () => {
      await storage.events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'hook-1',
        eventData: { token: 'token-1' },
      });

      await storage.events.create(testRunId, {
        eventType: 'hook_disposed',
        correlationId: 'hook-1',
      });

      await expect(storage.hooks.getByToken('token-1')).rejects.toSatisfy((error) =>
        HookNotFoundError.is(error),
      );
      await expect(storage.hooks.get('hook-1')).rejects.toSatisfy((error) =>
        HookNotFoundError.is(error),
      );

      // Disposed hooks are no longer listed for the run
      const hooks = await storage.hooks.list({ runId: testRunId });
      expect(hooks.data).toHaveLength(0);
    });

    it('should throw HookNotFoundError when disposing a missing hook', async () => {
      await expect(
        storage.events.create(testRunId, {
          eventType: 'hook_disposed',
          correlationId: 'missing-hook',
        }),
      ).rejects.toSatisfy((error) => HookNotFoundError.is(error));
    });

    it('should release hook tokens when the run reaches a terminal state', async () => {
      await storage.events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'hook-1',
        eventData: { token: 'token-terminal' },
      });
      await storage.events.create(testRunId, { eventType: 'run_started' });
      await storage.events.create(testRunId, {
        eventType: 'run_completed',
        eventData: { output: [] },
      });

      // Token no longer resolves; payload deliveries cannot reach dead runs
      await expect(storage.hooks.getByToken('token-terminal')).rejects.toSatisfy((error) =>
        HookNotFoundError.is(error),
      );
    });
  });

  describe('Resilient start (run_started bootstrap)', () => {
    it('should bootstrap the run from run_started eventData when run_created never landed', async () => {
      const runId = 'wrun_bootstrap_test';

      const result = await storage.events.create(runId, {
        eventType: 'run_started',
        eventData: {
          deploymentId: 'deployment-123',
          workflowName: 'bootstrap-workflow',
          input: ['boot-input'],
        },
      });

      // The bootstrap must return the run entity, already running
      expect(result.run).toBeDefined();
      expect(result.run!.runId).toBe(runId);
      expect(result.run!.status).toBe('running');
      expect(result.run!.input).toEqual(['boot-input']);

      // A synthetic run_created event precedes run_started in the log
      const events = await storage.events.list({
        runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(events.data.map((e) => e.eventType)).toEqual(['run_created', 'run_started']);

      // The run is indexed for list operations
      const listed = await storage.runs.list({ workflowName: 'bootstrap-workflow' });
      expect(listed.data.some((r) => r.runId === runId)).toBe(true);
    });

    it('should preload events on run_started', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });

      const result = await storage.events.create(run.runId, { eventType: 'run_started' });
      expect(result.events).toBeDefined();
      expect(result.events!.map((e) => e.eventType)).toEqual(['run_created', 'run_started']);
    });
  });

  describe('Pagination', () => {
    it('should paginate events by monotonic eventId without dropping entries', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });

      for (let i = 0; i < 7; i++) {
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `step-${i}`,
          eventData: { stepName: `step-${i}`, input: [] },
        });
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      for (;;) {
        const page = await storage.events.list({
          runId: run.runId,
          pagination: { limit: 3, cursor, sortOrder: 'asc' },
        });
        seen.push(...page.data.map((e) => e.eventId));
        pages++;
        if (!page.hasMore) break;
        cursor = page.cursor ?? undefined;
      }

      // run_created + 7 step_created = 8 events over 3 pages, none dropped
      expect(pages).toBe(3);
      expect(seen).toHaveLength(8);
      expect(new Set(seen).size).toBe(8);
      expect([...seen].sort()).toEqual(seen);
    });

    it('should paginate events in descending order', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      for (let i = 0; i < 4; i++) {
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `step-${i}`,
          eventData: { stepName: `step-${i}`, input: [] },
        });
      }

      const page1 = await storage.events.list({
        runId: run.runId,
        pagination: { limit: 3, sortOrder: 'desc' },
      });
      expect(page1.data).toHaveLength(3);
      expect(page1.hasMore).toBe(true);

      const page2 = await storage.events.list({
        runId: run.runId,
        pagination: { limit: 3, sortOrder: 'desc', cursor: page1.cursor ?? undefined },
      });
      expect(page2.data).toHaveLength(2);
      expect(page2.hasMore).toBe(false);

      const all = [...page1.data, ...page2.data].map((e) => e.eventId);
      expect(new Set(all).size).toBe(5);
      expect([...all].sort().reverse()).toEqual(all);
    });

    it('should paginate steps with limit and cursor', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      for (let i = 0; i < 5; i++) {
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `step-${i}`,
          eventData: { stepName: `step-${i}`, input: [] },
        });
      }

      const page1 = await storage.steps.list({ runId: run.runId, pagination: { limit: 2 } });
      expect(page1.data).toHaveLength(2);
      expect(page1.hasMore).toBe(true);

      const page2 = await storage.steps.list({
        runId: run.runId,
        pagination: { limit: 2, cursor: page1.cursor ?? undefined },
      });
      const page3 = await storage.steps.list({
        runId: run.runId,
        pagination: { limit: 2, cursor: page2.cursor ?? undefined },
      });

      const all = [...page1.data, ...page2.data, ...page3.data].map((s) => s.stepId);
      expect(all).toHaveLength(5);
      expect(new Set(all).size).toBe(5);
    });

    it('should paginate runs.list without dropping a run at page boundaries', async () => {
      for (let i = 0; i < 7; i++) {
        await createRun({
          deploymentId: `deployment-${i}`,
          workflowName: 'paged-workflow',
          input: [],
        });
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await storage.runs.list({
          workflowName: 'paged-workflow',
          pagination: { limit: 3, cursor },
        });
        seen.push(...page.data.map((r) => r.runId));
        if (!page.hasMore) break;
        cursor = page.cursor ?? undefined;
      }

      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
    });
  });

  describe('Slot-numbered event ids', () => {
    it('numbers events by position, dense from 1', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'slot-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });
      for (let i = 0; i < 3; i++) {
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `step-${i}`,
          eventData: { stepName: `step-${i}`, input: [] },
        });
      }

      const events = await storage.events.list({ runId: run.runId, pagination: {} });
      const slots = events.data.map((e) => eventIdToSlot(e.eventId));
      expect(slots).toEqual([1, 2, 3, 4, 5]);
      expect(events.data[0].eventId).toBe(slotToEventId(1));
    });

    it('rejected writes leave no hole in the log', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'no-hole-workflow',
        input: [],
      });
      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: 'nonexistent-step',
        }),
      ).rejects.toMatchObject({ status: 404 });

      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-1',
        eventData: { stepName: 'x', input: [] },
      });
      const events = await storage.events.list({ runId: run.runId, pagination: {} });
      expect(events.data.map((e) => eventIdToSlot(e.eventId))).toEqual([1, 2]);
    });
  });

  describe('Bump-and-report', () => {
    it('commits a stale-count write at the next free slot and reports the skipped span', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'bump-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });
      // Log now holds slots 1..2. A concurrent writer appends slot 3.
      const interloper = await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-a',
        eventData: { stepName: 'a', input: [] },
      });

      // This writer replayed from a 2-event log, so it asks for slot 3.
      const result = await storage.events.create(
        run.runId,
        {
          eventType: 'step_created',
          correlationId: 'step-b',
          eventData: { stepName: 'b', input: [] },
        },
        { eventCount: 2 },
      );

      expect(eventIdToSlot(result.event!.eventId)).toBe(4);
      expect(result.events?.map((e) => e.eventId)).toEqual([interloper.event!.eventId]);
      expect(result.cursor).toBeNull();
      expect(result.hasMore).toBe(false);
    });

    it('reports nothing when the write lands on the asked-for slot', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'bump-clean-workflow',
        input: [],
      });
      const result = await storage.events.create(
        run.runId,
        {
          eventType: 'step_created',
          correlationId: 'step-a',
          eventData: { stepName: 'a', input: [] },
        },
        { eventCount: 1 },
      );
      expect(eventIdToSlot(result.event!.eventId)).toBe(2);
      expect(result.events).toBeUndefined();
    });

    it('accepts a create carrying no eventCount', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'no-count-workflow',
        input: [],
      });
      const result = await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-a',
        eventData: { stepName: 'a', input: [] },
      });
      expect(result.event).toBeDefined();
      expect(result.events).toBeUndefined();
    });

    it('serializes a concurrent fan-out onto dense slots without rejecting any write', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'fanout-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });

      // Five writers race from the same 2-event snapshot for slot 3.
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          storage.events.create(
            run.runId,
            {
              eventType: 'step_created',
              correlationId: `fan-step-${i}`,
              eventData: { stepName: `fan-${i}`, input: [] },
            },
            { eventCount: 2 },
          ),
        ),
      );

      const slots = results
        .map((r) => eventIdToSlot(r.event!.eventId))
        .sort((a, b) => (a ?? 0) - (b ?? 0));
      expect(slots).toEqual([3, 4, 5, 6, 7]);

      // Every bumped writer is told exactly the events it had not seen.
      for (const result of results) {
        const slot = eventIdToSlot(result.event!.eventId)!;
        if (slot === 3) {
          expect(result.events).toBeUndefined();
        } else {
          expect(result.events?.map((e) => eventIdToSlot(e.eventId))).toEqual(
            Array.from({ length: slot - 3 }, (_, i) => i + 3),
          );
          expect(result.cursor).toBeNull();
          expect(result.hasMore).toBe(false);
        }
      }

      const events = await storage.events.list({ runId: run.runId, pagination: {} });
      expect(events.data.map((e) => eventIdToSlot(e.eventId))).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });
  });

  describe('run index crash repair', () => {
    it('repairs a lost index write when a reader opens the run', async () => {
      const env = createMockEnv();
      const storage = createStorage({ env, deploymentId: 'fault-test' });
      const put = env.WORKFLOW_INDEX.put.bind(env.WORKFLOW_INDEX);
      env.WORKFLOW_INDEX.put = async () => {
        throw new Error('lost write');
      };
      await expect(
        storage.events.create('reader-repair', {
          eventType: 'run_created',
          eventData: { deploymentId: 'fault-test', workflowName: 'reader-repair', input: [] },
        }),
      ).rejects.toThrow('lost write');
      env.WORKFLOW_INDEX.put = put;
      expect((await storage.runs.get('reader-repair')).status).toBe('pending');
      expect((await storage.runs.list({ workflowName: 'reader-repair' })).data).toHaveLength(1);
    });

    it('re-indexes a committed run on run_started after the KV index write was lost', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'repair-workflow',
        input: [],
      });
      const key = `run:repair-workflow:${run.runId}`;

      // Simulate the crash window: DO commit landed, KV put did not.
      await mockEnv.WORKFLOW_INDEX.delete(key);
      const missing = await storage.runs.list({ workflowName: 'repair-workflow' });
      expect(missing.data.map((r) => r.runId)).not.toContain(run.runId);

      // The next touch every run makes: run_started repairs the index.
      await storage.events.create(run.runId, { eventType: 'run_started' });

      expect(await mockEnv.WORKFLOW_INDEX.get(key)).not.toBeNull();
      const listed = await storage.runs.list({ workflowName: 'repair-workflow' });
      expect(listed.data.map((r) => r.runId)).toContain(run.runId);
    });

    it('re-indexes on a duplicate run_created retry before rejecting it', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'repair-retry-workflow',
        input: [],
      });
      const key = `run:repair-retry-workflow:${run.runId}`;
      await mockEnv.WORKFLOW_INDEX.delete(key);

      // The caller's retry of the crashed create still rejects as a
      // duplicate, but completes the partial index write first.
      await expect(
        storage.events.create(run.runId, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'repair-retry-workflow',
            input: [],
          },
        }),
      ).rejects.toBeInstanceOf(EntityConflictError);

      expect(await mockEnv.WORKFLOW_INDEX.get(key)).not.toBeNull();
      const listed = await storage.runs.list({ workflowName: 'repair-retry-workflow' });
      expect(listed.data.map((r) => r.runId)).toContain(run.runId);
    });
  });

  describe('sinceCursor delta', () => {
    it('returns the events strictly after the cursor alongside the created event', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'delta-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });
      const cursor = slotToEventId(2);
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-a',
        eventData: { stepName: 'a', input: [] },
      });

      const result = await storage.events.create(
        run.runId,
        {
          eventType: 'step_created',
          correlationId: 'step-b',
          eventData: { stepName: 'b', input: [] },
        },
        { sinceCursor: cursor, eventCount: 3 },
      );

      // The delta wins over the skipped-slot report and includes the
      // committed event itself.
      expect(result.events?.map((e) => eventIdToSlot(e.eventId))).toEqual([3, 4]);
      expect(result.hasMore).toBe(false);
    });
  });

  describe('Waits', () => {
    it('creates a wait entity and completes it exactly once', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'wait-workflow',
        input: [],
      });
      const resumeAt = new Date(Date.now() + 60_000);
      const created = await storage.events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: 'wait-1',
        eventData: { resumeAt },
      });
      expect(created.wait).toMatchObject({
        runId: run.runId,
        status: 'waiting',
        resumeAt,
      });

      const completed = await storage.events.create(
        run.runId,
        {
          eventType: 'wait_completed',
          correlationId: 'wait-1',
        },
        { inBand: true, expectedSeqInBand: 1 },
      );
      expect(completed.wait?.status).toBe('completed');
      expect(completed.wait?.completedAt).toBeInstanceOf(Date);

      // A replayed wait_completed must not append a second event.
      await expect(
        storage.events.create(
          run.runId,
          {
            eventType: 'wait_completed',
            correlationId: 'wait-1',
          },
          { inBand: true, expectedSeqInBand: 2 },
        ),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));
    });

    it('rejects wait_completed for a missing wait with 404', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'wait-missing-workflow',
        input: [],
      });
      await expect(
        storage.events.create(
          run.runId,
          {
            eventType: 'wait_completed',
            correlationId: 'wait-missing',
          },
          { inBand: true, expectedSeqInBand: 1 },
        ),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('Attributes', () => {
    it('seeds attributes from run_created and merges attr_set changes', async () => {
      const created = await storage.events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'attr-workflow',
          input: [],
          attributes: { tier: 'gold' },
        },
      });
      expect(created.run!.attributes).toEqual({ tier: 'gold' });
      const runId = created.run!.runId;

      const result = await storage.events.create(runId, {
        eventType: 'attr_set',
        correlationId: 'attr-1',
        eventData: {
          changes: [
            { key: 'tier', value: 'platinum' },
            { key: 'region', value: 'iad' },
          ],
          writer: { type: 'workflow' },
        },
      });
      expect(result.run?.attributes).toEqual({ tier: 'platinum', region: 'iad' });

      // Removal via null, from a step writer (no correlation dedup).
      const removed = await storage.events.create(runId, {
        eventType: 'attr_set',
        eventData: {
          changes: [{ key: 'region', value: null }],
          writer: { type: 'step', stepId: 'step-1', attempt: 1 },
        },
      });
      expect(removed.run?.attributes).toEqual({ tier: 'platinum' });
    });

    it('dedupes a replayed workflow-writer attr_set by correlationId', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'attr-dedup-workflow',
        input: [],
      });
      const request = {
        eventType: 'attr_set' as const,
        correlationId: 'attr-dup',
        eventData: {
          changes: [{ key: 'k', value: 'v' }],
          writer: { type: 'workflow' as const },
        },
      };
      await storage.events.create(run.runId, request);
      await expect(storage.events.create(run.runId, request)).rejects.toSatisfy((error) =>
        EntityConflictError.is(error),
      );

      const events = await storage.events.list({ runId: run.runId, pagination: {} });
      expect(events.data.filter((e) => e.eventType === 'attr_set')).toHaveLength(1);
    });

    it('rejects reserved keys unless allowReservedAttributes is set', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'attr-reserved-workflow',
        input: [],
      });
      await expect(
        storage.events.create(run.runId, {
          eventType: 'attr_set',
          eventData: {
            changes: [{ key: '$rootRunId', value: 'x' }],
            writer: { type: 'workflow' },
          },
        }),
      ).rejects.toSatisfy((error) => error instanceof AttributeValidationError);

      const allowed = await storage.events.create(run.runId, {
        eventType: 'attr_set',
        eventData: {
          changes: [{ key: '$rootRunId', value: 'x' }],
          writer: { type: 'workflow' },
          allowReservedAttributes: true,
        },
      });
      expect(allowed.run?.attributes).toEqual({ $rootRunId: 'x' });
    });

    it('rejects attr_set on a terminal run', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'attr-terminal-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_cancelled' });

      await expect(
        storage.events.create(run.runId, {
          eventType: 'attr_set',
          eventData: { changes: [{ key: 'k', value: 'v' }], writer: { type: 'workflow' } },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));
    });

    it('experimentalSetAttributes merges without appending an event', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'attr-direct-workflow',
        input: [],
      });
      const before = await storage.events.list({ runId: run.runId, pagination: {} });

      const result = await storage.runs.experimentalSetAttributes!(run.runId, [
        { key: 'a', value: '1' },
      ]);
      expect(result.attributes).toEqual({ a: '1' });

      const after = await storage.events.list({ runId: run.runId, pagination: {} });
      expect(after.data).toHaveLength(before.data.length);
      const fetched = await storage.runs.get(run.runId);
      expect(fetched.attributes).toEqual({ a: '1' });
    });

    it('experimentalSetAttributes rejects a missing run', async () => {
      await expect(
        storage.runs.experimentalSetAttributes!('wrun_missing', [{ key: 'a', value: '1' }]),
      ).rejects.toSatisfy((error) => WorkflowRunNotFoundError.is(error));
    });

    it('experimentalSetAttributes refuses a run stamped beyond the supported spec', async () => {
      const created = await storage.events.create(null, {
        eventType: 'run_created',
        specVersion: SPEC_VERSION_MAX_SUPPORTED + 1,
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'future-spec-workflow',
          input: [],
        },
      });
      const runId = created.run!.runId;

      await expect(
        storage.runs.experimentalSetAttributes!(runId, [{ key: 'k', value: 'v' }]),
      ).rejects.toSatisfy((error) => RunNotSupportedError.is(error));

      const fetched = await storage.runs.get(runId);
      expect(fetched.attributes ?? {}).not.toHaveProperty('k');
    });
  });

  describe('Lazy step start', () => {
    it('creates the step from a step_started carrying creation data', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'lazy-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });

      const result = await storage.events.create(run.runId, {
        eventType: 'step_started',
        correlationId: 'lazy-step',
        eventData: { stepName: 'lazy', input: ['x'] },
      });

      expect(result.stepCreated).toBe(true);
      expect(result.step).toMatchObject({ stepId: 'lazy-step', status: 'running', attempt: 1 });

      // A synthetic step_created precedes the step_started in the log.
      const events = await storage.events.list({ runId: run.runId, pagination: {} });
      const types = events.data.map((e) => e.eventType);
      expect(types.indexOf('step_created')).toBe(types.indexOf('step_started') - 1);
    });

    it('rejects the lazy create when the step already exists', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'lazy-conflict-workflow',
        input: [],
      });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'lazy-step',
        eventData: { stepName: 'lazy', input: [] },
      });

      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: 'lazy-step',
          eventData: { stepName: 'lazy', input: [] },
        }),
      ).rejects.toSatisfy((error) => EntityConflictError.is(error));
    });
  });

  describe('Event ceiling (EventResult.maxEvents, world 4.3.1)', () => {
    it('reports the default ceiling on run_started and on its idempotent replay', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'max-events-workflow',
        input: [],
      });

      const started = await storage.events.create(run.runId, { eventType: 'run_started' });
      expect(started.maxEvents).toBe(25_000);

      // The runtime reads maxEvents only from run_started, so the replay path
      // (already-running, no new event) must report it too.
      const replay = await storage.events.create(run.runId, { eventType: 'run_started' });
      expect(replay.event).toBeUndefined();
      expect(replay.maxEvents).toBe(25_000);
    });

    it('does not report a ceiling on non-run_started responses', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'max-events-scope-workflow',
        input: [],
      });
      const created = await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'step-max',
        eventData: { stepName: 'x', input: [] },
      });
      expect(created.maxEvents).toBeUndefined();
    });

    it('honors an explicitly configured ceiling', async () => {
      const configured = createStorage({
        env: mockEnv,
        deploymentId: 'test-deployment',
        maxEventsPerRun: 10,
      });
      const created = await configured.events.create(null, {
        eventType: 'run_created',
        eventData: { deploymentId: 'test-deployment', workflowName: 'capped', input: [] },
      });
      const started = await configured.events.create(created.run!.runId, {
        eventType: 'run_started',
      });
      expect(started.maxEvents).toBe(10);
    });

    it('rejects a non-positive configured ceiling', () => {
      expect(() =>
        createStorage({ env: mockEnv, deploymentId: 'test-deployment', maxEventsPerRun: 0 }),
      ).toThrow(/positive integer/);
    });
  });
});
