/**
 * Adversarial unit probes for the transactional event-application core.
 *
 * Drives `applyEvent` directly against a raw in-memory EventStore (the same
 * surface the real DO transaction passes in) so hostile store states can be
 * seeded that the public API cannot produce: ULID-era logs, legacy-spec run
 * entities, and stale eventCount + sinceCursor on the same write.
 */

import type { Event, WorkflowRun } from '@workflow/world';
import { eventIdToSlot, slotToEventId } from '@workflow/world';
import { describe, expect, it } from 'vitest';
import {
  applyEvent,
  EVENT_KEY_PREFIX,
  type EventStore,
  type EventStoreListOptions,
  HOOK_KEY_PREFIX,
  STEP_KEY_PREFIX,
  WAIT_KEY_PREFIX,
} from '../src/apply-event.js';

function rawStore(): { store: EventStore; data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  const store: EventStore = {
    async get<T>(key: string) {
      return data.get(key) as T | undefined;
    },
    async put(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      return data.delete(key);
    },
    async list<T>(options: EventStoreListOptions) {
      let keys = Array.from(data.keys())
        .filter((k) => k.startsWith(options.prefix))
        .sort();
      if (options.startAfter !== undefined) keys = keys.filter((k) => k > options.startAfter!);
      if (options.end !== undefined) keys = keys.filter((k) => k < options.end!);
      if (options.reverse) keys = keys.reverse();
      if (options.limit !== undefined) keys = keys.slice(0, options.limit);
      return new Map(keys.map((k) => [k, data.get(k) as T]));
    },
  };
  return { store, data };
}

const RUN_ID = 'wrun_audit';
const now = () => new Date();

function seedRun(data: Map<string, unknown>, overrides: Partial<WorkflowRun> = {}): void {
  data.set('run', {
    runId: RUN_ID,
    deploymentId: 'dep-1',
    workflowName: 'audit',
    specVersion: 4,
    input: [],
    status: 'running',
    attributes: {},
    startedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  });
}

