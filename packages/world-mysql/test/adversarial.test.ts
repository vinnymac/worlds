/**
 * Adversarial coverage for the v5 slot-identity contract. Each test attacks
 * a specific claim the storage layer makes:
 *
 * A. density proof: two-connection uncommitted slot race at the SQL level
 * B. public-API fan-out: density, id attribution, deadlock probe, bump-and-report
 * C. pre-creation event: allocateEventId conflates "no marker" with "legacy run"
 * D. hookRetention capability enforcement end to end
 * E. CLIENT_FOUND_ROWS: no-op attr_set must still count as a matched update
 * F. migration 0005 against a pre-ledger database holding 4.x data
 */
import { MySqlContainer } from '@testcontainers/mysql';
import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  WorkflowWorldError,
} from '@workflow/errors';
import type { WorkflowRun } from '@workflow/world';
import {
  eventIdToSlot,
  slotToEventId,
  SPEC_VERSION_MAX_SUPPORTED,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2/promise';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import * as schema from '../src/schema.js';
import { createEventsStorage, createHooksStorage, createRunsStorage } from '../src/storage.js';
import { applyMigrations } from '../src/migrate.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const ulid = monotonicFactory();

describe('Audit: adversarial v5 migration probes', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows (docker)', () => {});
    return;
  }

  let container: Awaited<ReturnType<MySqlContainer['start']>>;
  let dbUrl: string;
  let connection: mysql.Connection;
  let pool: mysql.Pool;
  let db: MySql2Database<typeof schema>;
  let runs: ReturnType<typeof createRunsStorage>;
  let hooks: ReturnType<typeof createHooksStorage>;
  let events: ReturnType<typeof createEventsStorage>;

  async function truncateTables() {
    for (const t of [
      'workflow_events',
      'workflow_steps',
      'workflow_hooks',
      'workflow_runs',
      'workflow_waits',
      'workflow_event_slots',
    ]) {
      await connection.query(`TRUNCATE TABLE \`workflow\`.\`${t}\``);
    }
  }

  async function createRun(runId?: string): Promise<WorkflowRun> {
    const result = await events.create(runId ?? null, {
      eventType: 'run_created',
      eventData: { deploymentId: 'audit-deploy', workflowName: 'audit-wf', input: [] },
    });
    if (!result.run) throw new Error('run not created');
    return result.run;
  }

  beforeAll(async () => {
    vi.stubEnv('WORKFLOW_SPEC_VERSION', '8');
    container = await new MySqlContainer('mysql:8.0')
      .withDatabase('main')
      .withUsername('testuser')
      .withRootPassword('root')
      .withCommand(['--default-authentication-plugin=mysql_native_password'])
      .start();
    dbUrl = `mysql://root:root@${container.getHost()}:${container.getPort()}/main`;
    connection = await mysql.createConnection(dbUrl);
    await applyMigrations(connection);
    pool = mysql.createPool({ uri: dbUrl, connectionLimit: 30 });
    db = drizzle(pool, { schema, mode: 'default' });
    runs = createRunsStorage(db);
    hooks = createHooksStorage(db);
    events = createEventsStorage(db);
  }, 120_000);

  beforeEach(truncateTables);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await pool?.end();
    await connection?.end();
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
          eventData: { resumeAt: new Date() },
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
    const connection = await mysql.createConnection(dbUrl);
    try {
      await connection.beginTransaction();
      await connection.query(
        "UPDATE `workflow`.`workflow_runs` SET `status` = 'cancelled' WHERE `id` = ?",
        [run.runId],
      );
      const created = events
        .create(
          run.runId,
          { eventType: 'wait_created', correlationId, eventData: { resumeAt: new Date() } },
          { inBand: true, expectedSeqInBand: 1 },
        )
        .catch((error: unknown) => error);
      const outcome = await Promise.race([
        created,
        new Promise((resolve) => setTimeout(resolve, 500, 'blocked')),
      ]);
      expect(outcome).toBe('blocked');
      await connection.commit();
      expect(await created).toBeInstanceOf(EntityConflictError);
    } finally {
      connection.destroy();
    }
    const page = await events.list({ runId: run.runId });
    expect(page.snapshot).toEqual({ seq: 1, seqInBand: 1 });
    expect(page.data.map(({ eventType }) => eventType)).toEqual(['run_created']);
  }, 30_000);

  it('allocates dense slots in repeated 64-way appends', async () => {
    const width = 64;
    const run = await createRun();
    for (let round = 0; round < 3; round++) {
      const eventCount = 1 + round * width;
      const results = await Promise.all(
        Array.from({ length: width }, (_, i) =>
          events.create(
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

  // Mirrors nextSlotId() in src/storage.ts (EVENT_ID_PREFIX 'evnt_' -> body
  // starts at 6, width 26). Drift here means the source changed; re-copy.
  const RAW_SLOT_INSERT = `
    INSERT INTO \`workflow\`.\`workflow_events\` (\`id\`, \`run_id\`, \`type\`, \`spec_version\`)
    SELECT CONCAT('evnt_', LPAD(COALESCE((
      SELECT \`slot\` FROM (
        SELECT CAST(SUBSTRING(prev.\`id\`, 6) AS UNSIGNED) AS \`slot\`
        FROM \`workflow\`.\`workflow_events\` prev
        WHERE prev.\`run_id\` = ? ORDER BY prev.\`id\` DESC LIMIT 1
      ) AS \`prev_slot\`), 0) + 1, 26, '0')), ?, 'audit_probe', 7`;

  it('A. two uncommitted transactions cannot both take a slot, and read-back is self-attributing', async () => {
    const run = await createRun(); // occupies slot 1 (run_created)
    const c1 = await mysql.createConnection(dbUrl);
    const c2 = await mysql.createConnection(dbUrl);
    try {
      for (const c of [c1, c2]) {
        await c.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await c.query('SET SESSION innodb_lock_wait_timeout = 5');
      }
      await c1.beginTransaction();
      await c2.beginTransaction();

      // T1 inserts, does not commit. Its read-back must see its own row.
      await c1.query(RAW_SLOT_INSERT, [run.runId, run.runId]);
      const [t1rows] = await c1.query<RowDataPacket[]>(
        'SELECT `id` FROM `workflow`.`workflow_events` WHERE `run_id` = ? ORDER BY `id` DESC LIMIT 1',
        [run.runId],
      );
      expect(t1rows[0].id).toBe(slotToEventId(2));

      // T2 computes the same slot (it cannot see T1's uncommitted row) and
      // must BLOCK on T1's PK lock, not land at slot 3 and not succeed.
      let t2State: 'pending' | 'resolved' | 'rejected' = 'pending';
      const t2Insert = c2
        .query(RAW_SLOT_INSERT, [run.runId, run.runId])
        .then(() => (t2State = 'resolved'))
        .catch((error: unknown) => {
          t2State = 'rejected';
          return error;
        });
      await new Promise((r) => setTimeout(r, 700));
      expect(t2State).toBe('pending'); // blocked on the duplicate-key wait

      // T1 commits; T2's insert must now fail with ER_DUP_ENTRY on PRIMARY.
      await c1.commit();
      expect(await t2Insert).toMatchObject({ code: 'ER_DUP_ENTRY' });

      // Retry inside the SAME still-open T2 transaction (what insertEventRow
      // does). READ COMMITTED must let it see T1's commit and take slot 3.
      await c2.query(RAW_SLOT_INSERT, [run.runId, run.runId]);
      const [t2rows] = await c2.query<RowDataPacket[]>(
        'SELECT `id` FROM `workflow`.`workflow_events` WHERE `run_id` = ? ORDER BY `id` DESC LIMIT 1',
        [run.runId],
      );
      expect(t2rows[0].id).toBe(slotToEventId(3));
      await c2.commit();

      const [all] = await connection.query<RowDataPacket[]>(
        'SELECT `id` FROM `workflow`.`workflow_events` WHERE `run_id` = ? ORDER BY `id`',
        [run.runId],
      );
      expect(all.map((r) => eventIdToSlot(r.id as string))).toEqual([1, 2, 3]);
    } finally {
      await c1.destroy();
      await c2.destroy();
    }
  }, 30_000);

  it('B. 24-way fan-out: dense slots, every returned eventId belongs to its own write, no deadlocks', async () => {
    const run = await createRun();
    const n = 24;
    const results = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        events.create(run.runId, {
          eventType: 'wait_created',
          correlationId: `audit-wait-${i}`,
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        }),
      ),
    );

    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT `id`, `correlation_id` FROM `workflow`.`workflow_events` WHERE `run_id` = ? ORDER BY `id`',
      [run.runId],
    );
    // Density: slots 1..25, no holes.
    expect(rows.map((r) => eventIdToSlot(r.id as string))).toEqual(
      Array.from({ length: n + 1 }, (_, i) => i + 1),
    );
    // Attribution: the id each call returned is the row ITS correlationId got.
    const byCorrelation = new Map(rows.map((r) => [r.correlation_id, r.id]));
    for (let i = 0; i < n; i++) {
      expect(results[i].event?.eventId).toBe(byCorrelation.get(`audit-wait-${i}`));
    }

    // Bump-and-report: a stale eventCount must not reject; it must report the
    // events on the skipped slots with a consistent hasMore.
    const bumped = await events.create(
      run.runId,
      {
        eventType: 'wait_created',
        correlationId: 'audit-wait-stale',
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      },
      { eventCount: 1 },
    );
    const committedSlot = eventIdToSlot(bumped.event!.eventId);
    expect(committedSlot).toBe(n + 2);
    expect(bumped.events).toBeDefined();
    // span (1, committedSlot) exclusive = slots 2..n+1
    expect(bumped.events).toHaveLength(n);
    expect(bumped.hasMore).toBe(false);
  }, 30_000);

  // Out-of-band creates for a nonexistent run mint wevt_ ids; run_created
  // then opens the slot marker and allocation crashes loudly on the ULID
  // (errno 1292). Matches upstream world-postgres; unreachable from a
  // well-behaved runtime.
  it('C. an event created before its run makes later slot allocation crash loudly, not corrupt', async () => {
    const runId = `wrun_${ulid()}`;
    // The v5 events.create only rejects missing runs for attr_set/run_started;
    // wait_created on a nonexistent run falls through to the generic append.
    const pre = await events.create(runId, {
      eventType: 'wait_created',
      correlationId: 'audit-pre-wait',
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    });
    expect(pre.event?.eventId.startsWith('wevt_')).toBe(true);
    await createRun(runId);

    // The wevt_ row sorts above every evnt_ row, so the slot subquery CASTs
    // the ULID body and the INSERT rejects instead of misattributing an id.
    await expect(
      events.create(runId, {
        eventType: 'wait_created',
        correlationId: 'audit-post-wait-1',
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      }),
    ).rejects.toMatchObject({ cause: { errno: 1292 } });
  }, 30_000);

  it('D. hookRetention is enforced end to end', async () => {
    // Retained hook survives run completion and stays resolvable.
    const run1 = await createRun();
    await events.create(run1.runId, {
      eventType: 'hook_created',
      correlationId: 'audit-h-ret',
      eventData: { token: 'audit-t-ret', tokenRetentionUntil: new Date(Date.now() + 3600_000) },
    });
    await events.create(run1.runId, { eventType: 'run_started', eventData: undefined as never });
    await events.create(run1.runId, {
      eventType: 'run_completed',
      eventData: { output: [] },
    });
    const retained = await hooks.get('audit-h-ret');
    expect(retained.token).toBe('audit-t-ret');
    const byToken = await hooks.getByToken('audit-t-ret');
    expect(byToken.hookId).toBe('audit-h-ret');
    // Resume after terminal: per the postgres reference (dist/storage.js
    // hook_received branch), the sealed log stays sealed; the delivery is
    // refused with RunExpiredError while the token stays resolvable above.
    await expect(
      events.create(run1.runId, {
        eventType: 'hook_received',
        correlationId: 'audit-h-ret',
        eventData: { payload: [] },
      }),
    ).rejects.toMatchObject({ name: 'RunExpiredError' });

    // Unretained hook is removed at run completion; token is free again.
    const run2 = await createRun();
    await events.create(run2.runId, {
      eventType: 'hook_created',
      correlationId: 'audit-h-plain',
      eventData: { token: 'audit-t-plain' },
    });
    await events.create(run2.runId, {
      eventType: 'run_completed',
      eventData: { output: [] },
    });
    await expect(hooks.get('audit-h-plain')).rejects.toSatisfy((e: unknown) =>
      HookNotFoundError.is(e),
    );
    await expect(hooks.getByToken('audit-t-plain')).rejects.toSatisfy((e: unknown) =>
      HookNotFoundError.is(e),
    );

    // Expired retention: unreadable, and the token is claimable by a new run.
    const run3 = await createRun();
    await events.create(run3.runId, {
      eventType: 'hook_created',
      correlationId: 'audit-h-exp',
      eventData: { token: 'audit-t-exp', tokenRetentionUntil: new Date(Date.now() + 300) },
    });
    await events.create(run3.runId, {
      eventType: 'run_completed',
      eventData: { output: [] },
    });
    await new Promise((r) => setTimeout(r, 500));
    await expect(hooks.get('audit-h-exp')).rejects.toSatisfy((e: unknown) =>
      HookNotFoundError.is(e),
    );
    const run4 = await createRun();
    const reclaim = await events.create(run4.runId, {
      eventType: 'hook_created',
      correlationId: 'audit-h-reclaim',
      eventData: { token: 'audit-t-exp' },
    });
    expect(reclaim.hook?.hookId).toBe('audit-h-reclaim');
    expect(reclaim.event?.eventType).toBe('hook_created');

    // Advertised limit is enforced at creation.
    const run5 = await createRun();
    await expect(
      events.create(run5.runId, {
        eventType: 'hook_created',
        correlationId: 'audit-h-toolong',
        eventData: {
          token: 'audit-t-toolong',
          tokenRetentionUntil: new Date(Date.now() + 31 * 24 * 3600_000),
        },
      }),
    ).rejects.toSatisfy((e: unknown) => WorkflowWorldError.is(e));
  }, 30_000);

  it('E. a no-op attr_set is not misread as a failed guard (CLIENT_FOUND_ROWS)', async () => {
    const run = await createRun();
    const change = {
      changes: [{ key: 'audit', value: 'same' }],
      writer: { type: 'workflow' },
    } as never;
    await events.create(run.runId, { eventType: 'attr_set', eventData: change });
    // Identical value again: matched-but-unchanged row. Under found-rows
    // semantics this must succeed; under changed-rows it would throw
    // AttributeValidationError from the zero-row diagnosis.
    await events.create(run.runId, { eventType: 'attr_set', eventData: change });
    const got = await runs.get(run.runId);
    expect(got.attributes).toMatchObject({ audit: 'same' });
  }, 30_000);

  it('F. migration 0005 converges on a pre-ledger database holding 4.x data, and legacy runs still read', async () => {
    // Rebuild the world as a 4.x database: schema 0000-0004, no ledger.
    await connection.query('DROP SCHEMA IF EXISTS `workflow`');
    const migrationsDir = join(__dirname, '..', 'migrations');
    for (const file of [
      '0000_initial.sql',
      '0001_events_occurred_at.sql',
      '0002_spec_current_queue_streams.sql',
      '0003_runs_state_updated_at.sql',
      '0004_events_entity_creation_unique.sql',
    ]) {
      const raw = await readFile(join(migrationsDir, file), 'utf8');
      const statements = raw
        .split('\n')
        .filter((l) => !l.trim().startsWith('--'))
        .join('\n')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const s of statements) await connection.query(s);
    }

    // Seed 4.x-shaped data: a run with ULID events, a step, a hook.
    const legacyRunId = `wrun_${ulid()}`;
    await connection.query(
      "INSERT INTO `workflow`.`workflow_runs` (`id`, `deployment_id`, `status`, `name`, `input`, `spec_version`, `state_updated_at`) VALUES (?, 'legacy-deploy', 'running', 'legacy-wf', JSON_ARRAY(), 4, NOW(3))",
      [legacyRunId],
    );
    const legacyEvents = [`wevt_${ulid()}`, `wevt_${ulid()}`];
    for (const [i, id] of legacyEvents.entries()) {
      await connection.query(
        'INSERT INTO `workflow`.`workflow_events` (`id`, `type`, `run_id`, `payload`, `spec_version`) VALUES (?, ?, ?, ?, 4)',
        [
          id,
          i === 0 ? 'run_created' : 'run_started',
          legacyRunId,
          i === 0
            ? JSON.stringify({
                deploymentId: 'legacy-deploy',
                workflowName: 'legacy-wf',
                input: [],
              })
            : null,
        ],
      );
    }
    await connection.query(
      "INSERT INTO `workflow`.`workflow_steps` (`run_id`, `step_id`, `step_name`, `status`, `attempt`, `spec_version`) VALUES (?, 'legacy-step', 'legacy', 'running', 1, 4)",
      [legacyRunId],
    );
    await connection.query(
      "INSERT INTO `workflow`.`workflow_hooks` (`run_id`, `hook_id`, `token`, `owner_id`, `project_id`, `environment`, `spec_version`) VALUES (?, 'legacy-hook', 'legacy-token', '', '', '', 4)",
      [legacyRunId],
    );

    // The upgrade: full applyMigrations must converge (errno tolerance for
    // 0000-0004, real application of 0005) despite the existing data.
    await applyMigrations(connection);
    const [tags] = await connection.query<RowDataPacket[]>(
      'SELECT `tag` FROM `workflow`.`__migrations` ORDER BY `tag`',
    );
    expect(tags.map((t) => t.tag)).toContain('0005_workflow_v5_slot_identity');

    // Legacy data still reads through the v5 storage.
    const admitted = await events.create(null, {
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
    const reservation = await events.create(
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

    const legacyRun = await runs.get(legacyRunId);
    expect(legacyRun.status).toBe('running');
    const legacyList = await events.list({ runId: legacyRunId });
    expect(legacyList.data).toHaveLength(2);
    // Legacy run keeps allocating ULIDs (no slot marker).
    const appended = await events.create(legacyRunId, {
      eventType: 'wait_created',
      correlationId: 'legacy-wait',
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    });
    expect(appended.event?.eventId.startsWith('wevt_')).toBe(true);
    // The retained hook row survived the ALTER (new columns nullable).
    const legacyHook = await hooks.get('legacy-hook');
    expect(legacyHook.token).toBe('legacy-token');
    // And a fresh v5 run on the migrated database is slot-numbered.
    const fresh = await createRun();
    const freshList = await events.list({ runId: fresh.runId });
    expect(freshList.data.map((e) => eventIdToSlot(e.eventId))).toEqual([1]);
  }, 60_000);

  it('G. experimentalSetAttributes refuses a run stamped beyond the supported spec', async () => {
    const run = await createRun();
    await connection.query(
      'UPDATE `workflow`.`workflow_runs` SET `spec_version` = ? WHERE `id` = ?',
      [SPEC_VERSION_MAX_SUPPORTED + 1, run.runId],
    );
    await expect(
      runs.experimentalSetAttributes!(run.runId, [{ key: 'k', value: 'v' }]),
    ).rejects.toBeInstanceOf(RunNotSupportedError);
    // Nothing was mutated.
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT `attributes` FROM `workflow`.`workflow_runs` WHERE `id` = ?',
      [run.runId],
    );
    expect(rows[0].attributes).toEqual({});
  }, 30_000);

  it('H. bump-and-report at eventCount 0 reports the full skipped span', async () => {
    const run = await createRun(); // slot 1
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

  it('I. hook_received blocks on an uncommitted terminal UPDATE and refuses after commit', async () => {
    const run = await createRun();
    const hookId = `audit-h-${ulid()}`;
    await events.create(run.runId, {
      eventType: 'hook_created',
      correlationId: hookId,
      eventData: { token: `audit-t-${ulid()}` },
    });
    const c1 = await mysql.createConnection(dbUrl);
    try {
      await c1.beginTransaction();
      await c1.query(
        "UPDATE `workflow`.`workflow_runs` SET `status` = 'completed', `completed_at` = NOW(3), `updated_at` = NOW(3) WHERE `id` = ?",
        [run.runId],
      );
      // The unlocked pre-checks pass (run looks live, hook row exists), so
      // the delivery must park on the run row's FOR UPDATE lock.
      let state: 'pending' | 'settled' = 'pending';
      const received = events
        .create(run.runId, {
          eventType: 'hook_received',
          correlationId: hookId,
          eventData: { payload: [] },
        })
        .then(
          () => 'delivered' as const,
          (e: unknown) => e,
        )
        .finally(() => {
          state = 'settled';
        });
      await new Promise((r) => setTimeout(r, 700));
      expect(state, 'delivery must wait for the in-flight terminal tx').toBe('pending');
      await c1.commit();
      const outcome = await received;
      expect(outcome).toBeInstanceOf(RunExpiredError);
      // The sealed log stayed sealed: no hook_received row landed.
      const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT `id` FROM `workflow`.`workflow_events` WHERE `run_id` = ? AND `type` = 'hook_received'",
        [run.runId],
      );
      expect(rows).toHaveLength(0);
    } finally {
      await c1.destroy();
    }
  }, 30_000);

  it('J. wait_completed blocks on an uncommitted terminal UPDATE and refuses after commit', async () => {
    const run = await createRun();
    const waitId = `audit-w-${ulid()}`;
    await events.create(run.runId, {
      eventType: 'wait_created',
      correlationId: waitId,
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    });
    const c1 = await mysql.createConnection(dbUrl);
    try {
      await c1.beginTransaction();
      await c1.query(
        "UPDATE `workflow`.`workflow_runs` SET `status` = 'completed', `completed_at` = NOW(3), `updated_at` = NOW(3) WHERE `id` = ?",
        [run.runId],
      );
      // The unlocked pre-checks pass (run looks live, wait row is waiting),
      // so the completion must park on the run row's FOR UPDATE lock.
      let state: 'pending' | 'settled' = 'pending';
      const completed = events
        .create(run.runId, {
          eventType: 'wait_completed',
          correlationId: waitId,
        })
        .then(
          () => 'delivered' as const,
          (e: unknown) => e,
        )
        .finally(() => {
          state = 'settled';
        });
      await new Promise((r) => setTimeout(r, 700));
      expect(state, 'completion must wait for the in-flight terminal tx').toBe('pending');
      await c1.commit();
      const outcome = await completed;
      // EntityConflictError, not RunExpiredError: core's wakeUpRun folds any
      // other refusal into an AggregateError for the caller.
      expect(outcome).toBeInstanceOf(EntityConflictError);
      // The sealed log stayed sealed: no wait_completed row landed, and the
      // wait entity was not flipped to completed behind the terminal run.
      const [rows] = await connection.query<RowDataPacket[]>(
        "SELECT `id` FROM `workflow`.`workflow_events` WHERE `run_id` = ? AND `type` = 'wait_completed'",
        [run.runId],
      );
      expect(rows).toHaveLength(0);
      const [waitRows] = await connection.query<RowDataPacket[]>(
        'SELECT `status` FROM `workflow`.`workflow_waits` WHERE `wait_id` = ?',
        [`${run.runId}-${waitId}`],
      );
      expect(waitRows).toHaveLength(1);
      expect(waitRows[0].status).toBe('waiting');
    } finally {
      await c1.destroy();
    }
  }, 30_000);
});
