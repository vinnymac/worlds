import type { Container, FeedOptions, JSONValue, SqlQuerySpec } from '@azure/cosmos';
import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  WorkflowRunNotFoundError,
} from '@workflow/errors';
import type { Event, WorkflowRun, Step } from '@workflow/world';
import {
  ATTRIBUTE_EVENT_DATA_MAX_BYTES,
  eventIdToSlot,
  RETENTION_ATTRIBUTE,
  RETENTION_ZERO,
  FIRST_EVENT_SLOT,
  slotToEventId,
  SPEC_VERSION_MAX_SUPPORTED,
} from '@workflow/world';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeCbor } from '../src/cbor.js';
import { createStorage } from '../src/storage.js';

// Mirrors the unexported CosmosDoc shape in src/storage.ts, plus an index signature for the rest.
interface MockDoc {
  id: string;
  type?: string;
  runId?: string;
  stepId?: string;
  hookId?: string;
  eventId?: string;
  correlationId?: string;
  token?: string;
  [key: string]: unknown;
}

// Stands in for @azure/cosmos's QueryIterator class; the mock only needs fetchAll().
interface MockQueryIterator<T> {
  fetchAll: () => Promise<{ resources: T[] }>;
}

// Narrowed stand-in for @azure/cosmos's OperationInput union, limited to what storage.ts emits.
type MockBatchOperation =
  | { operationType: 'Create' | 'Upsert'; id?: string; resourceBody: MockDoc }
  | { operationType: 'Replace'; id: string; resourceBody: MockDoc }
  | { operationType: 'Delete'; id: string }
  | { operationType: 'Patch'; id: string; resourceBody: unknown };

type MockBatchResult = { code: number; result: { statusCode: number }[] };

type MockBatchImpl = (
  operations: MockBatchOperation[],
  partitionKey: string,
) => Promise<MockBatchResult>;

