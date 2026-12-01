import { execSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { asEventRequest } from '@fantasticfour/testing';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
} from '@workflow/errors';
import type { WorkflowRun } from '@workflow/world';
import {
  eventIdToSlot,
  slotToEventId,
  SPEC_VERSION_MAX_SUPPORTED,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import postgres from 'postgres';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { createClient } from '../src/drizzle/index.js';
import { createRunUpdateSubscriber } from '../src/notify.js';
import { createEventsStorage, createRunsStorage } from '../src/storage.js';

type EventsStorage = ReturnType<typeof createEventsStorage>;

/** First five-char SQLSTATE found on the error or its cause chain. */
function pgCode(err: unknown): string | undefined {
  let e = err as { code?: unknown; cause?: unknown } | undefined;
  while (e) {
    if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
    e = e.cause as typeof e;
  }
  return undefined;
}

async function createRun(events: EventsStorage, runId?: string): Promise<WorkflowRun> {
  const result = await events.create(runId ?? null, {
    eventType: 'run_created',
    eventData: { deploymentId: 'audit-deploy', workflowName: 'audit-wf', input: [] },
  });
  if (!result.run) throw new Error('Expected run to be created');
  return result.run;
}

describe('Adversarial audit (Postgres integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let dbUrl: string;
  let sql: ReturnType<typeof postgres>;
  let sqlB: ReturnType<typeof postgres>;
  let drizzle: ReturnType<typeof createClient>;
  let drizzleB: ReturnType<typeof createClient>;
  let events: EventsStorage;
  let eventsB: EventsStorage;
  let runs: ReturnType<typeof createRunsStorage>;

  beforeAll(async () => {
    vi.stubEnv('WORKFLOW_SPEC_VERSION', '8');
    container = await new PostgreSqlContainer('postgres:15-alpine').start();
    dbUrl = container.getConnectionUri();
    execSync('pnpm db:push', {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: { ...process.env, WORKFLOW_POSTGRES_URL: dbUrl, DATABASE_URL: dbUrl },
    });
    sql = postgres(dbUrl);
    sqlB = postgres(dbUrl);
    drizzle = createClient(sql);
    drizzleB = createClient(sqlB);
    events = createEventsStorage(drizzle);
    eventsB = createEventsStorage(drizzleB);
    runs = createRunsStorage(drizzle);
  }, 180_000);

  beforeEach(async () => {
    await sql`TRUNCATE TABLE workflow.workflow_in_band_fences, workflow.workflow_events, workflow.workflow_event_slots, workflow.workflow_steps, workflow.workflow_hooks, workflow.workflow_waits, workflow.workflow_runs, workflow.workflow_stream_chunks RESTART IDENTITY CASCADE`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await sql?.end({ timeout: 5 });
    await sqlB?.end({ timeout: 5 });
    await container?.stop();
  });

  it.each([
    { specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR, mode: 'single' },
    { specVersion: SPEC_VERSION_RATE_LIMITS, mode: 'batch' },
  ])(
    'accepts a late in-band wait completion via $mode on spec $specVersion',
    async ({ specVersion, mode }) => {
      const { run } = await events.create(null, {
        eventType: 'run_created',
        specVersion,
        eventData: { deploymentId: 'audit-deploy', workflowName: 'audit-wf', input: [] },
      });
      if (!run) throw new Error('Run was not created');
      const { runId } = run;
      for (const correlationId of ['late', 'already-completed']) {
        await events.create(runId, {
          eventType: 'wait_created',
          correlationId,
          eventData: { resumeAt: new Date(0) },
        });
      }
      const earlier = { eventType: 'wait_completed' as const, correlationId: 'already-completed' };
      await events.create(runId, earlier, { inBand: true, expectedSeqInBand: 1 });
      await events.create(runId, { eventType: 'run_cancelled' });
      const snapshot = { seq: 5, seqInBand: 2 };
      expect((await events.list({ runId })).snapshot).toEqual(snapshot);

      const late = { eventType: 'wait_completed' as const, correlationId: 'late' };
      const stale = { inBand: true, expectedSeqInBand: 1, eventCount: 5 };
      const fresh = { ...stale, expectedSeqInBand: 2 };
      const occurredAt = new Date();
      const event = {
        eventId: slotToEventId(6),
        eventType: 'wait_completed',
        createdAt: occurredAt,
      };
      if (mode === 'batch') {
        const createBatch = events.createBatch;
        if (!createBatch) throw new Error('Event batches are unavailable');
        await expect(createBatch(runId, [{ event: late }], stale)).rejects.toMatchObject({
          name: 'InBandSupersededError',
        });
        await expect(createBatch(runId, [{ event: late }])).resolves.toMatchObject({
          allocated: 0,
          results: [{ status: 409, error: 'wait-completion-in-band-only' }],
        });
        await expect(
          createBatch(runId, [{ event: late, occurredAt }, { event: earlier }], fresh),
        ).resolves.toMatchObject({
          allocated: 1,
          results: [{ status: 200, event }, { status: 409 }],
        });
        await expect(
          createBatch(runId, [{ event: late }], { ...fresh, expectedSeqInBand: 3, eventCount: 6 }),
        ).resolves.toMatchObject({ allocated: 0, results: [{ status: 409 }] });
      } else {
        await expect(events.create(runId, late, stale)).rejects.toMatchObject({
          name: 'InBandSupersededError',
        });
        await expect(events.create(runId, late)).rejects.toMatchObject({
          status: 409,
          code: 'wait-completion-in-band-only',
        });
        await expect(events.create(runId, earlier, fresh)).rejects.toBeInstanceOf(
          EntityConflictError,
        );
        await expect(events.create(runId, late, { ...fresh, occurredAt })).resolves.toMatchObject({
          event,
        });
        await expect(
          events.create(runId, late, { ...fresh, expectedSeqInBand: 3 }),
        ).rejects.toBeInstanceOf(EntityConflictError);
      }

      const page = await events.list({ runId });
      expect(page.snapshot).toEqual({ seq: 6, seqInBand: 3 });
      expect(page.data.filter((item) => item.eventType === 'wait_completed')).toHaveLength(2);
    },
  );

  it('refuses a spec 9 wait creation racing a terminal transition', async () => {
    const { run } = await events.create(null, {
      eventType: 'run_created',
      specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
      eventData: { deploymentId: 'audit-deploy', workflowName: 'audit-wf', input: [] },
    });
    if (!run) throw new Error('Run was not created');
    const correlationId = 'late-creation';
    let created: Promise<unknown> | undefined;
    await sql.begin(async (tx) => {
      await tx`UPDATE workflow.workflow_runs SET status = 'cancelled' WHERE id = ${run.runId}`;
      created = eventsB
        .create(
          run.runId,
          { eventType: 'wait_created', correlationId, eventData: { resumeAt: new Date(0) } },
          { inBand: true, expectedSeqInBand: 1 },
        )
        .catch((error: unknown) => error);
      expect(await Promise.race([created, delay(500, 'blocked')])).toBe('blocked');
    });
    expect(await created).toBeInstanceOf(EntityConflictError);
    const page = await events.list({ runId: run.runId });
    expect(page.snapshot).toEqual({ seq: 1, seqInBand: 1 });
    expect(page.data.map(({ eventType }) => eventType)).toEqual(['run_created']);
  }, 30_000);

  it('allocates dense slots in repeated 64-way appends', async () => {
    const width = 64;
    const run = await createRun(events);
    for (let round = 0; round < 3; round++) {
      const eventCount = 1 + round * width;
      const results = await Promise.all(
        Array.from({ length: width }, (_, i) =>
          (i % 2 === 0 ? events : eventsB).create(
            run.runId,
            {
              eventType: 'step_created',
              correlationId: `contention-${round}-${i}`,
              eventData: { stepName: 'contention-step', input: new Uint8Array([1]) },
            },
            { eventCount },
          ),
        ),
      );
      const slots = results.map((result) => {
        if (!result.event) throw new Error('Append did not return its event');
        return eventIdToSlot(result.event.eventId);
      });
      expect(new Set(slots)).toEqual(
        new Set(Array.from({ length: width }, (_, i) => eventCount + i + 1)),
      );
    }
    const page = await events.list({ runId: run.runId, pagination: { limit: 200 } });
    expect(page.hasMore).toBe(false);
    expect(page.data.map((event) => eventIdToSlot(event.eventId))).toEqual(
      Array.from({ length: 1 + 3 * width }, (_, i) => i + 1),
    );
  }, 60_000);

  // Documented boundary (matches world-mysql adversarial test C): an
  // out-of-band wait_created for a nonexistent run mints a wevt_ ULID; a
  // later run_created opens slot mode, and nextSlotId's CAST of the ULID
  // body must crash loudly (22P02) forever rather than misnumber the log.
  it('A. an event created before its run makes later slot allocation crash loudly, not corrupt', async () => {
    const runId = `wrun_${ulid()}`;
    const pre = await events.create(runId, {
      eventType: 'wait_created',
      correlationId: 'audit-pre-wait',
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    });
    expect(pre.event?.eventId.startsWith('wevt_')).toBe(true);

    await createRun(events, runId);

    const rowsBefore =
      await sql`SELECT id FROM workflow.workflow_events WHERE run_id = ${runId} ORDER BY id`;

    // The wevt_ row sorts above every evnt_ row, so the slot subquery CASTs
    // the ULID body: 22P02 invalid_text_representation, loudly, every time.
    for (const corr of ['audit-post-1', 'audit-post-2']) {
      const err = await events
        .create(runId, {
          eventType: 'wait_created',
          correlationId: corr,
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err, 'slot allocation should crash on the ULID row').not.toBeNull();
      expect(pgCode(err)).toBe('22P02');
    }

    // Loud, not corrupt: no event row landed, no fabricated slot ids.
    const rowsAfter =
      await sql`SELECT id FROM workflow.workflow_events WHERE run_id = ${runId} ORDER BY id`;
    expect(rowsAfter.map((r) => r.id)).toEqual(rowsBefore.map((r) => r.id));
  }, 60_000);

  // Density under a real two-connection race: the slot is computed inside
  // the INSERT with ON CONFLICT DO NOTHING + RETURNING, so 24 concurrent
  // appends from two raw pg connections must produce slots 2..25 exactly.
  it('B. concurrent appends from two connections stay dense with no holes or duplicates', async () => {
    const run = await createRun(events);
    const writers: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      writers.push(
        events.create(run.runId, {
          eventType: 'step_created',
          correlationId: `audit-a-${i}`,
          eventData: { stepName: 'audit-step', input: [] },
        }),
      );
      writers.push(
        eventsB.create(run.runId, {
          eventType: 'step_created',
          correlationId: `audit-b-${i}`,
          eventData: { stepName: 'audit-step', input: [] },
        }),
      );
    }
    const settled = await Promise.allSettled(writers);
    const failures = settled.filter((s) => s.status === 'rejected');
    expect(failures).toEqual([]);

    const rows =
      await sql`SELECT id FROM workflow.workflow_events WHERE run_id = ${run.runId} ORDER BY id`;
    const slots = rows.map((r) => eventIdToSlot(String(r.id)));
    expect(slots).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  }, 60_000);

  describe('waitForTerminalStatus', () => {
    let runs: ReturnType<typeof createRunsStorage>;

    beforeAll(() => {
      const subscriber = createRunUpdateSubscriber(sql);
      runs = createRunsStorage(drizzle, subscriber);
    });

    it('C1. abort mid-wake returns the latest snapshot promptly instead of hanging', async () => {
      process.env.WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS = '60000';
      try {
        const run = await createRun(events);
        const controller = new AbortController();
        const wait = runs.waitForTerminalStatus?.(run.runId, {
          timeoutMs: 30_000,
          signal: controller.signal,
        });
        await delay(300);
        const t0 = Date.now();
        controller.abort();
        const result = await wait;
        expect(Date.now() - t0).toBeLessThan(2_000);
        expect(result?.status).toBe('pending');
      } finally {
        delete process.env.WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS;
      }
    }, 40_000);

    it('C2. two waiters on the same run both wake on the NOTIFY, not the backstop', async () => {
      process.env.WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS = '60000';
      try {
        const run = await createRun(events);
        const w1 = runs.waitForTerminalStatus?.(run.runId, { timeoutMs: 30_000 });
        const w2 = runs.waitForTerminalStatus?.(run.runId, { timeoutMs: 30_000 });
        await delay(300);
        const t0 = Date.now();
        await events.create(run.runId, asEventRequest({ eventType: 'run_started' }));
        await events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        });
        const [r1, r2] = await Promise.all([w1, w2]);
        expect(Date.now() - t0).toBeLessThan(10_000);
        expect(r1?.status).toBe('completed');
        expect(r2?.status).toBe('completed');
      } finally {
        delete process.env.WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS;
      }
    }, 40_000);

    it('C3. a killed LISTEN connection degrades the waiter to polling instead of hanging', async () => {
      process.env.WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS = '500';
      try {
        const run = await createRun(events);
        const wait = runs.waitForTerminalStatus?.(run.runId, { timeoutMs: 20_000 });
        await delay(500); // let the LISTEN connection establish

        // Kill the backend whose last statement was the LISTEN.
        const killed = await sqlB`
          SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity
          WHERE pid <> pg_backend_pid() AND query ILIKE 'listen%'`;
        expect(killed.length).toBeGreaterThanOrEqual(1);
        await delay(300);

        const t0 = Date.now();
        await eventsB.create(run.runId, asEventRequest({ eventType: 'run_started' }));
        await eventsB.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        });
        const result = await wait;
        // The 500ms backstop re-read must carry the waiter home even if the
        // NOTIFY wake is gone.
        expect(Date.now() - t0).toBeLessThan(5_000);
        expect(result?.status).toBe('completed');
      } finally {
        delete process.env.WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS;
      }
    }, 40_000);
  });

  describe('hook_received linearization', () => {
    async function createRunWithHook(): Promise<{ runId: string; hookId: string }> {
      const run = await createRun(events);
      const hookId = `audit-h-${ulid()}`;
      await events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token: `audit-t-${ulid()}` },
      });
      await events.create(run.runId, asEventRequest({ eventType: 'run_started' }));
      return { runId: run.runId, hookId };
    }

    it('D1. hook_received blocks on an uncommitted terminal UPDATE and sees the post-commit status', async () => {
      const { runId, hookId } = await createRunWithHook();
      let received: Promise<unknown> | undefined;
      let midTransactionState: unknown;
      await sql.begin(async (tx) => {
        await tx`UPDATE workflow.workflow_runs SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = ${runId}`;
        // The unlocked existence pre-check passes (hook row still there), so
        // this delivery must park on the FOR UPDATE run-row lock.
        received = eventsB
          .create(runId, {
            eventType: 'hook_received',
            correlationId: hookId,
            eventData: { payload: [] },
          })
          .then(
            () => 'delivered',
            (e: unknown) => e,
          );
        midTransactionState = await Promise.race([received, delay(500).then(() => 'blocked')]);
        // Returning commits the terminal transition.
      });
      expect(midTransactionState, 'delivery must wait for the in-flight terminal tx').toBe(
        'blocked',
      );
      const outcome = await received;
      expect(outcome).toBeInstanceOf(RunExpiredError);
      // The sealed log stayed sealed: no hook_received row exists.
      const rows =
        await sql`SELECT id FROM workflow.workflow_events WHERE run_id = ${runId} AND type = 'hook_received'`;
      expect(rows.length).toBe(0);
    }, 60_000);

    it('D2. racing hook_received against run_completed never lands a delivery behind the terminal event', async () => {
      for (let i = 0; i < 10; i++) {
        const { runId, hookId } = await createRunWithHook();
        const [receivedResult, completedResult] = await Promise.allSettled([
          events.create(runId, {
            eventType: 'hook_received',
            correlationId: hookId,
            eventData: { payload: [] },
          }),
          eventsB.create(runId, { eventType: 'run_completed', eventData: { output: [] } }),
        ]);
        expect(completedResult.status).toBe('fulfilled');
        if (receivedResult.status === 'rejected') {
          const err = receivedResult.reason as Error;
          expect(
            err instanceof RunExpiredError || err instanceof HookNotFoundError,
            `iteration ${i}: unexpected rejection ${String(err)}`,
          ).toBe(true);
        } else {
          const receivedEvent = receivedResult.value.event;
          if (!receivedEvent) throw new Error('fulfilled hook_received carried no event');
          const receivedSlot = eventIdToSlot(receivedEvent.eventId);
          const rows =
            await sql`SELECT id FROM workflow.workflow_events WHERE run_id = ${runId} AND type = 'run_completed'`;
          const completedSlot = eventIdToSlot(String(rows[0].id));
          expect(
            receivedSlot,
            `iteration ${i}: hook_received landed after the terminal event`,
          ).toBeLessThan(completedSlot ?? Number.NEGATIVE_INFINITY);
        }
      }
    }, 120_000);

    it('D3. racing hook_received against hook_disposed keeps the delivery ahead of the disposal or refuses it', async () => {
      for (let i = 0; i < 10; i++) {
        const { runId, hookId } = await createRunWithHook();
        const [receivedResult, disposedResult] = await Promise.allSettled([
          events.create(runId, {
            eventType: 'hook_received',
            correlationId: hookId,
            eventData: { payload: [] },
          }),
          eventsB.create(
            runId,
            asEventRequest({ eventType: 'hook_disposed', correlationId: hookId }),
          ),
        ]);
        expect(disposedResult.status).toBe('fulfilled');
        if (receivedResult.status === 'fulfilled') {
          const receivedEvent = receivedResult.value.event;
          if (!receivedEvent) throw new Error('fulfilled hook_received carried no event');
          const receivedSlot = eventIdToSlot(receivedEvent.eventId);
          const rows =
            await sql`SELECT id FROM workflow.workflow_events WHERE run_id = ${runId} AND type = 'hook_disposed'`;
          const disposedSlot = eventIdToSlot(String(rows[0].id));
          expect(
            receivedSlot,
            `iteration ${i}: hook_received landed after the disposal`,
          ).toBeLessThan(disposedSlot ?? Number.NEGATIVE_INFINITY);
        } else {
          expect(receivedResult.reason).toBeInstanceOf(HookNotFoundError);
        }
      }
    }, 120_000);

    it('D4. wait_completed blocks on an uncommitted terminal UPDATE and is refused post-commit', async () => {
      const run = await createRun(events);
      const waitCorrelationId = `audit-wait-${ulid()}`;
      await events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: waitCorrelationId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });
      await events.create(run.runId, asEventRequest({ eventType: 'run_started' }));

      let completed: Promise<unknown> | undefined;
      let midTransactionState: unknown;
      await sql.begin(async (tx) => {
        await tx`UPDATE workflow.workflow_runs SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = ${run.runId}`;
        // The delivery must park on the FOR UPDATE run row lock held here.
        completed = eventsB
          .create(
            run.runId,
            asEventRequest({ eventType: 'wait_completed', correlationId: waitCorrelationId }),
          )
          .then(
            () => 'delivered',
            (e: unknown) => e,
          );
        midTransactionState = await Promise.race([completed, delay(500).then(() => 'blocked')]);
        // Returning commits the terminal transition.
      });
      expect(midTransactionState, 'delivery must wait for the in-flight terminal tx').toBe(
        'blocked',
      );
      const outcome = await completed;
      // EntityConflictError, not RunExpiredError: core's wakeUpRun folds any
      // other refusal into an AggregateError for the caller.
      expect(outcome).toBeInstanceOf(EntityConflictError);
      // The sealed log stayed sealed and the wait entity was not consumed.
      const rows =
        await sql`SELECT id FROM workflow.workflow_events WHERE run_id = ${run.runId} AND type = 'wait_completed'`;
      expect(rows.length).toBe(0);
      const waitRows =
        await sql`SELECT status FROM workflow.workflow_waits WHERE wait_id = ${`${run.runId}-${waitCorrelationId}`}`;
      expect(waitRows.length).toBe(1);
      expect(String(waitRows[0].status)).toBe('waiting');
    }, 60_000);
  });

  // Migration 0007 against a database that already holds 4.x rows: the
  // legacy run stays readable, its appends stay ULID-numbered, and a fresh
  // run slots from 1.
  it('E. migration 0007 upgrades a database with 4.x data in place', async () => {
    await sql.unsafe('CREATE DATABASE legacy_audit');
    const legacyUrl = dbUrl.replace(/\/[^/]*$/, '/legacy_audit');
    const lsql = postgres(legacyUrl, { max: 4 });
    try {
      // Provision the pre-v5 schema the way a 4.x deployment would have:
      // migrations 0000-0006 applied and recorded in the ledger.
      await lsql.unsafe('CREATE SCHEMA IF NOT EXISTS "workflow"');
      await lsql.unsafe(
        'CREATE TABLE IF NOT EXISTS "workflow"."__migrations" ("tag" text PRIMARY KEY, "applied_at" timestamp DEFAULT now() NOT NULL)',
      );
      const preV5 = [
        '0000_cheerful_kylun.sql',
        '0001_sudden_wilson_fisk.sql',
        '0002_outbox_and_notify.sql',
        '0003_events_occurred_at.sql',
        '0004_hooks_token_unique_stream_run_id.sql',
        '0005_runs_state_updated_at.sql',
        '0006_events_entity_creation_unique.sql',
      ];
      const migDir = join(process.cwd(), 'src', 'drizzle', 'migrations');
      for (const file of preV5) {
        const text = await readFile(join(migDir, file), 'utf8');
        if (file.startsWith('0006')) {
          // CONCURRENTLY refuses transaction blocks; statement by statement.
          const statements = text
            .split('\n')
            .filter((line) => !line.trim().startsWith('--'))
            .join('\n')
            .split(';')
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          for (const statement of statements) await lsql.unsafe(statement);
        } else {
          await lsql.unsafe(text);
        }
        await lsql`INSERT INTO workflow.__migrations (tag) VALUES (${file.replace(/\.sql$/, '')})`;
      }

      // Seed 4.x-shaped data: a running run with ULID events, a step, a hook.
      const legacyRunId = `wrun_${ulid()}`;
      await lsql`INSERT INTO workflow.workflow_runs (id, deployment_id, status, name, input, spec_version, state_updated_at)
        VALUES (${legacyRunId}, 'legacy-deploy', 'running', 'legacy-wf', '[]'::jsonb, 4, 1)`;
      const legacyEventIds = [`wevt_${ulid()}`, `wevt_${ulid()}`];
      await lsql`INSERT INTO workflow.workflow_events (id, type, run_id, payload, spec_version)
        VALUES (${legacyEventIds[0]}, 'run_created', ${legacyRunId}, ${lsql.json({ deploymentId: 'legacy-deploy', workflowName: 'legacy-wf', input: [] })}, 4),
               (${legacyEventIds[1]}, 'run_started', ${legacyRunId}, NULL, 4)`;
      await lsql`INSERT INTO workflow.workflow_steps (run_id, step_id, step_name, status, attempt, input_cbor, spec_version)
        VALUES (${legacyRunId}, 'legacy-step', 'legacy', 'running', 1, '\\x'::bytea, 4)`;
      await lsql`INSERT INTO workflow.workflow_hooks (run_id, hook_id, token, owner_id, project_id, environment, spec_version)
        VALUES (${legacyRunId}, 'legacy-hook', 'legacy-token', '', '', '', 4)`;

      // The upgrade: the real setup CLI applies both v5 migrations.
      execSync('pnpm db:push', {
        stdio: 'inherit',
        cwd: process.cwd(),
        env: { ...process.env, WORKFLOW_POSTGRES_URL: legacyUrl, DATABASE_URL: legacyUrl },
      });
      const tags = await lsql`SELECT tag FROM workflow.__migrations ORDER BY tag`;
      expect(tags.length).toBe(15);
      expect(String(tags[7].tag)).toBe('0007_workflow_v5_slots');
      expect(String(tags[8].tag)).toBe('0008_stable_v5');
      expect(String(tags[9].tag)).toBe('0009_atomic_start_hook');
      expect(String(tags[10].tag)).toBe('0010_in_band_fences');
      expect(String(tags[11].tag)).toBe('0011_stream_write_locks');
      expect(String(tags[12].tag)).toBe('0012_snapshots');
      expect(String(tags[13].tag)).toBe('0013_rate_limits');
      expect(String(tags[14].tag)).toBe('0014_hook_resume_dedup');

      const ldrizzle = createClient(lsql);
      const lruns = createRunsStorage(ldrizzle);
      const levents = createEventsStorage(ldrizzle);

      const admitted = await levents.create(null, {
        eventType: 'run_created',
        specVersion: 10,
        eventData: {
          workflowName: 'upgraded',
          deploymentId: 'upgrade',
          input: new Uint8Array([1]),
          startHook: { token: 'post-migration-start-hook' },
        },
      });
      expect(admitted.run?.startHook?.hookId).toMatch(/^hook_/);
      if (!admitted.run) throw new Error('Expected a migrated run');
      const reservation = await levents.create(
        admitted.run.runId,
        {
          eventType: 'rate_created',
          correlationId: 'post-migration-rate',
          eventData: {
            key: 'post-migration',
            limit: 1,
            periodMs: 1000,
            expiresAt: new Date(Date.now() + 60_000),
          },
        },
        { inBand: true, expectedSeqInBand: 1 },
      );
      expect(reservation.event?.eventType).toBe('rate_acquired');

      // Seeded legacy run is readable post-migration.
      const legacyRun = await lruns.get(legacyRunId);
      expect(legacyRun.workflowName).toBe('legacy-wf');
      expect(legacyRun.status).toBe('running');

      // Appends to the legacy run stay ULID-numbered (no slot marker row).
      const appended = await levents.create(legacyRunId, {
        eventType: 'wait_created',
        correlationId: 'legacy-wait',
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });
      expect(appended.event?.eventId.startsWith('wevt_')).toBe(true);
      const marker =
        await lsql`SELECT run_id FROM workflow.workflow_event_slots WHERE run_id = ${legacyRunId}`;
      expect(marker.length).toBe(0);

      // A fresh run on the migrated database slots from 1.
      const fresh = await createRun(levents);
      const freshRows =
        await lsql`SELECT id FROM workflow.workflow_events WHERE run_id = ${fresh.runId} ORDER BY id`;
      expect(freshRows.map((r) => String(r.id))).toEqual([slotToEventId(1)]);
      const second = await levents.create(fresh.runId, {
        eventType: 'step_created',
        correlationId: 'fresh-step',
        eventData: { stepName: 'fresh', input: [] },
      });
      expect(second.event?.eventId).toBe(slotToEventId(2));
    } finally {
      await lsql.end({ timeout: 5 });
    }
  }, 180_000);

  it('F. experimentalSetAttributes refuses a run stamped beyond the supported spec', async () => {
    const run = await createRun(events);
    await sql`UPDATE workflow.workflow_runs SET spec_version = ${SPEC_VERSION_MAX_SUPPORTED + 1} WHERE id = ${run.runId}`;
    await expect(
      runs.experimentalSetAttributes!(run.runId, [{ key: 'k', value: 'v' }]),
    ).rejects.toBeInstanceOf(RunNotSupportedError);
    // Nothing was mutated.
    const rows = await sql`SELECT attributes FROM workflow.workflow_runs WHERE id = ${run.runId}`;
    expect(rows[0].attributes ?? {}).toEqual({});
  }, 30_000);

  it('G. bump-and-report at eventCount 0 reports the full skipped span', async () => {
    const run = await createRun(events); // slot 1
    await events.create(run.runId, {
      eventType: 'hook_created',
      correlationId: `audit-h-${ulid()}`,
      eventData: { token: `audit-t-${ulid()}` },
    }); // slot 2
    // eventCount 0 is a legitimate empty-log snapshot: the write lands at
    // slot 3 and the report must carry slots 1-2, not be suppressed.
    const third = await events.create(
      run.runId,
      {
        eventType: 'hook_created',
        correlationId: `audit-h-${ulid()}`,
        eventData: { token: `audit-t-${ulid()}` },
      },
      { eventCount: 0 },
    );
    expect(eventIdToSlot(third.event?.eventId ?? '')).toBe(3);
    expect(third.events?.map((e) => eventIdToSlot(e.eventId))).toEqual([1, 2]);
    expect(third.hasMore).toBe(false);
    expect(third.cursor).toBeNull();
    // A negative snapshot clamps to 0 instead of crashing slot arithmetic.
    const fourth = await events.create(
      run.runId,
      {
        eventType: 'hook_created',
        correlationId: `audit-h-${ulid()}`,
        eventData: { token: `audit-t-${ulid()}` },
      },
      { eventCount: -3 },
    );
    expect(fourth.events?.map((e) => eventIdToSlot(e.eventId))).toEqual([1, 2, 3]);
  }, 30_000);
});
