import type { Event, EventResult, Storage, WorkflowRun } from '@workflow/world';
import { eventIdToSlot, FIRST_EVENT_SLOT, slotToEventId } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import { expectRejectedWith } from './index.js';

// A getter: suites build their storage in a `beforeAll` that has not run yet
// when `describe` collects.
export type StorageUnderTest = () => Pick<Storage, 'events' | 'runs' | 'steps'>;

type ContractStorage = ReturnType<StorageUnderTest>;

async function createRun(
  storage: ContractStorage,
  attributes?: Record<string, string>,
): Promise<WorkflowRun> {
  const result = await storage.events.create(null, {
    eventType: 'run_created',
    eventData: {
      deploymentId: 'contract-deployment',
      workflowName: 'contract-workflow',
      input: new Uint8Array([0]),
      ...(attributes ? { attributes } : {}),
    },
  });
  if (!result.run) throw new Error('run_created did not return the run');
  return result.run;
}

async function startedRun(storage: ContractStorage): Promise<WorkflowRun> {
  const run = await createRun(storage);
  await storage.events.create(run.runId, { eventType: 'run_started' });
  return run;
}

function stepCreated(stepId: string, input: Uint8Array = new Uint8Array([1])) {
  return {
    eventType: 'step_created' as const,
    correlationId: stepId,
    eventData: { stepName: 'contract-step', input },
  };
}

function committed(result: EventResult): Event {
  if (!result.event) throw new Error('events.create did not return the event');
  return result.event;
}

function slotOf(event: Event): number {
  const slot = eventIdToSlot(event.eventId);
  if (slot === null) throw new Error(`event id ${event.eventId} is not slot-numbered`);
  return slot;
}