function seedStep(data: Map<string, unknown>, stepId: string): void {
  data.set(`${STEP_KEY_PREFIX}${stepId}`, {
    runId: RUN_ID,
    stepId,
    stepName: 'audit-step',
    status: 'running',
    input: [],
    attempt: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

function seedSlotEvents(data: Map<string, unknown>, count: number): void {
  for (let i = 1; i <= count; i++) {
    const eventId = slotToEventId(i);
    data.set(`${EVENT_KEY_PREFIX}${eventId}`, {
      runId: RUN_ID,
      eventId,
      eventType: i === 1 ? 'run_created' : 'run_started',
      createdAt: new Date(),
      specVersion: 4,
    } as Event);
  }
}

async function apply(store: EventStore, data: Record<string, unknown>, extra = {}) {
  return applyEvent(store, { runId: RUN_ID, data: data as never, now: now(), ...extra });
}

describe('audit: LEGACY_RUN_NOT_SUPPORTED coverage across entry points', () => {
  // A v4-era world-cloudflare event key: raw ULID, no slot prefix.
  const ULID_EVENT_ID = '01J8G2ZK9QW3E4R5T6Y7U8I9O0';

  function seedUlidLog(data: Map<string, unknown>): void {
    seedRun(data, { specVersion: undefined as never });
    data.set(`${EVENT_KEY_PREFIX}${ULID_EVENT_ID}`, {
      runId: RUN_ID,
      eventId: ULID_EVENT_ID,
      eventType: 'run_started',
      createdAt: new Date(),
    });
    seedStep(data, 's1');
  }

  const attempts: Array<[string, Record<string, unknown>]> = [
    // step_completed skips run validation entirely: only the baseSlot probe
    // stands between it and appending into a ULID log.
    [
      'step_completed',
      { eventType: 'step_completed', correlationId: 's1', eventData: { result: 1 } },
    ],
    [
      'step_retrying',
      { eventType: 'step_retrying', correlationId: 's1', eventData: { error: 'x' } },
    ],
    ['run_cancelled', { eventType: 'run_cancelled' }],
    ['run_started', { eventType: 'run_started' }],
    [
      'wait_created',
      {
        eventType: 'wait_created',
        correlationId: 'w1',
        eventData: { resumeAt: new Date(Date.now() + 1000) },
      },
    ],
    ['hook_received', { eventType: 'hook_received', correlationId: 'h1' }],
  ];

  for (const [label, event] of attempts) {
    it(`refuses ${label} on a ULID-numbered log without writing`, async () => {
      const { store, data } = rawStore();
      seedUlidLog(data);
      const before = new Map(data);
      const outcome = await apply(store, event);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.code).toBe('LEGACY_RUN_NOT_SUPPORTED');
      expect(data).toEqual(before);
    });
  }

  it('refuses events on a legacy-spec run even when its log is empty', async () => {
    const { store, data } = rawStore();
    seedRun(data, { specVersion: undefined as never });
    const outcome = await apply(store, { eventType: 'run_cancelled' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.code).toBe('LEGACY_RUN_NOT_SUPPORTED');
  });

  it('characterizes the skip-run-validation hole: step_completed on a legacy-spec run with an empty log', async () => {
    // Only reachable if a legacy run kept a per-key step but lost every
    // event, which the v2 migration cannot produce (v1 kept aggregate keys,
    // v2 kept ULID event keys). Documented as theoretical.
    const { store, data } = rawStore();
    seedRun(data, { specVersion: undefined as never });
    seedStep(data, 's1');
    const outcome = await apply(store, {
      eventType: 'step_completed',
      correlationId: 's1',
      eventData: { result: 1 },
    });
    // step_completed bypasses the run-level legacy check (skipRunValidation)
    // and the log-level check passes on an empty log, so the write lands.
    // Unreachable via the real migration path; if the state ever becomes
    // reachable this assertion should flip to a LEGACY refusal.
    expect(outcome.ok).toBe(true);
  });
});

describe('audit: eventPage precedence with a REAL bump (stale eventCount + sinceCursor)', () => {
  it('sinceCursor delta wins over the skipped-span report and includes the committed event', async () => {
    const { store, data } = rawStore();
    seedRun(data);
    seedSlotEvents(data, 4);

    // Writer replayed only 1 event (stale) and last saw cursor slot 2.
    const outcome = await apply(
      store,
      {
        eventType: 'wait_created',
        correlationId: 'w9',
        eventData: { resumeAt: new Date(Date.now() + 1000) },
      },
      { eventCount: 1, sinceCursor: slotToEventId(2) },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(eventIdToSlot(outcome.event!.eventId)).toBe(5); // bumped from 2 to 5
    // Delta semantics (world-local): strictly after the cursor, INCLUDING the
    // committed event. The report would have been slots 2..4 without slot 5.
    expect(outcome.eventPage?.events.map((e) => eventIdToSlot(e.eventId))).toEqual([3, 4, 5]);
    expect(outcome.eventPage?.hasMore).toBe(false);
    expect(outcome.eventPage?.cursor).toBeNull(); // events.list: null cursor when !hasMore
  });

  it('without sinceCursor the report covers exactly the skipped span, cursor null', async () => {
    const { store, data } = rawStore();
    seedRun(data);
    seedSlotEvents(data, 4);

    const outcome = await apply(
      store,
      {
        eventType: 'wait_created',
        correlationId: 'w9',
        eventData: { resumeAt: new Date(Date.now() + 1000) },
      },
      { eventCount: 1 },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(eventIdToSlot(outcome.event!.eventId)).toBe(5);
    // Report excludes the committed event: slots 2..4 only.
    expect(outcome.eventPage?.events.map((e) => eventIdToSlot(e.eventId))).toEqual([2, 3, 4]);
    expect(outcome.eventPage?.cursor).toBeNull();
    expect(outcome.eventPage?.hasMore).toBe(false);
  });

  it('eventCount 0 reports the full span (deliberate world-local divergence)', async () => {
    const { store, data } = rawStore();
    seedRun(data);
    seedSlotEvents(data, 2);
    const outcome = await apply(
      store,
      {
        eventType: 'wait_created',
        correlationId: 'w9',
        eventData: { resumeAt: new Date(Date.now() + 1000) },
      },
      { eventCount: 0 },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(eventIdToSlot(outcome.event!.eventId)).toBe(3);
    // world-local suppresses the report for askedFor 0; an empty snapshot
    // still deserves the span it skipped: slots 1..2.
    expect(outcome.eventPage?.events.map((e) => eventIdToSlot(e.eventId))).toEqual([1, 2]);
    expect(outcome.eventPage?.cursor).toBeNull();
    expect(outcome.eventPage?.hasMore).toBe(false);
  });

  it('a negative eventCount clamps to 0 and reports the same full span', async () => {
    const { store, data } = rawStore();
    seedRun(data);
    seedSlotEvents(data, 2);
    const outcome = await apply(
      store,
      {
        eventType: 'wait_created',
        correlationId: 'w9',
        eventData: { resumeAt: new Date(Date.now() + 1000) },
      },
      { eventCount: -4 },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(eventIdToSlot(outcome.event!.eventId)).toBe(3);
    expect(outcome.eventPage?.events.map((e) => eventIdToSlot(e.eventId))).toEqual([1, 2]);
    expect(outcome.eventPage?.cursor).toBeNull();
    expect(outcome.eventPage?.hasMore).toBe(false);
  });
});

describe('audit: hook delivery after a terminal event is refused in the same store', () => {
  it('refuses hook_received once run_completed committed, leaving no event row', async () => {
    const { store, data } = rawStore();
    seedRun(data);
    seedSlotEvents(data, 2);
    data.set(`${HOOK_KEY_PREFIX}h1`, {
      runId: RUN_ID,
      hookId: 'h1',
      token: 'tok-h1',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Terminal transition: commits the event and releases the hook in the
    // same transaction the DO would run.
    const completed = await apply(store, {
      eventType: 'run_completed',
      eventData: { output: [] },
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(eventIdToSlot(completed.event!.eventId)).toBe(3);
    expect(completed.releasedHooks).toEqual([{ hookId: 'h1', token: 'tok-h1' }]);

    // The late delivery is refused and appends nothing.
    const received = await apply(store, {
      eventType: 'hook_received',
      correlationId: 'h1',
      eventData: { payload: [] },
    });
    expect(received.ok).toBe(false);
    if (!received.ok) expect(received.code).toBe('HOOK_NOT_FOUND');
    const eventTypes = Array.from(data.entries())
      .filter(([key]) => key.startsWith(EVENT_KEY_PREFIX))
      .map(([, value]) => (value as Event).eventType);
    expect(eventTypes.filter((t) => t === 'hook_received')).toHaveLength(0);
    expect(eventTypes).toHaveLength(3);
  });

  it('refuses wait_completed once run_completed committed, leaving no event row', async () => {
    const { store, data } = rawStore();
    seedRun(data);
    seedSlotEvents(data, 2);
    data.set(`${WAIT_KEY_PREFIX}w1`, {
      waitId: `${RUN_ID}-w1`,
      runId: RUN_ID,
      status: 'waiting',
      resumeAt: new Date(Date.now() + 1000),
      createdAt: new Date(),
      updatedAt: new Date(),
      specVersion: 4,
    });

    // Terminal transition: commits the event and deletes the wait entity in
    // the same transaction the DO would run.
    const completed = await apply(store, {
      eventType: 'run_completed',
      eventData: { output: [] },
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    expect(eventIdToSlot(completed.event!.eventId)).toBe(3);
    expect(data.has(`${WAIT_KEY_PREFIX}w1`)).toBe(false);

    // The late completion is refused and appends nothing.
    const late = await apply(store, {
      eventType: 'wait_completed',
      correlationId: 'w1',
      eventData: {},
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.code).toBe('WAIT_NOT_FOUND');
    const eventTypes = Array.from(data.entries())
      .filter(([key]) => key.startsWith(EVENT_KEY_PREFIX))
      .map(([, value]) => (value as Event).eventType);
    expect(eventTypes.filter((t) => t === 'wait_completed')).toHaveLength(0);
    expect(eventTypes).toHaveLength(3);
  });
});

describe('audit: guard failures allocate no slot (density under rejection)', () => {
  it('keeps the log dense after a rejected write', async () => {
    const { store, data } = rawStore();
    seedRun(data);
    seedSlotEvents(data, 2);

    // Rejected: step does not exist.
    const rejected = await apply(store, {
      eventType: 'step_completed',
      correlationId: 'ghost',
      eventData: { result: 1 },
    });
    expect(rejected.ok).toBe(false);

    // Next accepted write must land on slot 3, not 4.
    const accepted = await apply(store, {
      eventType: 'wait_created',
      correlationId: 'w1',
      eventData: { resumeAt: new Date(Date.now() + 1000) },
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(eventIdToSlot(accepted.event!.eventId)).toBe(3);
  });
});
