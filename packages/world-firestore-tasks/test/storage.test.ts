import { setTimeout } from 'node:timers/promises';
import { Firestore } from '@google-cloud/firestore';
import type { StartedFirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { FirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { RunNotSupportedError } from '@workflow/errors';
import type { Event } from '@workflow/world';
import {
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  SPEC_VERSION_MAX_SUPPORTED,
  slotToEventId,
} from '@workflow/world';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test } from 'vitest';
import { createStorage } from '../src/storage.js';
import { FIRESTORE_EMULATOR_IMAGE } from './emulator-image.js';

describe('Storage (Firestore integration)', () => {
  // Skip these tests on Windows since it relies on a docker container
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedFirestoreEmulatorContainer;
  let firestore: Firestore;
  let storage: ReturnType<typeof createStorage>;

  async function clearFirestoreData() {
    // Clear workflow_runs collection and its subcollections
    const runsSnapshot = await firestore.collection('workflow_runs').get();
    const batch = firestore.batch();

    for (const doc of runsSnapshot.docs) {
      // Delete subcollections first
      const eventsSnapshot = await doc.ref.collection('events').get();
      for (const eventDoc of eventsSnapshot.docs) {
        batch.delete(eventDoc.ref);
      }

      const stepsSnapshot = await doc.ref.collection('steps').get();
      for (const stepDoc of stepsSnapshot.docs) {
        batch.delete(stepDoc.ref);
      }

      const hooksSnapshot = await doc.ref.collection('hooks').get();
      for (const hookDoc of hooksSnapshot.docs) {
        batch.delete(hookDoc.ref);
      }

      const waitsSnapshot = await doc.ref.collection('waits').get();
      for (const waitDoc of waitsSnapshot.docs) {
        batch.delete(waitDoc.ref);
      }

      // Subcollections outlive their parent document in Firestore, so the
      // slot counter and attr_set dedup claims must be cleared explicitly.
      const metaSnapshot = await doc.ref.collection('meta').get();
      for (const metaDoc of metaSnapshot.docs) {
        batch.delete(metaDoc.ref);
      }
      const claimsSnapshot = await doc.ref.collection('attr_claims').get();
      for (const claimDoc of claimsSnapshot.docs) {
        batch.delete(claimDoc.ref);
      }

      // Delete the run document itself
      batch.delete(doc.ref);
    }

    // Clear hooks_by_token collection
    const hooksTokenSnapshot = await firestore.collection('hooks_by_token').get();
    for (const doc of hooksTokenSnapshot.docs) {
      batch.delete(doc.ref);
    }

    await batch.commit();
  }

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

  beforeAll(async () => {
    // Start Firestore emulator container
    container = await new FirestoreEmulatorContainer(FIRESTORE_EMULATOR_IMAGE).start();

    const emulatorHost = container.getEmulatorEndpoint();

    // Initialize Firestore with emulator
    firestore = new Firestore({
      projectId: 'test-project',
      host: emulatorHost,
      ssl: false,
      customHeaders: {
        Authorization: 'Bearer owner',
      },
    });

    // Required for handling discriminated unions with optional fields
    firestore.settings({
      ignoreUndefinedProperties: true,
    });

    storage = createStorage({
      firestore,
      deploymentId: 'test-deployment',
    });
  }, 120_000);

  beforeEach(async () => {
    await clearFirestoreData();
  });

  afterAll(async () => {
    await firestore.terminate();
    if (container) {
      await container.stop();
    }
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
        // Core matches this error by NAME via WorkflowRunNotFoundError.is()
        await expect(storage.runs.get('missing')).rejects.toMatchObject({
          name: 'WorkflowRunNotFoundError',
        });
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
        // The error payload is opaque serialized data and round-trips verbatim.
        expect(updated.error).toEqual({
          message: 'Something went wrong',
          code: 'ERR_001',
        });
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
      it('should list all runs', async () => {
        const run1 = await createRun({
          deploymentId: 'deployment-1',
          workflowName: 'workflow-1',
          input: [],
        });

        // Small delay to ensure different timestamps
        await setTimeout(5);

        const run2 = await createRun({
          deploymentId: 'deployment-2',
          workflowName: 'workflow-2',
          input: [],
        });

        const result = await storage.runs.list({});

        expect(result.data).toHaveLength(2);
        // Should be in descending order (most recent first)
        expect(result.data[0].runId).toBe(run2.runId);
        expect(result.data[1].runId).toBe(run1.runId);
        expect(result.data[0].createdAt.getTime()).toBeGreaterThan(
          result.data[1].createdAt.getTime(),
        );
      });

      it('should filter runs by workflowName', async () => {
        await createRun({
          deploymentId: 'deployment-1',
          workflowName: 'workflow-1',
          input: [],
        });
        const run2 = await createRun({
          deploymentId: 'deployment-2',
          workflowName: 'workflow-2',
          input: [],
        });

        const result = await storage.runs.list({ workflowName: 'workflow-2' });

        expect(result.data).toHaveLength(1);
        expect(result.data[0].runId).toBe(run2.runId);
      });

      it('should filter runs by status', async () => {
        const run1 = await createRun({
          deploymentId: 'deployment-1',
          workflowName: 'workflow-1',
          input: [],
        });

        await storage.events.create(run1.runId, {
          eventType: 'run_started',
        });

        await createRun({
          deploymentId: 'deployment-2',
          workflowName: 'workflow-2',
          input: [],
        });

        const result = await storage.runs.list({ status: 'running' });

        expect(result.data).toHaveLength(1);
        expect(result.data[0].runId).toBe(run1.runId);
        expect(result.data[0].status).toBe('running');
      });

      it('should support pagination', async () => {
        // Create multiple runs
        for (let i = 0; i < 5; i++) {
          await createRun({
            deploymentId: `deployment-${i}`,
            workflowName: `workflow-${i}`,
            input: [],
          });
          // Small delay to ensure different timestamps
          await setTimeout(2);
        }

        const page1 = await storage.runs.list({
          pagination: { limit: 2 },
        });

        expect(page1.data).toHaveLength(2);
        expect(page1.cursor).not.toBeNull();

        const page2 = await storage.runs.list({
          pagination: { limit: 2, cursor: page1.cursor || undefined },
        });

        expect(page2.data).toHaveLength(2);
        expect(page2.data[0].runId).not.toBe(page1.data[0].runId);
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
        // Attempts count starts: step_started bumps 0 -> 1.
        expect(step.attempt).toBe(0);
        expect(step.startedAt).toBeUndefined();
        expect(step.completedAt).toBeUndefined();
        expect(step.createdAt).toBeInstanceOf(Date);
        expect(step.updatedAt).toBeInstanceOf(Date);
      });
    });

    describe('get', () => {
      it('should retrieve a step with runId and stepId', async () => {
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
      it('should update step status to running via step_started event', async () => {
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'step-123',
          eventData: {
            stepName: 'test-step',
            input: ['input1'],
          },
        });

        const result = await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'step-123',
        });

        const updated = result.step!;
        expect(updated.status).toBe('running');
        expect(updated.attempt).toBe(1);
        expect(updated.startedAt).toBeInstanceOf(Date);
      });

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

      it('should update step status to failed via step_failed event', async () => {
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'step-123',
          eventData: {
            stepName: 'test-step',
            input: ['input1'],
          },
        });

        const result = await storage.events.create(testRunId, {
          eventType: 'step_failed',
          correlationId: 'step-123',
          eventData: {
            error: {
              message: 'Step failed',
              code: 'STEP_ERR',
            },
          },
        });

        const updated = result.step!;
        expect(updated.status).toBe('failed');
        // The error payload is opaque serialized data and round-trips verbatim.
        expect(updated.error).toEqual({ message: 'Step failed', code: 'STEP_ERR' });
        expect(updated.completedAt).toBeInstanceOf(Date);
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

        await setTimeout(5);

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
        // Should be in descending order
        expect(result.data[0].stepId).toBe('step-2');
        expect(result.data[1].stepId).toBe('step-1');
        expect(result.data[0].createdAt.getTime()).toBeGreaterThanOrEqual(
          result.data[1].createdAt.getTime(),
        );
      });

      it('should support pagination', async () => {
        // Create multiple steps
        for (let i = 0; i < 5; i++) {
          await storage.events.create(testRunId, {
            eventType: 'step_created',
            correlationId: `step-${i}`,
            eventData: {
              stepName: `step-name-${i}`,
              input: [],
            },
          });
          await setTimeout(2);
        }

        const page1 = await storage.steps.list({
          runId: testRunId,
          pagination: { limit: 2 },
        });

        expect(page1.data).toHaveLength(2);
        expect(page1.cursor).not.toBeNull();

        const page2 = await storage.steps.list({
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
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    describe('create', () => {
      it('should create a new event', async () => {
        // Create step first so step_started can update it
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
        // Create step first so step_failed can update it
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
      it('should list all events for a run in ascending order', async () => {
        await storage.events.create(testRunId, {
          eventType: 'run_started',
        });

        await setTimeout(5);

        // Create step first so step_started can update it
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'corr-step-1',
          eventData: { stepName: 'test-step', input: [] },
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'corr-step-1',
        });

        const result = await storage.events.list({
          runId: testRunId,
          pagination: { sortOrder: 'asc' },
        });

        // run_created + run_started + step_created + step_started = 4 events
        expect(result.data.length).toBeGreaterThanOrEqual(3);
      });

      it('should support pagination', async () => {
        // Create steps first, then create completed events
        for (let i = 0; i < 5; i++) {
          await storage.events.create(testRunId, {
            eventType: 'step_created',
            correlationId: `corr_${i}`,
            eventData: { stepName: `step-${i}`, input: [] },
          });
          await setTimeout(2);
        }
        for (let i = 0; i < 5; i++) {
          await storage.events.create(testRunId, {
            eventType: 'step_completed',
            correlationId: `corr_${i}`,
            eventData: { result: i },
          });
          await setTimeout(2);
        }

        const page1 = await storage.events.list({
          runId: testRunId,
          pagination: { limit: 2 },
        });

        expect(page1.data).toHaveLength(2);
        expect(page1.cursor).not.toBeNull();

        const page2 = await storage.events.list({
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

        // Create step first
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId,
          eventData: { stepName: 'test-step', input: [] },
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId,
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'step_completed',
          correlationId,
          eventData: { result: 'success' },
        });

        // Create different step with different correlation IDs (should be filtered out)
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'different-step',
          eventData: { stepName: 'other-step', input: [] },
        });

        const result = await storage.events.listByCorrelationId({
          correlationId,
          runId: testRunId,
          pagination: {},
        });

        // step_created + step_started + step_completed = 3
        expect(result.data).toHaveLength(3);
        expect(result.data[0].correlationId).toBe(correlationId);
        expect(result.data[1].correlationId).toBe(correlationId);
        expect(result.data[2].correlationId).toBe(correlationId);
      });

      it('should return empty list for non-existent correlation ID', async () => {
        // Create step first
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: 'existing-step',
          eventData: { stepName: 'test-step', input: [] },
        });

        await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId: 'existing-step',
        });

        const result = await storage.events.listByCorrelationId({
          correlationId: 'non-existent-correlation-id',
          runId: testRunId,
          pagination: {},
        });

        expect(result.data).toHaveLength(0);
        expect(result.hasMore).toBe(false);
        expect(result.cursor).toBeNull();
      });

      it('should support pagination', async () => {
        const correlationId = 'step_paginated';

        // Create step first
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId,
          eventData: { stepName: 'test-step', input: [] },
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId,
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'step_retrying',
          correlationId,
          eventData: { error: 'retry', retryAfter: new Date() },
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'step_completed',
          correlationId,
          eventData: { result: 'success' },
        });

        const page1 = await storage.events.listByCorrelationId({
          correlationId,
          runId: testRunId,
          pagination: { limit: 2 },
        });

        expect(page1.data).toHaveLength(2);
        expect(page1.hasMore).toBe(true);

        const page2 = await storage.events.listByCorrelationId({
          correlationId,
          runId: testRunId,
          pagination: { limit: 2, cursor: page1.cursor || undefined },
        });

        expect(page2.data).toHaveLength(2);
        expect(page2.hasMore).toBe(false);
      });

      it('should support descending order', async () => {
        const correlationId = 'step-desc-order';

        // Create step first
        await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId,
          eventData: { stepName: 'test-step', input: [] },
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'step_started',
          correlationId,
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'step_completed',
          correlationId,
          eventData: { result: 'success' },
        });

        const result = await storage.events.listByCorrelationId({
          correlationId,
          runId: testRunId,
          pagination: { sortOrder: 'desc' },
        });

        // step_created + step_started + step_completed = 3
        expect(result.data).toHaveLength(3);
        expect(result.data[0].createdAt.getTime()).toBeGreaterThanOrEqual(
          result.data[1].createdAt.getTime(),
        );
      });

      const sharedCorrelationId = 'hook-shared-correlation';

      // A hook is addressable from any run, so two runs can emit events under
      // one correlation id, and per-run slot numbering means both runs hold
      // identical eventIds. Seed three apiece so a scoped lookup has
      // cross-run traffic to exclude.
      async function seedInterleavedRuns() {
        const runA = await createRun({
          deploymentId: 'deployment-a',
          workflowName: 'scoping-workflow-a',
          input: [],
        });
        const runB = await createRun({
          deploymentId: 'deployment-b',
          workflowName: 'scoping-workflow-b',
          input: [],
        });

        const a1 = await storage.events.create(runA.runId, {
          eventType: 'hook_created',
          correlationId: sharedCorrelationId,
          eventData: { token: 'token-shared-correlation' },
        });
        const b1 = await storage.events.create(runB.runId, {
          eventType: 'hook_received',
          correlationId: sharedCorrelationId,
          eventData: { payload: { request: 1 } },
        });
        await setTimeout(5);
        const a2 = await storage.events.create(runA.runId, {
          eventType: 'hook_received',
          correlationId: sharedCorrelationId,
          eventData: { payload: { request: 2 } },
        });
        const b2 = await storage.events.create(runB.runId, {
          eventType: 'hook_received',
          correlationId: sharedCorrelationId,
          eventData: { payload: { request: 3 } },
        });
        await setTimeout(5);
        const a3 = await storage.events.create(runA.runId, {
          eventType: 'hook_received',
          correlationId: sharedCorrelationId,
          eventData: { payload: { request: 4 } },
        });
        const b3 = await storage.events.create(runB.runId, {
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

        const result = await storage.events.listByCorrelationId({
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

        const result = await storage.events.listByCorrelationId({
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

        const page1 = await storage.events.listByCorrelationId({
          correlationId: sharedCorrelationId,
          runId: seeded.runA,
          pagination: { limit: 2 },
        });

        expect(page1.data.map((e) => e.eventId)).toEqual([seeded.a[0], seeded.a[1]]);
        expect(page1.hasMore).toBe(true);
        expect(page1.cursor).toBe(seeded.a[1]);

        const page2 = await storage.events.listByCorrelationId({
          correlationId: sharedCorrelationId,
          runId: seeded.runA,
          pagination: { limit: 2, cursor: page1.cursor ?? undefined },
        });

        expect(page2.data.map((e) => e.eventId)).toEqual([seeded.a[2]]);
        expect(page2.hasMore).toBe(false);
      });
    });

    describe('resolveData', () => {
      const resolveCorrelationId = 'resolve-data-step';

      // step_created is one of the ref-bearing event types: `input` is a ref
      // field, `stepName` is display metadata the dashboard renders. It is the
      // cheapest probe for whether a reader strips refs without losing metadata.
      async function seedEventWithData() {
        const created = await storage.events.create(testRunId, {
          eventType: 'step_created',
          correlationId: resolveCorrelationId,
          eventData: { stepName: 'resolve-data-step', input: [] },
        });
        return created.event!.eventId;
      }

      /** Narrow an event to step_created so its eventData is typed. */
      function expectStepCreated(event: Event | undefined) {
        if (event?.eventType !== 'step_created') {
          throw new Error(`expected step_created, received ${event?.eventType ?? 'undefined'}`);
        }
        return event;
      }

      describe('create', () => {
        it("should strip only the input ref from the returned event when resolveData is 'none'", async () => {
          const result = await storage.events.create(
            testRunId,
            {
              eventType: 'step_created',
              correlationId: 'resolve-data-create-none',
              eventData: { stepName: 'resolve-data-create-none', input: [] },
            },
            { resolveData: 'none' },
          );

          expect(result.event).toBeDefined();
          const eventData = expectStepCreated(result.event).eventData;
          expect('input' in eventData).toBe(false);
          expect(eventData.stepName).toBe('resolve-data-create-none');
          expect(result.step).toBeDefined();
        });

        it('should return eventData by default', async () => {
          const result = await storage.events.create(testRunId, {
            eventType: 'step_created',
            correlationId: 'resolve-data-create-default',
            eventData: { stepName: 'resolve-data-create-default', input: [] },
          });

          const eventData = expectStepCreated(result.event).eventData;
          expect(eventData.stepName).toBe('resolve-data-create-default');
          expect(eventData.input).toEqual([]);
        });

        it("should strip refs from run_started preloaded events when resolveData is 'none'", async () => {
          const seededId = await seedEventWithData();

          const result = await storage.events.create(
            testRunId,
            { eventType: 'run_started' },
            { resolveData: 'none' },
          );

          expect(result.events?.length).toBeGreaterThan(0);
          const eventData = expectStepCreated(
            result.events?.find((event) => event.eventId === seededId),
          ).eventData;
          expect('input' in eventData).toBe(false);
          expect(eventData.stepName).toBe('resolve-data-step');
        });

        it('should return eventData on run_started preloaded events by default', async () => {
          const seededId = await seedEventWithData();

          const result = await storage.events.create(testRunId, { eventType: 'run_started' });

          const eventData = expectStepCreated(
            result.events?.find((event) => event.eventId === seededId),
          ).eventData;
          expect(eventData.input).toEqual([]);
        });

        it("should leave event types without ref fields untouched when resolveData is 'none'", async () => {
          await seedEventWithData();

          // step_started is absent from the ref-field map, so 'none' is a no-op
          // and every eventData key must survive the round trip.
          const result = await storage.events.create(
            testRunId,
            {
              eventType: 'step_started',
              correlationId: resolveCorrelationId,
              eventData: { stepName: 'resolve-data-step', attempt: 1 },
            },
            { resolveData: 'none' },
          );

          expect(result.event?.eventType).toBe('step_started');
          expect(
            result.event && 'eventData' in result.event ? result.event.eventData : undefined,
          ).toEqual({ stepName: 'resolve-data-step', attempt: 1 });
        });
      });

      describe('get', () => {
        it("should strip only the input ref when resolveData is 'none'", async () => {
          const eventId = await seedEventWithData();

          const event = await storage.events.get(testRunId, eventId, {
            resolveData: 'none',
          });

          expect(event.eventId).toBe(eventId);
          const eventData = expectStepCreated(event).eventData;
          expect('input' in eventData).toBe(false);
          expect(eventData.stepName).toBe('resolve-data-step');
        });

        it('should return eventData by default', async () => {
          const eventId = await seedEventWithData();

          const event = await storage.events.get(testRunId, eventId);

          const eventData = expectStepCreated(event).eventData;
          expect(eventData.stepName).toBe('resolve-data-step');
          expect(eventData.input).toEqual([]);
        });
      });

      describe('list', () => {
        it("should strip refs from every event when resolveData is 'none'", async () => {
          const seededId = await seedEventWithData();

          const result = await storage.events.list({
            runId: testRunId,
            resolveData: 'none',
          });

          expect(result.data.length).toBeGreaterThan(0);
          const eventData = expectStepCreated(
            result.data.find((event) => event.eventId === seededId),
          ).eventData;
          expect('input' in eventData).toBe(false);
          expect(eventData.stepName).toBe('resolve-data-step');
        });

        it('should return eventData by default', async () => {
          const seededId = await seedEventWithData();

          const result = await storage.events.list({ runId: testRunId });

          const eventData = expectStepCreated(
            result.data.find((event) => event.eventId === seededId),
          ).eventData;
          expect(eventData.input).toEqual([]);
        });
      });

      describe('listByCorrelationId', () => {
        it("should strip refs from every event when resolveData is 'none'", async () => {
          const seededId = await seedEventWithData();

          const result = await storage.events.listByCorrelationId({
            correlationId: resolveCorrelationId,
            runId: testRunId,
            resolveData: 'none',
          });

          expect(result.data.length).toBeGreaterThan(0);
          const eventData = expectStepCreated(
            result.data.find((event) => event.eventId === seededId),
          ).eventData;
          expect('input' in eventData).toBe(false);
          expect(eventData.stepName).toBe('resolve-data-step');
        });

        it('should return eventData by default', async () => {
          const seededId = await seedEventWithData();

          const result = await storage.events.listByCorrelationId({
            correlationId: resolveCorrelationId,
            runId: testRunId,
          });

          const eventData = expectStepCreated(
            result.data.find((event) => event.eventId === seededId),
          ).eventData;
          expect(eventData.input).toEqual([]);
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

    describe('getByToken', () => {
      it('should retrieve a hook by token', async () => {
        await storage.events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-123',
          eventData: {
            token: 'token-xyz',
          },
        });

        const hook = await storage.hooks.getByToken('token-xyz');

        expect(hook.hookId).toBe('hook-123');
        expect(hook.token).toBe('token-xyz');
        expect(hook.runId).toBe(testRunId);
      });

      it('should throw HookNotFoundError for non-existent token', async () => {
        // Core's resume-or-start pattern matches this error by NAME via
        // HookNotFoundError.is()
        await expect(storage.hooks.getByToken('missing-token')).rejects.toMatchObject({
          name: 'HookNotFoundError',
        });
      });
    });

    describe('list', () => {
      it('should list all hooks for a run', async () => {
        await storage.events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-1',
          eventData: { token: 'token-1' },
        });

        await setTimeout(5);

        await storage.events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-2',
          eventData: { token: 'token-2' },
        });

        const result = await storage.hooks.list({
          runId: testRunId,
        });

        expect(result.data).toHaveLength(2);
        // Should be in descending order
        expect(result.data[0].hookId).toBe('hook-2');
        expect(result.data[1].hookId).toBe('hook-1');
      });

      it('should support pagination', async () => {
        for (let i = 0; i < 5; i++) {
          await storage.events.create(testRunId, {
            eventType: 'hook_created',
            correlationId: `hook-${i}`,
            eventData: { token: `token-${i}` },
          });
          await setTimeout(2);
        }

        const page1 = await storage.hooks.list({
          runId: testRunId,
          pagination: { limit: 2 },
        });

        expect(page1.data).toHaveLength(2);
        expect(page1.cursor).not.toBeNull();

        const page2 = await storage.hooks.list({
          runId: testRunId,
          pagination: { limit: 2, cursor: page1.cursor || undefined },
        });

        expect(page2.data).toHaveLength(2);
        expect(page2.data[0].hookId).not.toBe(page1.data[0].hookId);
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

      // Duplicate step_created event (replay scenario): the runtime's
      // concurrent-replay catch path swallows EntityConflictError. Appending
      // a second step_created event would diverge replay.
      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: stepId,
          eventData: { stepName: 'test-step', input: ['input1'] },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      // Verify only one step and one step_created event exist
      const listResult = await storage.steps.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(1);
      expect(listResult.data[0].stepId).toBe(stepId);

      const events = await storage.events.list({ runId: run.runId, pagination: {} });
      const stepCreatedEvents = events.data.filter((e) => e.eventType === 'step_created');
      expect(stepCreatedEvents).toHaveLength(1);
    });

    it('should reject duplicate run_created events with EntityConflictError', async () => {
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

      // Duplicate run_created event: core start() treats
      // EntityConflictError as "run already exists" and returns safely.
      await expect(
        storage.events.create(runId, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'test-workflow-idempotent',
            input: [],
          },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      const listResult = await storage.runs.list({ workflowName: 'test-workflow-idempotent' });
      expect(listResult.data.some((r) => r.runId === runId)).toBe(true);

      const events = await storage.events.list({ runId, pagination: {} });
      const runCreatedEvents = events.data.filter((e) => e.eventType === 'run_created');
      expect(runCreatedEvents).toHaveLength(1);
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

  describe('Terminal-run guards', () => {
    async function createCancelledRun() {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_cancelled' });
      return run;
    }

    it('should reject step_created on a terminal run', async () => {
      const run = await createCancelledRun();
      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: 'late-step',
          eventData: { stepName: 'late', input: [] },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });

    it('should reject hook_created on a terminal run (token must not leak)', async () => {
      const run = await createCancelledRun();
      await expect(
        storage.events.create(run.runId, {
          eventType: 'hook_created',
          correlationId: 'late-hook',
          eventData: { token: 'late-token' },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      // The token index must not contain an orphaned entry
      await expect(storage.hooks.getByToken('late-token')).rejects.toMatchObject({
        name: 'HookNotFoundError',
      });
    });

    it('should reject step_started on a non-running step of a terminal run with RunExpiredError', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'pending-step',
        eventData: { stepName: 'pending', input: [] },
      });
      await storage.events.create(run.runId, { eventType: 'run_cancelled' });

      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: 'pending-step',
        }),
      ).rejects.toMatchObject({ name: 'RunExpiredError' });
    });

    it('should allow step_completed for an in-flight step of a terminal run', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'running-step',
        eventData: { stepName: 'running', input: [] },
      });
      await storage.events.create(run.runId, {
        eventType: 'step_started',
        correlationId: 'running-step',
      });
      await storage.events.create(run.runId, { eventType: 'run_cancelled' });

      const result = await storage.events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: 'running-step',
        eventData: { result: 'done' },
      });
      expect(result.step?.status).toBe('completed');
    });

    it('should reject run transitions out of a terminal state', async () => {
      const run = await createCancelledRun();
      await expect(
        storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      // run_started on a terminal run uses RunExpiredError so the runtime
      // exits without retrying
      await expect(
        storage.events.create(run.runId, { eventType: 'run_started' }),
      ).rejects.toMatchObject({ name: 'RunExpiredError' });
    });

    it('should allow idempotent run_cancelled on an already cancelled run', async () => {
      const run = await createCancelledRun();
      const result = await storage.events.create(run.runId, { eventType: 'run_cancelled' });
      expect(result.run?.status).toBe('cancelled');
    });
  });

  describe('waits', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    it('should create and complete a wait', async () => {
      const created = await storage.events.create(testRunId, {
        eventType: 'wait_created',
        correlationId: 'wait-1',
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });
      expect(created.wait).toMatchObject({
        waitId: `${testRunId}-wait-1`,
        runId: testRunId,
        status: 'waiting',
      });

      const completed = await storage.events.create(testRunId, {
        eventType: 'wait_completed',
        correlationId: 'wait-1',
      });
      expect(completed.wait).toMatchObject({ status: 'completed' });
      expect(completed.wait?.completedAt).toBeInstanceOf(Date);
    });

    it('should reject duplicate wait_created with EntityConflictError', async () => {
      await storage.events.create(testRunId, {
        eventType: 'wait_created',
        correlationId: 'wait-dup',
        eventData: { resumeAt: new Date() },
      });
      await expect(
        storage.events.create(testRunId, {
          eventType: 'wait_created',
          correlationId: 'wait-dup',
          eventData: { resumeAt: new Date() },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });

    it('should reject duplicate wait_completed with EntityConflictError', async () => {
      await storage.events.create(testRunId, {
        eventType: 'wait_created',
        correlationId: 'wait-race',
        eventData: { resumeAt: new Date() },
      });
      await storage.events.create(testRunId, {
        eventType: 'wait_completed',
        correlationId: 'wait-race',
      });
      // wakeUpRun racing natural wake: the loser must get a conflict, not a
      // duplicate wait_completed event
      await expect(
        storage.events.create(testRunId, {
          eventType: 'wait_completed',
          correlationId: 'wait-race',
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });
  });

  describe('hook existence checks', () => {
    let testRunId: string;

    beforeEach(async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      testRunId = run.runId;
    });

    it('should reject hook_received for a missing hook with HookNotFoundError', async () => {
      await expect(
        storage.events.create(testRunId, {
          eventType: 'hook_received',
          correlationId: 'no-such-hook',
          eventData: { payload: {} },
        }),
      ).rejects.toMatchObject({ name: 'HookNotFoundError' });
    });

    it('should reject hook_disposed for a missing hook with HookNotFoundError', async () => {
      await expect(
        storage.events.create(testRunId, {
          eventType: 'hook_disposed',
          correlationId: 'no-such-hook',
        }),
      ).rejects.toMatchObject({ name: 'HookNotFoundError' });
    });

    it('should reject duplicate hook_created with EntityConflictError', async () => {
      await storage.events.create(testRunId, {
        eventType: 'hook_created',
        correlationId: 'hook-dup',
        eventData: { token: 'token-dup' },
      });
      await expect(
        storage.events.create(testRunId, {
          eventType: 'hook_created',
          correlationId: 'hook-dup',
          eventData: { token: 'token-dup' },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      // Exactly one hook_created row and no self hook_conflict: a second
      // creation event would poison replay with ReplayDivergenceError.
      const eventList = await storage.events.list({ runId: testRunId, pagination: {} });
      expect(
        eventList.data.filter(
          (e) => e.eventType === 'hook_created' && e.correlationId === 'hook-dup',
        ),
      ).toHaveLength(1);
      expect(eventList.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
    });
  });

  describe('resilient start', () => {
    it('should bootstrap the run from run_started eventData when run_created lost the race', async () => {
      const runId = `wrun_bootstrap_${Date.now()}`;
      const result = await storage.events.create(runId, {
        eventType: 'run_started',
        eventData: {
          deploymentId: 'deployment-boot',
          workflowName: 'bootstrap-workflow',
          input: ['boot-arg'],
        },
      });

      expect(result.run).toBeDefined();
      expect(result.run!.runId).toBe(runId);
      expect(result.run!.status).toBe('running');

      const run = await storage.runs.get(runId);
      expect(run.status).toBe('running');
      expect(run.workflowName).toBe('bootstrap-workflow');
      expect(run.input).toEqual(['boot-arg']);

      // The journal must contain a synthetic run_created BEFORE run_started
      const events = await storage.events.list({ runId, pagination: { sortOrder: 'asc' } });
      expect(events.data.map((e) => e.eventType)).toEqual(['run_created', 'run_started']);
    });

    it('should throw WorkflowRunNotFoundError for run_started without bootstrap data', async () => {
      await expect(
        storage.events.create('wrun_missing_no_bootstrap', { eventType: 'run_started' }),
      ).rejects.toMatchObject({ name: 'WorkflowRunNotFoundError' });
    });
  });

  describe('eventId ordering', () => {
    it('should paginate same-millisecond events without skips', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });

      // Create many events back-to-back (several share a millisecond);
      // eventId (monotonic ULID) ordering must not skip any of them.
      const total = 10;
      for (let i = 0; i < total; i++) {
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `burst-${i}`,
          eventData: { stepName: `burst-${i}`, input: [] },
        });
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await storage.events.list({
          runId: run.runId,
          pagination: { limit: 3, cursor, sortOrder: 'asc' },
        });
        seen.push(...page.data.map((e) => e.eventId));
        if (!page.hasMore || !page.cursor) break;
        cursor = page.cursor;
      }

      // run_created + 10 step_created
      expect(seen).toHaveLength(total + 1);
      expect(new Set(seen).size).toBe(total + 1);
      expect([...seen].sort()).toEqual(seen);
    });

    it('should paginate listByCorrelationId by eventId in both directions', async () => {
      const run = await createRun({
        deploymentId: 'deployment-123',
        workflowName: 'test-workflow',
        input: [],
      });
      const correlationId = 'ordered-step';

      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId,
        eventData: { stepName: 'ordered', input: [] },
      });
      await storage.events.create(run.runId, {
        eventType: 'step_started',
        correlationId,
      });
      await storage.events.create(run.runId, {
        eventType: 'step_completed',
        correlationId,
        eventData: { result: 'ok' },
      });

      const asc = await storage.events.listByCorrelationId({
        correlationId,
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(asc.data.map((e) => e.eventType)).toEqual([
        'step_created',
        'step_started',
        'step_completed',
      ]);

      const desc = await storage.events.listByCorrelationId({
        correlationId,
        runId: run.runId,
        pagination: { sortOrder: 'desc' },
      });
      expect(desc.data.map((e) => e.eventType)).toEqual([
        'step_completed',
        'step_started',
        'step_created',
      ]);

      // Cursor pagination must not skip events
      const page1 = await storage.events.listByCorrelationId({
        correlationId,
        runId: run.runId,
        pagination: { limit: 2, sortOrder: 'asc' },
      });
      expect(page1.data).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      const page2 = await storage.events.listByCorrelationId({
        correlationId,
        runId: run.runId,
        pagination: { limit: 2, cursor: page1.cursor || undefined, sortOrder: 'asc' },
      });
      expect(page2.data.map((e) => e.eventType)).toEqual(['step_completed']);
    });
  });

  describe('slot-numbered event ids', () => {
    it('numbers the log densely from slot 1 in canonical form', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'slot-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'slot-step',
        eventData: { stepName: 'slot', input: [] },
      });

      const page = await storage.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(page.data.length).toBe(3);
      page.data.forEach((event, index) => {
        expect(event.eventId).toBe(slotToEventId(FIRST_EVENT_SLOT + index));
        expect(eventIdToSlot(event.eventId)).toBe(FIRST_EVENT_SLOT + index);
      });
    });

    it('settles a concurrent fan-out on distinct consecutive slots', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'fanout-workflow',
        input: [],
      });
      const results = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          storage.events.create(run.runId, {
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
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'bump-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'ahead-step',
        eventData: { stepName: 'ahead', input: [] },
      });

      // The log holds 3 events; a writer whose snapshot held 1 expects slot 2.
      const result = await storage.events.create(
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
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'free-slot-workflow',
        input: [],
      });
      const result = await storage.events.create(
        run.runId,
        { eventType: 'run_started' },
        { eventCount: 1, skipPreload: true },
      );
      expect(result.event?.eventId).toBe(slotToEventId(2));
      expect(result.events).toBeUndefined();
    });

    it('accepts a create carrying no eventCount', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'countless-workflow',
        input: [],
      });
      const result = await storage.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-no-count',
        eventData: { token: 'token-no-count' },
      });
      expect(result.event?.eventId).toBe(slotToEventId(2));
      expect(result.events).toBeUndefined();
    });

    it('returns the delta after sinceCursor on the success response', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'delta-workflow',
        input: [],
      });
      const started = await storage.events.create(run.runId, { eventType: 'run_started' });
      const cursor = started.event!.eventId;
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'delta-step',
        eventData: { stepName: 'delta', input: [] },
      });

      const result = await storage.events.create(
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

  describe('spec version guard', () => {
    /** Create a run, then stamp it as minted by a newer world. */
    async function newerWorldRun(): Promise<string> {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'newer-world-workflow',
        input: [],
      });
      await firestore
        .collection('workflow_runs')
        .doc(run.runId)
        .update({ specVersion: SPEC_VERSION_MAX_SUPPORTED + 1 });
      return run.runId;
    }

    it('refuses to apply events to a run stamped by a newer world', async () => {
      const runId = await newerWorldRun();

      await expect(
        storage.events.create(runId, { eventType: 'run_started' }),
      ).rejects.toSatisfy((err) => RunNotSupportedError.is(err));
      await expect(
        storage.events.create(runId, {
          eventType: 'step_created',
          correlationId: 'newer-step',
          eventData: { stepName: 'newer', input: [] },
        }),
      ).rejects.toSatisfy((err) => RunNotSupportedError.is(err));
      await expect(
        storage.events.create(runId, {
          eventType: 'hook_created',
          correlationId: 'newer-hook',
          eventData: { token: 'token-newer' },
        }),
      ).rejects.toSatisfy((err) => RunNotSupportedError.is(err));
      await expect(
        storage.events.create(runId, {
          eventType: 'wait_created',
          correlationId: 'newer-wait',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        }),
      ).rejects.toSatisfy((err) => RunNotSupportedError.is(err));
      await expect(
        storage.events.create(runId, {
          eventType: 'attr_set',
          correlationId: 'newer-attr',
          eventData: { changes: [{ key: 'k', value: 'v' }], writer: { type: 'workflow' } },
        }),
      ).rejects.toSatisfy((err) => RunNotSupportedError.is(err));

      // Nothing was appended and no child entity was created.
      const events = await storage.events.list({ runId });
      expect(events.data.map((e) => e.eventType)).toEqual(['run_created']);
      const steps = await storage.steps.list({ runId });
      expect(steps.data).toHaveLength(0);
    });

    it('refuses step transitions on a step stamped by a newer world', async () => {
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'newer-step-workflow',
        input: [],
      });
      await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: 'stamped-step',
        eventData: { stepName: 'stamped', input: [] },
      });
      await firestore
        .collection('workflow_runs')
        .doc(run.runId)
        .collection('steps')
        .doc('stamped-step')
        .update({ specVersion: SPEC_VERSION_MAX_SUPPORTED + 1 });

      await expect(
        storage.events.create(run.runId, {
          eventType: 'step_completed',
          correlationId: 'stamped-step',
          eventData: { result: 'nope' },
        }),
      ).rejects.toSatisfy((err) => RunNotSupportedError.is(err));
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
        firestore,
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
        createStorage({ firestore, deploymentId: 'test-deployment', maxEventsPerRun: 0 }),
      ).toThrow(/positive integer/);
    });

    it('propagates run_failed errorCode onto run.errorCode', async () => {
      // How the runtime reports MAX_EVENTS_EXCEEDED: the error class does not
      // survive the wire, so eventData.errorCode is the only channel.
      const run = await createRun({
        deploymentId: 'test-deployment',
        workflowName: 'error-code-workflow',
        input: [],
      });
      await storage.events.create(run.runId, { eventType: 'run_started' });
      const failed = await storage.events.create(run.runId, {
        eventType: 'run_failed',
        eventData: {
          error: { message: 'Workflow exceeded the maximum of 10 events per run' },
          errorCode: 'MAX_EVENTS_EXCEEDED',
        },
      });
      expect(failed.run?.errorCode).toBe('MAX_EVENTS_EXCEEDED');
      const reread = await storage.runs.get(run.runId);
      expect(reread.errorCode).toBe('MAX_EVENTS_EXCEEDED');
    });
  });
});