async function listAll(
  storage: ContractStorage,
  runId: string,
  resolveData?: 'all' | 'none' | 'skip-step-inputs',
): Promise<Event[]> {
  const events: Event[] = [];
  let cursor: string | null = null;
  do {
    const page = await storage.events.list({
      runId,
      pagination: { limit: 100, ...(cursor ? { cursor } : {}) },
      ...(resolveData ? { resolveData } : {}),
    });
    events.push(...page.data);
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  return events;
}

function expectDenseSlots(events: readonly Event[]): void {
  expect(events.map((e) => e.eventId)).toEqual(
    events.map((_, i) => slotToEventId(FIRST_EVENT_SLOT + i)),
  );
}

function dataOf(event: Event | undefined): Record<string, unknown> {
  if (!event || !('eventData' in event) || !event.eventData) return {};
  return { ...event.eventData };
}

function bytes(value: unknown): number[] {
  if (!(value instanceof Uint8Array)) throw new Error('expected serialized bytes');
  return Array.from(value);
}

/**
 * The stable v5 storage behaviours a World can get wrong with no type error.
 * Every world runs this same suite, so one store cannot drift from the rest.
 */
export function describeStorageContract(getStorage: StorageUnderTest): void {
  describe('slot-numbered event ids', () => {
    it('numbers a run densely from the first slot', async () => {
      const storage = getStorage();
      const run = await startedRun(storage);
      await storage.events.create(run.runId, stepCreated('dense-a'));
      await storage.events.create(run.runId, stepCreated('dense-b'));

      const events = await listAll(storage, run.runId);
      expectDenseSlots(events);
      expect(events.map((e) => e.eventType)).toEqual([
        'run_created',
        'run_started',
        'step_created',
        'step_created',
      ]);
    });

    it('keeps slots unique and dense under concurrent appends', async () => {
      const storage = getStorage();
      const run = await startedRun(storage);

      const width = 20;
      const results = await Promise.all(
        Array.from({ length: width }, (_, i) =>
          storage.events.create(run.runId, stepCreated(`fan-${i}`), { eventCount: 2 }),
        ),
      );
      expect(new Set(results.map((r) => slotOf(committed(r)))).size).toBe(width);

      const events = await listAll(storage, run.runId);
      expect(events).toHaveLength(width + 2);
      expectDenseSlots(events);
    });

    it('bumps a stale write and reports the events it skipped', async () => {
      const storage = getStorage();
      const run = await startedRun(storage);
      // The writer replayed two events while two more landed behind it.
      const staleCount = 2;
      const first = committed(await storage.events.create(run.runId, stepCreated('skip-a')));
      const second = committed(await storage.events.create(run.runId, stepCreated('skip-b')));

      const bumped = await storage.events.create(run.runId, stepCreated('stale'), {
        eventCount: staleCount,
      });

      expect(slotOf(committed(bumped))).toBe(staleCount + 3);
      expect(bumped.events?.map((e) => e.eventId)).toEqual([first.eventId, second.eventId]);
      // A lower bound on what was skipped, not a page read to the end: no cursor.
      expect(bumped.cursor ?? null).toBeNull();
      expect(bumped.hasMore).toBe(false);
    });

    it('reports nothing when the write lands on the slot it asked for', async () => {
      const storage = getStorage();
      const run = await startedRun(storage);

      const fresh = await storage.events.create(run.runId, stepCreated('fresh'), {
        eventCount: 2,
      });
      expect(slotOf(committed(fresh))).toBe(3);
      expect(fresh.events).toBeUndefined();
    });
  });

  describe('step lifecycle', () => {
    it('creates the step on a lazy step_started with exactly one winner', async () => {
      const storage = getStorage();
      const run = await startedRun(storage);

      const lazyStart = () =>
        storage.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: 'lazy',
          eventData: { stepName: 'lazy-step', input: new Uint8Array([1, 2, 3]) },
        });
      const results = await Promise.allSettled([lazyStart(), lazyStart(), lazyStart()]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expectRejectedWith(results, 'EntityConflictError');

      const step = await storage.steps.get(run.runId, 'lazy');
      expect(step.stepName).toBe('lazy-step');
      expect(step.status).toBe('running');

      // Replay needs step_created first, carrying the input alone.
      const events = await listAll(storage, run.runId);
      expectDenseSlots(events);
      expect(events.map((e) => e.eventType)).toEqual([
        'run_created',
        'run_started',
        'step_created',
        'step_started',
      ]);
      expect(bytes(dataOf(events[2]).input)).toEqual([1, 2, 3]);
      expect(dataOf(events[3]).input).toBeUndefined();
    });

    it('refuses step_started on a terminal run but accepts the late outcome', async () => {
      const storage = getStorage();
      const run = await startedRun(storage);
      await storage.events.create(run.runId, stepCreated('late'));
      await storage.events.create(run.runId, { eventType: 'step_started', correlationId: 'late' });
      await storage.events.create(run.runId, { eventType: 'run_cancelled' });

      await expect(
        storage.events.create(run.runId, { eventType: 'step_started', correlationId: 'late' }),
      ).rejects.toMatchObject({ name: 'RunExpiredError' });

      const completed = await storage.events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: 'late',
        eventData: { result: new Uint8Array([9]) },
      });
      expect(committed(completed).eventType).toBe('step_completed');
    });

    it('round-trips serialized run and step errors', async () => {
      const storage = getStorage();
      const run = await startedRun(storage);
      await storage.events.create(run.runId, stepCreated('err'));
      await storage.events.create(run.runId, { eventType: 'step_started', correlationId: 'err' });
      const stepError = new Uint8Array([7, 8, 9]);
      await storage.events.create(run.runId, {
        eventType: 'step_failed',
        correlationId: 'err',
        eventData: { error: stepError },
      });
      const runError = new Uint8Array([4, 5, 6]);
      await storage.events.create(run.runId, {
        eventType: 'run_failed',
        eventData: { error: runError, errorCode: 'USER_ERROR' },
      });

      const failed = await storage.runs.get(run.runId);
      expect(bytes(failed.error)).toEqual(bytes(runError));
      expect(failed.errorCode).toBe('USER_ERROR');
      const step = await storage.steps.get(run.runId, 'err');
      expect(bytes(step.error)).toEqual(bytes(stepError));
    });
  });

  describe('events.list resolveData', () => {
    it("drops only step inputs for 'skip-step-inputs'", async () => {
      const storage = getStorage();
      const run = await startedRun(storage);
      await storage.events.create(run.runId, stepCreated('skip', new Uint8Array([5, 5])));
      await storage.events.create(run.runId, { eventType: 'step_started', correlationId: 'skip' });
      await storage.events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: 'skip',
        eventData: { result: new Uint8Array([6, 6]) },
      });

      const replay = await listAll(storage, run.runId, 'skip-step-inputs');
      expect(replay.map((e) => e.eventType)).toEqual([
        'run_created',
        'run_started',
        'step_created',
        'step_started',
        'step_completed',
      ]);
      // The step name survives: replay matches the step by it.
      expect(dataOf(replay[2]).stepName).toBe('contract-step');
      expect(dataOf(replay[2]).input).toBeUndefined();
      expect(dataOf(replay[3]).input).toBeUndefined();
      expect(bytes(dataOf(replay[4]).result)).toEqual([6, 6]);
      // run_created input is not a step input.
      expect(dataOf(replay[0]).input).toBeDefined();

      const full = await listAll(storage, run.runId, 'all');
      expect(bytes(dataOf(full[2]).input)).toEqual([5, 5]);

      const bare = await listAll(storage, run.runId, 'none');
      expect(dataOf(bare[4]).result).toBeUndefined();
      expectDenseSlots(bare);
    });
  });

  describe('runs', () => {
    it('keeps run_created attributes and applies attr_set changes', async () => {
      const storage = getStorage();
      // Plain keys: reserved `$` keys need allowReservedAttributes.
      const initial = { team: 'core', region: 'iad' };
      const child = await createRun(storage, initial);
      expect(child.attributes).toEqual(initial);

      await storage.events.create(child.runId, { eventType: 'run_started' });
      await storage.events.create(child.runId, {
        eventType: 'attr_set',
        eventData: { writer: { type: 'workflow' }, changes: [{ key: 'tenant', value: 'acme' }] },
      });
      const reread = await storage.runs.get(child.runId);
      expect(reread.attributes).toEqual({ ...initial, tenant: 'acme' });
    });

    it('filters runs.list by one status, several, or none', async () => {
      const storage = getStorage();
      const pending = await createRun(storage);
      const running = await startedRun(storage);

      const ids = async (status: 'running' | ('pending' | 'running')[]) =>
        (await storage.runs.list({ status, pagination: { limit: 100 } })).data.map((r) => r.runId);

      const both = await ids(['pending', 'running']);
      expect(both).toContain(pending.runId);
      expect(both).toContain(running.runId);

      for (const only of [await ids(['running']), await ids('running')]) {
        expect(only).toContain(running.runId);
        expect(only).not.toContain(pending.runId);
      }

      // An empty array matches nothing, not everything.
      expect(await ids([])).toEqual([]);
    });
  });
}