describe('Storage (Azure Cosmos DB integration)', () => {
  let storage: ReturnType<typeof createStorage>;
  let mockContainer: Container;
  let mockHooksByTokenContainer: Container;
  let mockData: Map<string, MockDoc>;
  let mockHooksByTokenData: Map<string, MockDoc>;

  async function createRun(workflowName = 'test-workflow'): Promise<WorkflowRun> {
    const result = await storage.events.create(null, {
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
    const result = await storage.events.create(runId, {
      eventType: 'step_created',
      correlationId: stepId,
      eventData: { stepName: 'test-step', input: ['input1'] },
    });
    if (!result.step) throw new Error('Expected step to be created');
    return result.step;
  }

  async function createStepResult(runId: string, stepId: string) {
    return storage.events.create(runId, {
      eventType: 'step_created',
      correlationId: stepId,
      eventData: { stepName: 'test-step', input: ['input1'] },
    });
  }

  beforeAll(() => {
    mockData = new Map();
    mockHooksByTokenData = new Map();

    mockContainer = {
      items: {
        create: vi.fn(async (doc: MockDoc) => {
          if (mockData.has(doc.id)) {
            throw Object.assign(new Error('Conflict'), { code: 409 });
          }
          mockData.set(doc.id, doc);
          return { resource: doc };
        }),
        query: vi.fn(
          (querySpec: SqlQuerySpec, options?: FeedOptions): MockQueryIterator<MockDoc> => ({
            fetchAll: async () => {
              const resources: MockDoc[] = [];
              const query = querySpec.query;
              const paramMap: Record<string, JSONValue> = {};
              for (const param of querySpec.parameters || []) {
                paramMap[param.name] = param.value;
              }

              // `ORDER BY c.<field> ASC|DESC ... LIMIT @limit` and the
              // `c.eventId >|< @cursor` predicate are modelled here so
              // pagination is exercised rather than assumed.
              const orderBy = /ORDER BY c\.(\w+) (ASC|DESC)/.exec(query);
              const cursorOp = /c\.eventId (>|<) @cursor/.exec(query)?.[1];
              const cursor = paramMap['@cursor'];

              for (const [_id, doc] of mockData.entries()) {
                if (options?.partitionKey && doc.runId !== options.partitionKey) continue;
                if (query.includes('c.type = "run"') && doc.type !== 'run') continue;
                if (query.includes('c.type = "step"') && doc.type !== 'step') continue;
                if (query.includes('c.type = "hook"') && doc.type !== 'hook') continue;
                if (query.includes('c.type = "event"') && doc.type !== 'event') continue;
                if (paramMap['@type'] && doc.type !== paramMap['@type']) continue;
                if (query.includes('NOT IS_DEFINED(c.purged)') && doc.purged !== undefined)
                  continue;
                if (query.includes('c.purgePending = true') && doc.purgePending !== true) continue;
                if (query.includes('c.status IN')) {
                  const wanted = Object.entries(paramMap)
                    .filter(([name]) => name.startsWith('@status'))
                    .map(([, value]) => value);
                  if (!wanted.includes(doc.status as JSONValue)) continue;
                }
                if (paramMap['@runId'] && doc.runId !== paramMap['@runId']) continue;
                if (paramMap['@stepId'] && doc.stepId !== paramMap['@stepId']) continue;
                if (paramMap['@hookId'] && doc.hookId !== paramMap['@hookId']) continue;
                if (paramMap['@eventId'] && doc.eventId !== paramMap['@eventId']) continue;
                if (
                  paramMap['@correlationId'] &&
                  doc.correlationId !== paramMap['@correlationId']
                ) {
                  continue;
                }
                if (cursorOp && typeof cursor === 'string') {
                  const eventId = doc.eventId ?? '';
                  if (cursorOp === '>' ? eventId <= cursor : eventId >= cursor) continue;
                }
                // Inclusive eventId bounds used by the skipped-slot report.
                const fromBound = paramMap['@from'];
                const toBound = paramMap['@to'];
                if (typeof fromBound === 'string' && (doc.eventId ?? '') < fromBound) continue;
                if (typeof toBound === 'string' && (doc.eventId ?? '') > toBound) continue;
                resources.push(doc);
              }

              if (orderBy) {
                const [, field, direction] = orderBy;
                resources.sort((left, right) => {
                  const a = String(left[field] ?? '');
                  const b = String(right[field] ?? '');
                  return direction === 'ASC' ? a.localeCompare(b) : b.localeCompare(a);
                });
              }

              const limit = paramMap['@limit'];
              const top = /SELECT TOP (\d+)/.exec(query)?.[1];
              const cap = typeof limit === 'number' ? limit : top ? Number(top) : undefined;
              return { resources: cap === undefined ? resources : resources.slice(0, cap) };
            },
          }),
        ),
        upsert: vi.fn(async (doc: MockDoc) => {
          mockData.set(doc.id, doc);
          return { resource: doc };
        }),
        // Mirrors @azure/cosmos transactional batch: all-or-nothing within a
        // partition, and a rejected operation RESOLVES with HTTP 207 carrying the
        // failing status on result[i].statusCode (siblings 424) rather than throwing.
        batch: vi.fn<MockBatchImpl>(async (operations, _partitionKey) => {
          const statuses = operations.map((op) => {
            if (op.operationType === 'Create' && mockData.has(op.resourceBody.id)) return 409;
            if (
              (op.operationType === 'Replace' ||
                op.operationType === 'Delete' ||
                op.operationType === 'Patch') &&
              !mockData.has(op.id)
            ) {
              return 404;
            }
            return op.operationType === 'Create' ? 201 : 200;
          });

          const failedIndex = statuses.findIndex((status) => status >= 400);
          if (failedIndex !== -1) {
            return {
              code: 207,
              result: statuses.map((status, index) => ({
                statusCode: index === failedIndex ? status : 424,
              })),
            };
          }

          for (const op of operations) {
            if (
              op.operationType === 'Create' ||
              op.operationType === 'Replace' ||
              op.operationType === 'Upsert'
            ) {
              mockData.set(op.resourceBody.id ?? op.id, op.resourceBody);
            } else if (op.operationType === 'Delete') {
              mockData.delete(op.id);
            }
          }
          return { code: 200, result: statuses.map((statusCode) => ({ statusCode })) };
        }),
      },
      item: vi.fn((id: string, _partitionKey: string) => ({
        read: vi.fn(async () => ({ resource: mockData.get(id) })),
        replace: vi.fn(async (doc: MockDoc) => {
          mockData.set(id, doc);
          return { resource: doc };
        }),
        delete: vi.fn(async () => {
          if (!mockData.has(id)) {
            throw Object.assign(new Error('NotFound'), { code: 404 });
          }
          mockData.delete(id);
          return {};
        }),
      })),
      delete: vi.fn(async () => ({})),
      // Container is a class with private members the mock can't structurally
      // satisfy; it only implements the subset storage.ts calls.
    } as unknown as Container;

    mockHooksByTokenContainer = {
      items: {
        create: vi.fn(async (doc: MockDoc) => {
          if (mockHooksByTokenData.has(doc.id)) {
            throw Object.assign(new Error('Conflict'), { code: 409 });
          }
          mockHooksByTokenData.set(doc.id, doc);
          return { resource: doc };
        }),
        query: vi.fn((): MockQueryIterator<MockDoc> => ({
          fetchAll: async () => ({
            resources: Array.from(mockHooksByTokenData.values()),
          }),
        })),
        upsert: vi.fn(async (doc: MockDoc) => {
          mockHooksByTokenData.set(doc.id, doc);
          return { resource: doc };
        }),
      },
      item: vi.fn((id: string, _partitionKey: string) => ({
        read: vi.fn(async () => ({ resource: mockHooksByTokenData.get(id) })),
        delete: vi.fn(async () => {
          mockHooksByTokenData.delete(id);
          return {};
        }),
      })),
      delete: vi.fn(async () => ({})),
    } as unknown as Container;

    storage = createStorage({
      container: mockContainer,
      hooksByTokenContainer: mockHooksByTokenContainer,
      deploymentId: 'test-deployment',
    });
  });

  beforeEach(() => {
    mockData.clear();
    mockHooksByTokenData.clear();
    vi.clearAllMocks();
  });

  describe('Event idempotency', () => {
    it('should reject duplicate run_created events with EntityConflictError', async () => {
      const workflowName = 'test-workflow-idempotent';
      const eventData = {
        eventType: 'run_created' as const,
        eventData: { deploymentId: 'test-deployment', workflowName, input: [] },
      };

      const result1 = await storage.events.create(null, eventData);
      expect(result1.run).toBeDefined();
      const runId = result1.run!.runId;
      // Entity fields must not leak Cosmos doc internals or raw CBOR
      expect(result1.run!.input).toEqual([]);
      expect(result1.run).not.toHaveProperty('id');
      expect(result1.run).not.toHaveProperty('type');

      // The runtime's start() path swallows EntityConflictError for raced
      // duplicate creates, matching world-local/world-postgres semantics.
      await expect(storage.events.create(runId, eventData)).rejects.toSatisfy((err) =>
        EntityConflictError.is(err),
      );

      const listResult = await storage.runs.list({ workflowName });
      expect(listResult.data.some((r) => r.runId === runId)).toBe(true);
    });

    it('should reject duplicate step_created events with EntityConflictError', async () => {
      const run = await createRun();
      const stepId = 'step-idempotent';
      const eventData = {
        eventType: 'step_created' as const,
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      };

      const result1 = await storage.events.create(run.runId, eventData);
      expect(result1.step).toBeDefined();
      expect(result1.step!.stepId).toBe(stepId);
      expect(result1.step!.input).toEqual(['input1']);
      expect(result1.step).not.toHaveProperty('id');
      expect(result1.step).not.toHaveProperty('type');

      await expect(storage.events.create(run.runId, eventData)).rejects.toSatisfy((err) =>
        EntityConflictError.is(err),
      );

      const listResult = await storage.steps.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(1);
      expect(listResult.data[0].stepId).toBe(stepId);
    });

    it('should handle duplicate hook_created events', async () => {
      const run = await createRun();
      const hookId1 = 'hook-idempotent-1';
      const hookId2 = 'hook-idempotent-2';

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

      const listResult = await storage.hooks.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(2);
      expect(listResult.data.some((h) => h.hookId === hookId1)).toBe(true);
      expect(listResult.data.some((h) => h.hookId === hookId2)).toBe(true);
    });

    it('rejects a duplicate hook_created of the same hook with a single event row', async () => {
      const run = await createRun();
      const hookId = 'hook-duplicate-same';
      const token = 'token-duplicate-same';

      const first = await storage.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token },
      });
      expect(first.hook).toBeDefined();

      // Duplicate delivery of the SAME (runId, hookId): must be an
      // EntityConflictError, NOT a self hook_conflict event.
      await expect(
        storage.events.create(run.runId, {
          eventType: 'hook_created',
          correlationId: hookId,
          eventData: { token },
        }),
      ).rejects.toSatisfy((err) => EntityConflictError.is(err));

      // Exactly one hook_created row: a second one would poison replay
      // with ReplayDivergenceError.
      const eventList = await storage.events.list({ runId: run.runId });
      expect(
        eventList.data.filter((e) => e.eventType === 'hook_created' && e.correlationId === hookId),
      ).toHaveLength(1);
      expect(eventList.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
    });

    it('should not create duplicate run_started event on replay', async () => {
      const run = await createRun();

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

  it('should create and retrieve entities', async () => {
    const run = await createRun();
    expect(run.runId).toBeDefined();
    expect(run.status).toBe('pending');

    const retrieved = await storage.runs.get(run.runId);
    expect(retrieved.runId).toBe(run.runId);

    const step = await createStep(run.runId, 'test-step-1');
    expect(step.stepId).toBe('test-step-1');
    expect(step.status).toBe('pending');

    const retrievedStep = await storage.steps.get(run.runId, step.stepId);
    expect(retrievedStep.stepId).toBe(step.stepId);
  });

  it('should throw WorkflowRunNotFoundError for missing runs', async () => {
    await expect(storage.runs.get('wrun_missing')).rejects.toSatisfy((err) =>
      WorkflowRunNotFoundError.is(err),
    );
  });

  it('scopes step lookups to the owning run', async () => {
    const run = await createRun();
    const step = await createStep(run.runId, 'step-scoped');
    const other = await createRun();

    // v5 requires the runId; a lookup under another run must miss.
    await expect(storage.steps.get(other.runId, step.stepId)).rejects.toThrow(/not found/i);

    const resolved = await storage.steps.get(run.runId, step.stepId);
    expect(resolved.stepId).toBe(step.stepId);
    expect(resolved.runId).toBe(run.runId);
  });

  describe('run_failed error storage', () => {
    it('should store the error verbatim and persist errorCode', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });

      const result = await storage.events.create(run.runId, {
        eventType: 'run_failed',
        eventData: {
          error: { message: 'boom', stack: 'stack-trace' },
          errorCode: 'RUNTIME_ERROR',
        },
      });

      expect(result.run?.status).toBe('failed');
      expect(result.run?.error).toEqual({ message: 'boom', stack: 'stack-trace' });
      expect(result.run?.errorCode).toBe('RUNTIME_ERROR');
    });

    it('should store plain string errors untouched', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });

      const result = await storage.events.create(run.runId, {
        eventType: 'run_failed',
        eventData: { error: 'plain failure' },
      });

      expect(result.run?.status).toBe('failed');
      expect(result.run?.error).toBe('plain failure');
    });
  });

  describe('Waits', () => {
    it('should create and complete wait entities, rejecting duplicates', async () => {
      const run = await createRun();
      const correlationId = 'wait-1';
      const resumeAt = new Date(Date.now() + 60_000);

      const created = await storage.events.create(run.runId, {
        eventType: 'wait_created',
        correlationId,
        eventData: { resumeAt },
      });
      expect(created.wait?.status).toBe('waiting');
      expect(created.wait?.resumeAt?.getTime()).toBe(resumeAt.getTime());

      // Suspended replays re-send wait_created; duplicates must be
      // EntityConflictError so the runtime's catch path swallows them.
      await expect(
        storage.events.create(run.runId, {
          eventType: 'wait_created',
          correlationId,
          eventData: { resumeAt },
        }),
      ).rejects.toSatisfy((err) => EntityConflictError.is(err));

      const completed = await storage.events.create(run.runId, {
        eventType: 'wait_completed',
        correlationId,
      });
      expect(completed.wait?.status).toBe('completed');

      // At-least-once wake-up deliveries must not append duplicate events.
      await expect(
        storage.events.create(run.runId, {
          eventType: 'wait_completed',
          correlationId,
        }),
      ).rejects.toSatisfy((err) => EntityConflictError.is(err));

      const events = await storage.events.list({ runId: run.runId });
      expect(events.data.filter((e) => e.eventType === 'wait_created')).toHaveLength(1);
      expect(events.data.filter((e) => e.eventType === 'wait_completed')).toHaveLength(1);
    });
  });

  describe('Hook lifecycle', () => {
    it('hook_disposed deletes the hook and releases its token for reuse', async () => {
      const run = await createRun();
      const token = 'token-reuse';

      await storage.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-a',
        eventData: { token },
      });

      await storage.events.create(run.runId, {
        eventType: 'hook_disposed',
        correlationId: 'hook-a',
        eventData: { token },
      });

      // The hook is gone and its token is released
      await expect(storage.hooks.getByToken(token)).rejects.toSatisfy((err) =>
        HookNotFoundError.is(err),
      );

      // A different run can now claim the same token without a conflict
      const otherRun = await createRun();
      const recreated = await storage.events.create(otherRun.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-b',
        eventData: { token },
      });
      expect(recreated.hook?.runId).toBe(otherRun.runId);
    });

    it('hook_disposed on a missing hook throws HookNotFoundError', async () => {
      const run = await createRun();
      await expect(
        storage.events.create(run.runId, {
          eventType: 'hook_disposed',
          correlationId: 'nonexistent-hook',
        }),
      ).rejects.toSatisfy((err) => HookNotFoundError.is(err));
    });

    it('hook_received on a missing hook throws HookNotFoundError', async () => {
      const run = await createRun();
      await expect(
        storage.events.create(run.runId, {
          eventType: 'hook_received',
          correlationId: 'nonexistent-hook',
          eventData: { payload: { hello: 'world' } },
        }),
      ).rejects.toSatisfy((err) => HookNotFoundError.is(err));
    });
  });

  describe('Terminal-state races', () => {
    it('run_started never resurrects a run that raced to terminal', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });

      await expect(storage.events.create(run.runId, { eventType: 'run_started' })).rejects.toThrow(
        /terminal state/,
      );

      const current = await storage.runs.get(run.runId);
      expect(current.status).toBe('completed');
    });

    it('duplicate terminal run events are rejected without appending to the log', async () => {
      const run = await createRun();
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });

      await expect(
        storage.events.create(run.runId, {
          eventType: 'run_failed',
          eventData: { error: { message: 'late failure' } },
        }),
      ).rejects.toSatisfy((err) => EntityConflictError.is(err));

      const events = await storage.events.list({ runId: run.runId });
      expect(events.data.filter((e) => e.eventType === 'run_failed')).toHaveLength(0);
      expect(events.data.filter((e) => e.eventType === 'run_completed')).toHaveLength(1);
    });
  });

  describe('Slot-numbered event ids (world 5)', () => {
    it('numbers the log densely from slot 1 in canonical form', async () => {
      const run = await createRun('slot-workflow');
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await createStep(run.runId, 'slot-step');

      const events = await storage.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(events.data.length).toBeGreaterThanOrEqual(3);
      events.data.forEach((event, index) => {
        expect(event.eventId).toMatch(/^evnt_\d{26}$/);
        expect(event.eventId).toBe(slotToEventId(FIRST_EVENT_SLOT + index));
        expect(eventIdToSlot(event.eventId)).toBe(FIRST_EVENT_SLOT + index);
      });
    });

    it('settles a concurrent fan-out on distinct consecutive slots', async () => {
      const run = await createRun('slot-race-workflow');
      const results = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          storage.events.create(run.runId, {
            eventType: 'wait_created',
            correlationId: `wait-race-${i}`,
            eventData: { resumeAt: new Date(Date.now() + 60_000) },
          }),
        ),
      );
      const slots = results
        .map((r) => eventIdToSlot(r.event!.eventId))
        .sort((a, b) => (a ?? 0) - (b ?? 0));
      // run_created holds slot 1; the fan-out takes 2..17, no holes, no dups.
      expect(slots).toEqual(Array.from({ length: 16 }, (_, i) => i + 2));
    });

    it('bumps a stale eventCount and reports the skipped span', async () => {
      const run = await createRun('slot-bump-workflow');
      await storage.events.create(run.runId, { eventType: 'run_started' });
      await createStep(run.runId, 'bump-step');

      // The log holds 3 events; a writer whose snapshot held 1 expects slot 2.
      const result = await storage.events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait-bump',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { eventCount: 1 },
      );

      expect(result.event?.eventId).toBe(slotToEventId(4));
      expect(result.events?.map((e) => e.eventId)).toEqual([slotToEventId(2), slotToEventId(3)]);
      expect(result.cursor).toBeNull();
      expect(result.hasMore).toBe(false);
    });

    it('reports the full span for eventCount 0 and clamps negatives to 0', async () => {
      const run = await createRun('slot-zero-workflow');
      await storage.events.create(run.runId, { eventType: 'run_started' });

      // Log holds slots 1..2. An empty snapshot (eventCount 0) still gets
      // the report: deliberate divergence from world-local's suppression.
      const zero = await storage.events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait-zero',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { eventCount: 0 },
      );
      expect(zero.event?.eventId).toBe(slotToEventId(3));
      expect(zero.events?.map((e) => e.eventId)).toEqual([slotToEventId(1), slotToEventId(2)]);
      expect(zero.cursor).toBeNull();
      expect(zero.hasMore).toBe(false);

      const negative = await storage.events.create(
        run.runId,
        { eventType: 'wait_completed', correlationId: 'wait-zero', eventData: {} },
        { eventCount: -3 },
      );
      expect(negative.event?.eventId).toBe(slotToEventId(4));
      expect(negative.events?.map((e) => e.eventId)).toEqual([
        slotToEventId(1),
        slotToEventId(2),
        slotToEventId(3),
      ]);
    });

    it('reports nothing when the expected slot was free', async () => {
      const run = await createRun('slot-free-workflow');
      const result = await storage.events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait-free',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { eventCount: 1 },
      );
      expect(result.event?.eventId).toBe(slotToEventId(2));
      expect(result.events).toBeUndefined();
    });

    it('accepts a create carrying no eventCount', async () => {
      const run = await createRun('slot-no-count-workflow');
      const result = await storage.events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: 'wait-nocount',
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });
      expect(result.event?.eventId).toBe(slotToEventId(2));
    });

    it('returns the delta after sinceCursor on the success response', async () => {
      const run = await createRun('slot-delta-workflow');
      await storage.events.create(run.runId, { eventType: 'run_started' });
      const result = await storage.events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait-delta',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { sinceCursor: slotToEventId(1) },
      );
      expect(result.events?.map((e) => e.eventId)).toEqual([slotToEventId(2), slotToEventId(3)]);
      expect(result.cursor).toBe(slotToEventId(3));
      expect(result.hasMore).toBe(false);
    });
  });

  describe('experimentalSetAttributes spec guard', () => {
    it('refuses a run stamped beyond the supported spec', async () => {
      const run = await createRun('future-spec-workflow');
      const doc = mockData.get(`run:${run.runId}`);
      if (!doc) throw new Error('run doc missing from mock store');
      doc.specVersion = SPEC_VERSION_MAX_SUPPORTED + 1;

      await expect(
        storage.runs.experimentalSetAttributes!(run.runId, [{ key: 'k', value: 'v' }]),
      ).rejects.toThrow(/requires spec version/);

      // Nothing was mutated on the stored run doc.
      const attributes = mockData.get(`run:${run.runId}`)?.attributes as
        | Record<string, string>
        | undefined;
      expect(attributes?.k).toBeUndefined();
    });
  });

  describe('Event ceiling (EventResult.maxEvents)', () => {
    it('reports the default ceiling on run_started and on its idempotent replay', async () => {
      const run = await createRun('max-events-workflow');

      const started = await storage.events.create(run.runId, { eventType: 'run_started' });
      expect(started.maxEvents).toBe(25_000);

      // The runtime reads maxEvents only from run_started, so the replay path
      // (already-running) must report it too.
      const replay = await storage.events.create(run.runId, { eventType: 'run_started' });
      expect(replay.maxEvents).toBe(25_000);
    });

    it('does not report a ceiling on non-run_started responses', async () => {
      const run = await createRun('max-events-scope-workflow');
      const created = await createStepResult(run.runId, 'step-max');
      expect(created.maxEvents).toBeUndefined();
    });

    it('honors an explicitly configured ceiling', async () => {
      const configured = createStorage({
        container: mockContainer,
        hooksByTokenContainer: mockHooksByTokenContainer,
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
        createStorage({
          container: mockContainer,
          hooksByTokenContainer: mockHooksByTokenContainer,
          deploymentId: 'test-deployment',
          maxEventsPerRun: 0,
        }),
      ).toThrow(/positive integer/);
    });
  });

  describe('events.listByCorrelationId run scoping', () => {
    const sharedCorrelationId = 'step-shared-correlation';

    // Entities live in their run's partition here, so the cross-run case is
    // two runs walking the same step lifecycle under one correlation id.
    async function seedInterleavedRuns() {
      const runA = await createRun('scoping-workflow-a');
      const runB = await createRun('scoping-workflow-b');

      const a1 = await storage.events.create(runA.runId, {
        eventType: 'step_created',
        correlationId: sharedCorrelationId,
        eventData: { stepName: 'shared-step', input: [] },
      });
      const b1 = await storage.events.create(runB.runId, {
        eventType: 'step_created',
        correlationId: sharedCorrelationId,
        eventData: { stepName: 'shared-step', input: [] },
      });
      const a2 = await storage.events.create(runA.runId, {
        eventType: 'step_started',
        correlationId: sharedCorrelationId,
      });
      const b2 = await storage.events.create(runB.runId, {
        eventType: 'step_started',
        correlationId: sharedCorrelationId,
      });
      const a3 = await storage.events.create(runA.runId, {
        eventType: 'step_completed',
        correlationId: sharedCorrelationId,
        eventData: { result: 'ok' },
      });
      const b3 = await storage.events.create(runB.runId, {
        eventType: 'step_completed',
        correlationId: sharedCorrelationId,
        eventData: { result: 'ok' },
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

      const result = await storage.events.listByCorrelationId({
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

  describe('events resolveData filtering', () => {
    // Events are a discriminated union and only some members carry eventData,
    // so `in` narrows without a cast. An event that legitimately has none
    // yields undefined and fails the caller's toEqual.
    function eventDataOf(event: Event | undefined): unknown {
      if (!event) throw new Error('expected an event');
      return 'eventData' in event ? event.eventData : undefined;
    }

    // step_created carries `input` as its only ref field, so `stepName`
    // survives stripping and proves the filter is field-scoped rather than a
    // wholesale eventData delete.
    async function seedStepCreated(workflowName: string, stepId: string) {
      const run = await createRun(workflowName);
      const created = await storage.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: stepId,
        eventData: { stepName: 'chargeCard', input: [{ amount: 42 }] },
      });
      return { runId: run.runId, eventId: created.event!.eventId, created };
    }

    it('events.create strips the ref field under resolveData none', async () => {
      const run = await createRun('create-strip-workflow');
      const created = await storage.events.create(
        run.runId,
        {
          eventType: 'step_created',
          correlationId: 'step-create-strip',
          eventData: { stepName: 'chargeCard', input: [{ amount: 42 }] },
        },
        { resolveData: 'none' },
      );

      expect(eventDataOf(created.event)).toEqual({ stepName: 'chargeCard' });
    });

    it('events.create returns full eventData by default', async () => {
      const { created } = await seedStepCreated('create-default-workflow', 'step-create-default');

      expect(eventDataOf(created.event)).toEqual({
        stepName: 'chargeCard',
        input: [{ amount: 42 }],
      });
    });

    it('events.create strips hook_created metadata under resolveData none', async () => {
      const run = await createRun('create-hook-strip-workflow');
      const created = await storage.events.create(
        run.runId,
        {
          eventType: 'hook_created',
          correlationId: 'hook-strip',
          eventData: { token: 'token-strip', metadata: { secret: 'shh' } },
        },
        { resolveData: 'none' },
      );

      expect(eventDataOf(created.event)).toEqual({ token: 'token-strip' });
    });

    it('events.get strips the ref field under resolveData none', async () => {
      const { runId, eventId } = await seedStepCreated('get-strip-workflow', 'step-get-strip');

      const event = await storage.events.get(runId, eventId, { resolveData: 'none' });

      expect(eventDataOf(event)).toEqual({ stepName: 'chargeCard' });
    });

    it('events.get returns full eventData by default', async () => {
      const { runId, eventId } = await seedStepCreated('get-default-workflow', 'step-get-default');

      const event = await storage.events.get(runId, eventId);

      expect(eventDataOf(event)).toEqual({ stepName: 'chargeCard', input: [{ amount: 42 }] });
    });

    it('events.list strips the ref field under resolveData none', async () => {
      const { runId, eventId } = await seedStepCreated('list-strip-workflow', 'step-list-strip');

      const result = await storage.events.list({ runId, resolveData: 'none', pagination: {} });
      const stepCreated = result.data.find((e) => e.eventId === eventId);

      expect(eventDataOf(stepCreated)).toEqual({ stepName: 'chargeCard' });
      // run_created keeps its non-ref siblings while losing `input`.
      const runCreated = result.data.find((e) => e.eventType === 'run_created');
      expect(eventDataOf(runCreated)).toEqual({
        deploymentId: 'test-deployment',
        workflowName: 'list-strip-workflow',
      });
    });

    it('events.list returns full eventData by default', async () => {
      const { runId, eventId } = await seedStepCreated(
        'list-default-workflow',
        'step-list-default',
      );

      const result = await storage.events.list({ runId, pagination: {} });
      const stepCreated = result.data.find((e) => e.eventId === eventId);

      expect(eventDataOf(stepCreated)).toEqual({ stepName: 'chargeCard', input: [{ amount: 42 }] });
    });

    it('events.listByCorrelationId strips the ref field under resolveData none', async () => {
      const { runId } = await seedStepCreated('corr-strip-workflow', 'step-corr-strip');

      const result = await storage.events.listByCorrelationId({
        correlationId: 'step-corr-strip',
        runId,
        resolveData: 'none',
        pagination: {},
      });

      expect(result.data).toHaveLength(1);
      expect(eventDataOf(result.data[0])).toEqual({ stepName: 'chargeCard' });
    });

    it('events.listByCorrelationId returns full eventData by default', async () => {
      const { runId } = await seedStepCreated('corr-default-workflow', 'step-corr-default');

      const result = await storage.events.listByCorrelationId({
        correlationId: 'step-corr-default',
        runId,
        pagination: {},
      });

      expect(eventDataOf(result.data[0])).toEqual({
        stepName: 'chargeCard',
        input: [{ amount: 42 }],
      });
    });

    it('the run_started event-log preload strips ref fields under resolveData none', async () => {
      const { runId } = await seedStepCreated('preload-strip-workflow', 'step-preload-strip');

      const started = await storage.events.create(
        runId,
        { eventType: 'run_started' },
        { resolveData: 'none' },
      );

      const runCreated = started.events!.find((e) => e.eventType === 'run_created');
      expect(eventDataOf(runCreated)).toEqual({
        deploymentId: 'test-deployment',
        workflowName: 'preload-strip-workflow',
      });
      const stepCreated = started.events!.find((e) => e.eventType === 'step_created');
      expect(eventDataOf(stepCreated)).toEqual({ stepName: 'chargeCard' });
    });

    it('the run_started event-log preload returns full eventData by default', async () => {
      const { runId } = await seedStepCreated('preload-default-workflow', 'step-preload-default');

      const started = await storage.events.create(runId, { eventType: 'run_started' });

      const stepCreated = started.events!.find((e) => e.eventType === 'step_created');
      expect(eventDataOf(stepCreated)).toEqual({ stepName: 'chargeCard', input: [{ amount: 42 }] });
    });
  });

  describe('stable v5 contract', () => {
    async function runWithRetention(retention?: string): Promise<WorkflowRun> {
      const result = await storage.events.create(null, {
        eventType: 'run_created',
        eventData: {
          deploymentId: 'test-deployment',
          workflowName: 'retention-workflow',
          input: ['secret-input'],
          ...(retention !== undefined && {
            attributes: { [RETENTION_ATTRIBUTE]: retention },
            allowReservedAttributes: true as const,
          }),
        },
      });
      if (!result.run) throw new Error('Expected run to be created');
      return result.run;
    }

    function eventData(event: Event | undefined): Record<string, unknown> {
      return ((event as { eventData?: Record<string, unknown> } | undefined)?.eventData ??
        {}) as Record<string, unknown>;
    }

    describe('runs.list status filter', () => {
      it('matches a single status, an array of statuses, and nothing for []', async () => {
        const pending = await createRun();
        const running = await createRun();
        await storage.events.create(running.runId, { eventType: 'run_started' });
        const done = await createRun();
        await storage.events.create(done.runId, { eventType: 'run_started' });
        await storage.events.create(done.runId, { eventType: 'run_completed', eventData: {} });

        const ids = async (
          status: Parameters<typeof storage.runs.list>[0] extends infer P
            ? P extends { status?: infer S }
              ? S
              : never
            : never,
        ) => (await storage.runs.list({ status })).data.map((run) => run.runId).sort();

        expect(await ids('running')).toEqual([running.runId]);
        expect(await ids(['pending', 'running'])).toEqual([pending.runId, running.runId].sort());
        expect(await ids([])).toEqual([]);
      });
    });

    describe('dynamicWorkflowCode', () => {
      it('persists on the run, not in the event log, and honors resolveData', async () => {
        const created = await storage.events.create(null, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'dynamic',
            input: [],
            dynamicWorkflowCode: new Uint8Array([1, 2, 3]),
          },
        });
        const runId = created.run!.runId;
        expect(eventData(created.event)).not.toHaveProperty('dynamicWorkflowCode');

        const full = await storage.runs.get(runId, { resolveData: 'all' });
        expect(Array.from((full as WorkflowRun).dynamicWorkflowCode as Uint8Array)).toEqual([
          1, 2, 3,
        ]);
        const none = await storage.runs.get(runId, { resolveData: 'none' });
        expect(none).not.toHaveProperty('dynamicWorkflowCode');
      });

      it('rejects dynamicWorkflowCodeRef loudly', async () => {
        await expect(
          storage.events.create(null, {
            eventType: 'run_created',
            eventData: {
              deploymentId: 'test-deployment',
              workflowName: 'dynamic',
              input: [],
              dynamicWorkflowCodeRef: 'ref-1',
            },
          }),
        ).rejects.toMatchObject({ status: 400 });
      });
    });

    describe('lazy step_started', () => {
      const lazy = {
        eventType: 'step_started' as const,
        correlationId: 'lazy-step',
        eventData: { stepName: 'charge', input: ['in'] },
      };

      it('creates the step and both events in one commit, only for the winner', async () => {
        const run = await createRun();
        await storage.events.create(run.runId, { eventType: 'run_started' });

        const won = await storage.events.create(run.runId, lazy);
        expect(won.stepCreated).toBe(true);
        expect(won.step?.status).toBe('running');
        expect(won.step?.attempt).toBe(1);
        expect(won.step?.input).toEqual(['in']);

        const events = (await storage.events.list({ runId: run.runId })).data;
        const types = events.map((e) => e.eventType);
        expect(types.slice(-2)).toEqual(['step_created', 'step_started']);
        const started = events.find((e) => e.eventType === 'step_started');
        expect(eventData(started)).not.toHaveProperty('input');

        await expect(storage.events.create(run.runId, lazy)).rejects.toSatisfy((err) =>
          EntityConflictError.is(err),
        );
      });

      it('refuses a start on a terminal run even when the step reads running', async () => {
        const run = await createRun();
        await storage.events.create(run.runId, { eventType: 'run_started' });
        await storage.events.create(run.runId, lazy);
        await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });

        await expect(
          storage.events.create(run.runId, { ...lazy, eventData: { stepName: 'charge' } }),
        ).rejects.toSatisfy((err) => RunExpiredError.is(err));
        await expect(
          storage.events.create(run.runId, {
            eventType: 'step_started',
            correlationId: 'lazy-step',
          }),
        ).rejects.toSatisfy((err) => RunExpiredError.is(err));
      });
    });

    describe('hook_received resume dedup', () => {
      async function runWithHook(token: string) {
        const run = await createRun();
        await storage.events.create(run.runId, { eventType: 'run_started' });
        await storage.events.create(run.runId, {
          eventType: 'hook_created',
          correlationId: 'hook-r',
          eventData: { token },
        });
        return run;
      }
      const received = (token: string) =>
        ({
          eventType: 'hook_received' as const,
          correlationId: 'hook-r',
          eventData: { token, payload: new Uint8Array([9]) },
        }) as const;

      it('collapses repeated deliveries of one resumeId onto one event', async () => {
        const run = await runWithHook('resume-token');
        const first = await storage.events.create(run.runId, received('resume-token'), {
          resumeId: 'resume-1',
        });
        const again = await storage.events.create(run.runId, received('resume-token'), {
          resumeId: 'resume-1',
        });
        expect(again.event?.eventId).toBe(first.event?.eventId);
        expect(first.event).toMatchObject({ resumeId: 'resume-1' });

        const log = (await storage.events.list({ runId: run.runId })).data;
        expect(log.filter((e) => e.eventType === 'hook_received')).toHaveLength(1);

        const other = await storage.events.create(run.runId, received('resume-token'), {
          resumeId: 'resume-2',
        });
        expect(other.event?.eventId).not.toBe(first.event?.eventId);
      });

      it('answers a committed resume after the run ended, and refuses a payload mismatch', async () => {
        const run = await runWithHook('resume-token-2');
        const first = await storage.events.create(run.runId, received('resume-token-2'), {
          resumeId: 'resume-x',
          resumePayloadDigest: 'digest-a',
        });
        await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });

        const again = await storage.events.create(run.runId, received('resume-token-2'), {
          resumeId: 'resume-x',
          resumePayloadDigest: 'digest-a',
        });
        expect(again.event?.eventId).toBe(first.event?.eventId);

        await expect(
          storage.events.create(run.runId, received('resume-token-2'), {
            resumeId: 'resume-x',
            resumePayloadDigest: 'digest-b',
          }),
        ).rejects.toSatisfy((err) => EntityConflictError.is(err));
      });
    });

    describe('attr_set size cap', () => {
      it('rejects an event whose data exceeds the attribute event cap', async () => {
        const run = await createRun();
        await storage.events.create(run.runId, { eventType: 'run_started' });
        await expect(
          storage.events.create(run.runId, {
            eventType: 'attr_set',
            eventData: {
              writer: { type: 'workflow' },
              changes: [{ key: 'big', value: 'x'.repeat(ATTRIBUTE_EVENT_DATA_MAX_BYTES + 1) }],
            },
          }),
        ).rejects.toThrow();
      });
    });

    describe('hook token reclaim', () => {
      it('lets a new run claim a token left behind by a terminal run', async () => {
        const first = await createRun();
        await storage.events.create(first.runId, { eventType: 'run_started' });
        await storage.events.create(first.runId, {
          eventType: 'hook_created',
          correlationId: 'hook-old',
          eventData: { token: 'reused-token' },
        });
        const stale = mockHooksByTokenData.get('reused-token');
        await storage.events.create(first.runId, { eventType: 'run_completed', eventData: {} });
        // Simulate a crash between the terminal commit and the token release.
        mockHooksByTokenData.set('reused-token', stale as MockDoc);

        const second = await createRun();
        await storage.events.create(second.runId, { eventType: 'run_started' });
        const result = await storage.events.create(second.runId, {
          eventType: 'hook_created',
          correlationId: 'hook-new',
          eventData: { token: 'reused-token' },
        });
        expect(result.hook?.runId).toBe(second.runId);
        expect(result.event?.eventType).toBe('hook_created');
      });
    });

    describe('retention', () => {
      async function seedPayloads(retention?: string) {
        const run = await runWithRetention(retention);
        await storage.events.create(run.runId, { eventType: 'run_started' });
        await storage.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: 'step-ret',
          eventData: { stepName: 'work', input: ['step-secret'] },
        });
        await storage.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: 'step-ret',
        });
        return run;
      }

      it('keeps user data under the default retention', async () => {
        const run = await seedPayloads();
        await storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: ['kept'] },
        });
        const stored = (await storage.runs.get(run.runId)) as WorkflowRun;
        expect(stored.output).toEqual(['kept']);
        expect(stored.expiredAt).toBeUndefined();
      });

      it('purges payloads after a zero-retention run finishes, keeping metadata', async () => {
        const run = await seedPayloads(RETENTION_ZERO);
        const finished = await storage.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: ['gone'] },
        });
        expect(finished.run?.status).toBe('completed');

        const stored = (await storage.runs.get(run.runId)) as WorkflowRun;
        expect(stored.status).toBe('completed');
        expect(stored.workflowName).toBe('retention-workflow');
        expect(stored.input).toBeUndefined();
        expect(stored.output).toBeUndefined();
        expect(stored.expiredAt).toBeInstanceOf(Date);

        const step = await storage.steps.get(run.runId, 'step-ret');
        expect(step.input).toBeUndefined();

        const log = (await storage.events.list({ runId: run.runId })).data;
        for (const event of log) {
          expect(JSON.stringify(eventData(event))).not.toMatch(/secret|gone/);
        }
        expect([...mockData.values()].some((doc) => doc.purgePending === true)).toBe(false);
      });

      it('does not let a late step write restore purged data', async () => {
        const run = await seedPayloads(RETENTION_ZERO);
        await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });

        const late = await storage.events.create(run.runId, {
          eventType: 'step_completed',
          correlationId: 'step-ret',
          eventData: { result: ['late-secret'] },
        });
        expect(JSON.stringify(eventData(late.event))).not.toContain('late-secret');
        const step = await storage.steps.get(run.runId, 'step-ret');
        expect(step.status).toBe('completed');
        expect(step.output).toBeUndefined();
        const log = (await storage.events.list({ runId: run.runId })).data;
        expect(JSON.stringify(log.map(eventData))).not.toContain('late-secret');
      });

      it('finishes an interrupted purge on resumePendingPurges', async () => {
        const run = await seedPayloads(RETENTION_ZERO);
        await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });
        // Rewind the purge: payloads back on one step, run flagged pending.
        const stepDoc = [...mockData.values()].find((d) => d.type === 'step') as MockDoc;
        delete stepDoc.purged;
        stepDoc.input = encodeCbor(['step-secret']);
        const runDoc = mockData.get(`run:${run.runId}`) as MockDoc;
        runDoc.purgePending = true;

        expect(await storage.resumePendingPurges()).toBe(1);
        expect((await storage.steps.get(run.runId, 'step-ret')).input).toBeUndefined();
        expect(runDoc.purgePending).toBeUndefined();
        expect(await storage.resumePendingPurges()).toBe(0);
      });

      it('rejects an oversized purge batch gracefully across more than one page', async () => {
        const run = await runWithRetention(RETENTION_ZERO);
        await storage.events.create(run.runId, { eventType: 'run_started' });
        for (let i = 0; i < 120; i++) {
          await storage.events.create(run.runId, {
            eventType: 'step_created',
            correlationId: `bulk-${i}`,
            eventData: { stepName: 'work', input: [`secret-${i}`] },
          });
        }
        await storage.events.create(run.runId, { eventType: 'run_completed', eventData: {} });
        const remaining = [...mockData.values()].filter(
          (d) => d.runId === run.runId && (d.type === 'step' || d.type === 'event') && !d.purged,
        );
        expect(remaining).toHaveLength(0);
      });
    });

    describe('runs.deleteDataMany', () => {
      it('reports each outcome and is idempotent', async () => {
        const running = await createRun();
        await storage.events.create(running.runId, { eventType: 'run_started' });
        const finished = await createRun();
        await storage.events.create(finished.runId, { eventType: 'run_started' });
        await storage.events.create(finished.runId, {
          eventType: 'run_completed',
          eventData: { output: ['out'] },
        });

        const request = {
          runIds: [running.runId, finished.runId, 'wrun_01ARZ3NDEKTSV4RRFFQ69G5FAV'],
        };
        const first = await storage.runs.deleteDataMany!(request);
        expect(first.summary).toMatchObject({
          requested: 3,
          deleted: 1,
          skipped: 1,
          notFound: 1,
          alreadyDeleted: 0,
          failed: 0,
        });
        expect(first.results.map((r) => r.outcome)).toEqual(['skipped', 'deleted', 'not_found']);
        const stored = (await storage.runs.get(finished.runId)) as WorkflowRun;
        expect(stored.output).toBeUndefined();
        const expiredAt = stored.expiredAt;
        expect(expiredAt).toBeInstanceOf(Date);

        const second = await storage.runs.deleteDataMany!({ runIds: [finished.runId] });
        expect(second.results[0]?.outcome).toBe('already_deleted');
        const after = (await storage.runs.get(finished.runId)) as WorkflowRun;
        expect(after.expiredAt).toEqual(expiredAt);
      });
    });

    describe('events.list', () => {
      it('reports the per-run event ceiling', async () => {
        const run = await createRun();
        const page = await storage.events.list({ runId: run.runId });
        expect(page.maxEvents).toBeGreaterThan(0);
      });
    });
  });
});
