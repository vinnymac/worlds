/**
 * Adversarial coverage for world-mysql-redis (v5 port from world-mysql).
 *
 * A. production pool shape: prove concurrent transactions get distinct
 *    connections and the public-API fan-out stays dense on the exact pool
 *    configuration index.ts builds.
 * C. out-of-band pre-run create then run_created: slot allocation must brick
 *    loudly (errno 1292), matching the world-mysql scheme-boundary contract.
 * D. hookRetention enforcement came along with the port.
 * F. migration 0008 on a database seeded with 4.x rows (specs 3-4, wevt_).
 * Q. redis queue envelope semantics: messageId stability, suspension re-park
 *    without an attempt bump, delaySeconds continuations.
 * S. streamer: a closed stream replays fully to any number of late readers.
 */
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MySqlContainer } from '@testcontainers/mysql';
import { RedisContainer } from '@testcontainers/redis';
import {
  EntityConflictError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  WorkflowWorldError,
} from '@workflow/errors';
import type { Streamer, ValidQueueName, WorkflowRun } from '@workflow/world';
import {
  eventIdToSlot,
  slotToEventId,
  SPEC_VERSION_MAX_SUPPORTED,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { Redis } from 'ioredis';
import mysql from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2/promise';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import type { MysqlRedisWorldConfig } from '../src/config.js';
import { applyMigrations, MIGRATION_FILES } from '../src/migrate.js';
import { createQueue } from '../src/queue.js';
import * as schema from '../src/schema.js';
import { createEventsStorage, createHooksStorage, createRunsStorage } from '../src/storage.js';
import { createStreamer } from '../src/streamer.js';

const ulid = monotonicFactory();

describe('Audit: adversarial world-mysql-redis probes', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows (docker)', () => {});
    return;
  }

  let mysqlContainer: Awaited<ReturnType<MySqlContainer['start']>>;
  let redisContainer: Awaited<ReturnType<RedisContainer['start']>>;
  let dbUrl: string;
  let redisUrl: string;
  let connection: mysql.Connection;
  let prodPool: mysql.Pool; // exact production shape: createPool(url), no options
  let db: MySql2Database<typeof schema>;
  let runs: ReturnType<typeof createRunsStorage>;
  let hooks: ReturnType<typeof createHooksStorage>;
  let events: ReturnType<typeof createEventsStorage>;
  let streamer: Streamer;

  async function truncateTables() {
    for (const t of [
      'workflow_events',
      'workflow_steps',
      'workflow_hooks',
      'workflow_runs',
      'workflow_waits',
      'workflow_event_slots',
      'workflow_stream_chunks',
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
    mysqlContainer = await new MySqlContainer('mysql:8.0')
      .withDatabase('main')
      .withUsername('testuser')
      .withRootPassword('root')
      .withCommand(['--default-authentication-plugin=mysql_native_password'])
      .start();
    dbUrl = `mysql://root:root@${mysqlContainer.getHost()}:${mysqlContainer.getPort()}/main`;
    connection = await mysql.createConnection(dbUrl);
    await applyMigrations(connection);

    redisContainer = await new RedisContainer('redis:7-alpine').start();
    redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getFirstMappedPort()}`;

    // Mirror the production pool construction in src/index.ts.
    prodPool = mysql.createPool({ uri: dbUrl, connectionLimit: 25, waitForConnections: true });
    db = drizzle(prodPool, { schema, mode: 'default' });
    runs = createRunsStorage(db);
    hooks = createHooksStorage(db);
    events = createEventsStorage(db);
    streamer = createStreamer(db);
  }, 180_000);

  beforeEach(truncateTables);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prodPool?.end();
    await connection?.end();
    await mysqlContainer?.stop();
    await redisContainer?.stop();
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

  it('A. the production pool gives concurrent transactions distinct connections; fan-out stays dense', async () => {
    // Two transactions held open at once must sit on different connections.
    // A shared connection would interleave BEGINs (implicit commits).
    let release!: () => void;
    const barrier = new Promise<void>((r) => (release = r));
    const inFlight: Promise<number>[] = [];
    let entered = 0;
    for (let i = 0; i < 2; i++) {
      inFlight.push(
        db.transaction(async (tx) => {
          const [rows] = (await tx.execute(sql`SELECT CONNECTION_ID() AS id`)) as unknown as [
            Array<{ id: number }>,
          ];
          entered += 1;
          if (entered === 2) release();
          await barrier;
          return Number(rows[0].id);
        }),
      );
    }
    const ids = await Promise.all(inFlight);
    expect(ids[0]).not.toBe(ids[1]);

    // Public-API fan-out on that same pool: dense slots, self attribution.
    const run = await createRun();
    const n = 12;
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
    expect(rows.map((r) => eventIdToSlot(r.id as string))).toEqual(
      Array.from({ length: n + 1 }, (_, i) => i + 1),
    );
    const byCorrelation = new Map(rows.map((r) => [r.correlation_id, r.id]));
    for (let i = 0; i < n; i++) {
      expect(results[i].event?.eventId).toBe(byCorrelation.get(`audit-wait-${i}`));
    }
  }, 30_000);

  // Same scheme-boundary contract as world-mysql adversarial test C: an
  // out-of-band create for a nonexistent run mints wevt_; once run_created
  // opens the slot marker, allocation CASTs the ULID body and bricks loudly.
  it('C. an event created before its run makes later slot allocation crash loudly, not corrupt', async () => {
    const runId = `wrun_${ulid()}`;
    const pre = await events.create(runId, {
      eventType: 'wait_created',
      correlationId: 'audit-pre-wait',
      eventData: { resumeAt: new Date(Date.now() + 60_000) },
    });
    expect(pre.event?.eventId.startsWith('wevt_')).toBe(true);
    await createRun(runId);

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
    await events.create(run1.runId, { eventType: 'run_completed', eventData: { output: [] } });
    const retained = await hooks.get('audit-h-ret');
    expect(retained.token).toBe('audit-t-ret');
    expect((await hooks.getByToken('audit-t-ret')).hookId).toBe('audit-h-ret');
    // Delivery into the sealed log is refused while the token resolves.
    await expect(
      events.create(run1.runId, {
        eventType: 'hook_received',
        correlationId: 'audit-h-ret',
        eventData: { payload: [] },
      }),
    ).rejects.toMatchObject({ name: 'RunExpiredError' });

    // Unretained hook is removed at completion; token freed.
    const run2 = await createRun();
    await events.create(run2.runId, {
      eventType: 'hook_created',
      correlationId: 'audit-h-plain',
      eventData: { token: 'audit-t-plain' },
    });
    await events.create(run2.runId, { eventType: 'run_completed', eventData: { output: [] } });
    await expect(hooks.get('audit-h-plain')).rejects.toSatisfy((e: unknown) =>
      HookNotFoundError.is(e),
    );

    // Expired retention: unreadable and reclaimable by a new run.
    const run3 = await createRun();
    await events.create(run3.runId, {
      eventType: 'hook_created',
      correlationId: 'audit-h-exp',
      eventData: { token: 'audit-t-exp', tokenRetentionUntil: new Date(Date.now() + 300) },
    });
    await events.create(run3.runId, { eventType: 'run_completed', eventData: { output: [] } });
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

    // Advertised 30-day ceiling enforced at creation.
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

  it('S. a closed stream replays fully to multiple late readers', async () => {
    const run = await createRun();
    const chunks = ['alpha', 'beta', 'gamma'];
    for (const c of chunks) await streamer.streams.write(run.runId, 'audit-strm', c);
    await streamer.streams.close(run.runId, 'audit-strm');
    for (let pass = 0; pass < 2; pass++) {
      const reader = (await streamer.streams.get(run.runId, 'audit-strm')).getReader();
      const got: string[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got.push(Buffer.from(value).toString('utf8'));
      }
      expect(got).toEqual(chunks);
    }
  }, 30_000);

  describe('Q. redis queue envelope semantics', () => {
    let server: Server;
    let baseUrl: string;
    type Delivery = { messageId: string; attempt: number; at: number };
    let deliveries: Delivery[];
    let respond: (d: Delivery) => { status: number; body: string };

    function makeQueue(overrides: Partial<MysqlRedisWorldConfig> = {}) {
      const redis = new Redis(redisUrl);
      const q = createQueue(redis, {
        databaseUrl: dbUrl,
        redis: redisUrl,
        baseUrl,
        jobPrefix: `auditq_${ulid()}_`,
        queueConcurrency: 2,
        maxAttempts: 3,
        backoffType: 'fixed',
        backoffDelayMs: 100,
        ...overrides,
      });
      return { redis, q };
    }

    async function waitFor(predicate: () => boolean, ms = 10_000) {
      const deadline = Date.now() + ms;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('timed out waiting for deliveries');
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    beforeAll(async () => {
      server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const d: Delivery = {
            messageId: String(req.headers['x-vqs-message-id']),
            attempt: Number(req.headers['x-vqs-message-attempt']),
            at: Date.now(),
          };
          deliveries.push(d);
          const { status, body } = respond(d);
          res.writeHead(status, { 'content-type': 'application/json' }).end(body);
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('no server address');
      baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    beforeEach(() => {
      deliveries = [];
      respond = () => ({ status: 200, body: '{"ok":true}' });
    });

    afterAll(async () => {
      await new Promise<void>((r) => server.close(() => r()));
    });

    async function shutdown(redis: Redis, q: { stop(): void }) {
      q.stop();
      await new Promise((r) => setTimeout(r, 150));
      redis.disconnect();
    }

    it('keeps messageId stable and increments attempt across failure redeliveries', async () => {
      const { redis, q } = makeQueue();
      try {
        respond = (d) =>
          d.attempt === 1
            ? { status: 500, body: '{"error":"boom"}' }
            : { status: 200, body: '{"ok":true}' };
        await q.start();
        const { messageId } = await q.queue(
          `__wkf_workflow_wrun_${ulid()}` as ValidQueueName,
          { fake: 'payload' } as never,
        );
        await waitFor(() => deliveries.length >= 2);
        expect(deliveries.map((d) => d.messageId)).toEqual([messageId, messageId]);
        expect(deliveries.map((d) => d.attempt)).toEqual([1, 2]);
        expect(deliveries[1].at - deliveries[0].at).toBeGreaterThanOrEqual(90);
      } finally {
        await shutdown(redis, q);
      }
    }, 20_000);

    it('re-parks the same envelope on suspension: attempt unchanged, delivery deferred', async () => {
      const { redis, q } = makeQueue();
      try {
        let suspensions = 0;
        respond = () => {
          if (suspensions++ === 0) return { status: 503, body: '{"timeoutSeconds":0.5}' };
          return { status: 200, body: '{"ok":true}' };
        };
        await q.start();
        const { messageId } = await q.queue(
          `__wkf_workflow_wrun_${ulid()}` as ValidQueueName,
          { fake: 'payload' } as never,
        );
        await waitFor(() => deliveries.length >= 2);
        expect(deliveries.map((d) => d.messageId)).toEqual([messageId, messageId]);
        // Suspension is a re-park, not a failure: attempt must NOT bump.
        expect(deliveries.map((d) => d.attempt)).toEqual([1, 1]);
        expect(deliveries[1].at - deliveries[0].at).toBeGreaterThanOrEqual(400);
      } finally {
        await shutdown(redis, q);
      }
    }, 20_000);

    it('releases the messageId-keyed reservation on ack when no idempotencyKey is given', async () => {
      const prefix = `auditq_${ulid()}_`;
      const { redis, q } = makeQueue({ jobPrefix: prefix });
      const probe = new Redis(redisUrl);
      try {
        // Enqueue before starting workers so the reservation is observable.
        const { messageId } = await q.queue(
          `__wkf_workflow_wrun_${ulid()}` as ValidQueueName,
          { fake: 'payload' } as never,
        );
        const key = `${prefix}flows:idempotent:${messageId}`;
        expect(await probe.exists(key)).toBe(1);
        await q.start();
        await waitFor(() => deliveries.length >= 1);
        const deadline = Date.now() + 5_000;
        while ((await probe.exists(key)) === 1) {
          if (Date.now() > deadline) throw new Error('reservation was never released');
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(await probe.exists(key)).toBe(0);
      } finally {
        probe.disconnect();
        await shutdown(redis, q);
      }
    }, 20_000);

    it('honors delaySeconds continuations durably via the delayed zset', async () => {
      const { redis, q } = makeQueue();
      try {
        await q.start();
        const t0 = Date.now();
        await q.queue(
          `__wkf_workflow_wrun_${ulid()}` as ValidQueueName,
          { fake: 'payload' } as never,
          { delaySeconds: 1 },
        );
        await new Promise((r) => setTimeout(r, 600));
        expect(deliveries).toHaveLength(0); // not early
        await waitFor(() => deliveries.length >= 1);
        expect(deliveries[0].at - t0).toBeGreaterThanOrEqual(900);
        expect(deliveries[0].attempt).toBe(1);
      } finally {
        await shutdown(redis, q);
      }
    }, 20_000);
  });

  it('F. migration 0008 converges on a 4.x-seeded database; legacy reads, wevt_ appends, fresh slots', async () => {
    // Rebuild as a 4.x database: files 0000-0007, no v5 migration.
    await connection.query('DROP SCHEMA IF EXISTS `workflow`');
    const migrationsDir = join(__dirname, '..', 'migrations');
    for (const file of MIGRATION_FILES.slice(0, 8)) {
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

    // Seed 4.x-shaped data: spec-4 and spec-3 runs, ULID events, step, hook.
    const legacyRuns = [
      { id: `wrun_${ulid()}`, spec: 4 },
      { id: `wrun_${ulid()}`, spec: 3 },
    ];
    for (const { id, spec } of legacyRuns) {
      await connection.query(
        "INSERT INTO `workflow`.`workflow_runs` (`id`, `deployment_id`, `status`, `name`, `input`, `spec_version`, `state_updated_at`) VALUES (?, 'legacy-deploy', 'running', 'legacy-wf', JSON_ARRAY(), ?, NOW(3))",
        [id, spec],
      );
      for (const [i, type] of ['run_created', 'run_started'].entries()) {
        await connection.query(
          'INSERT INTO `workflow`.`workflow_events` (`id`, `type`, `run_id`, `payload`, `spec_version`) VALUES (?, ?, ?, ?, ?)',
          [
            `wevt_${ulid()}`,
            type,
            id,
            i === 0
              ? JSON.stringify({
                  deploymentId: 'legacy-deploy',
                  workflowName: 'legacy-wf',
                  input: [],
                })
              : null,
            spec,
          ],
        );
      }
    }
    const [legacy4] = legacyRuns;
    await connection.query(
      "INSERT INTO `workflow`.`workflow_steps` (`run_id`, `step_id`, `step_name`, `status`, `attempt`, `spec_version`) VALUES (?, 'legacy-step', 'legacy', 'running', 1, 4)",
      [legacy4.id],
    );
    await connection.query(
      "INSERT INTO `workflow`.`workflow_hooks` (`run_id`, `hook_id`, `token`, `owner_id`, `project_id`, `environment`, `spec_version`) VALUES (?, 'legacy-hook', 'legacy-token', '', '', '', 4)",
      [legacy4.id],
    );

    // The upgrade must converge despite the seeded data.
    await applyMigrations(connection);
    const [tags] = await connection.query<RowDataPacket[]>(
      'SELECT `tag` FROM `workflow`.`__migrations` ORDER BY `tag`',
    );
    expect(tags.map((t) => t.tag)).toEqual(
      MIGRATION_FILES.map((file) => file.replace(/\.sql$/, '')),
    );

    // Legacy data reads through v5 storage; appends keep minting ULIDs.
    for (const { id } of legacyRuns) {
      const legacyRun = await runs.get(id);
      expect(legacyRun.status).toBe('running');
      const list = await events.list({ runId: id });
      expect(list.data).toHaveLength(2);
      const appended = await events.create(id, {
        eventType: 'wait_created',
        correlationId: `legacy-wait-${id}`,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });
      expect(appended.event?.eventId.startsWith('wevt_')).toBe(true);
    }
    expect((await hooks.get('legacy-hook')).token).toBe('legacy-token');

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

    // Fresh runs on the migrated database are slot-numbered from 1.
    const fresh = await createRun();
    const freshList = await events.list({ runId: fresh.runId });
    expect(freshList.data.map((e) => eventIdToSlot(e.eventId))).toEqual([1]);
    expect(freshList.data[0].eventId).toBe(slotToEventId(1));
  }, 90_000);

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
