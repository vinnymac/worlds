import { randomUUID } from 'node:crypto';
import { WorkflowWorldError } from '@workflow/errors';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MessageId,
  isSingleOrchestratorMessage,
  parseQueueName,
  singleOrchestratorRunIdOf,
  QueuePayloadSchema,
  type QueueBatchResult,
  type Queue,
  type QueueOptions,
  type QueuePayload,
  type ValidQueueName,
  WorkflowInvokePayloadSchema,
} from '@workflow/world';
import {
  createWorkflowUrl,
  getQueueAuthKey,
  isWellFormedQueueAuthKey,
  QUEUE_AUTH_HEADER,
  setQueueAuthKeySource,
} from '@workflow/utils';
import { decode, encode } from 'cbor-x';
import { and, eq, lte, sql } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { monotonicFactory } from 'ulid';
import { type QueueMetrics, metrics } from './metrics.js';
import * as schema from './schema.js';
import { debug } from './util.js';

type Drizzle = MySql2Database<typeof schema>;

/** The single job list. Steps ride the workflow topic in v5 (the step queue
 * kind is retired); the payload carries stepId/stepName instead. */
const FLOW_QUEUE = 'workflow_flows';

export interface MysqlQueueConfig {
  /** Poll interval in milliseconds (default: 100) */
  pollIntervalMs?: number;
  /** Number of concurrent workers (default: 10) */
  concurrency?: number;
  /** Maximum attempts before marking as failed (default: 3) */
  maxAttempts?: number;
  /** Worker ID for lock tracking */
  workerId?: string;
  /** TTL for idempotency records in milliseconds (default: 5 minutes) */
  idempotencyTtlMs?: number;
  /** How often to run idempotency cleanup in milliseconds (default: 60 seconds) */
  cleanupIntervalMs?: number;
  /**
   * How long a job may stay in 'processing' before it is considered orphaned
   * (worker crashed mid-dispatch) and reclaimed. Must exceed the HTTP dispatch
   * timeout. Default: httpTimeoutMs + 60_000
   */
  visibilityTimeoutMs?: number;
  /**
   * Base URL the worker uses to dispatch jobs back to the user's HTTP server.
   * Default: process.env.WORKFLOW_BASE_URL || `http://localhost:${process.env.PORT ?? 3000}`
   */
  baseUrl?: string;
  /** Per-job HTTP request timeout (ms). Default: 300_000 */
  httpTimeoutMs?: number;
}

interface JobEnvelope {
  queueName: ValidQueueName;
  message: QueuePayload;
}

/** Row shape returned by raw SQL SELECT on workflow_jobs (snake_case columns) */
interface RawJobRow {
  id: number;
  job_id: string;
  queue_name: string;
  idempotency_key: string | null;
  payload: Buffer;
  status: string;
  attempt: number;
  max_attempts: number;
  delivery_count: number;
  created_at: Date;
  updated_at: Date;
  locked_at: Date | null;
  locked_by: string | null;
  error: string | null;
  scheduled_for: Date | null;
}

function resolveBaseUrl(config: MysqlQueueConfig): string {
  if (config.baseUrl) return config.baseUrl;
  if (process.env.WORKFLOW_BASE_URL) return process.env.WORKFLOW_BASE_URL;
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

/**
 * JSON transport that preserves Uint8Array values via a tagged envelope
 * ({ __type: 'Uint8Array', data: '<base64>' }). Required for the resilient
 * start path where runInput.input (binary serialized data) is sent through
 * the queue; plain JSON.stringify would mangle it into index-keyed objects.
 */
function encodeTaggedJson(value: unknown): string {
  // Pre-walk instead of a JSON.stringify replacer: Buffer.prototype.toJSON
  // runs before the replacer sees the value, so a replacer alone would miss
  // Buffers (which CBOR decoding produces for binary data).
  const tag = (v: unknown): unknown => {
    if (v instanceof Uint8Array) {
      return { __type: 'Uint8Array', data: Buffer.from(v).toString('base64') };
    }
    if (Array.isArray(v)) {
      return v.map(tag);
    }
    if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(v)) {
        out[key] = tag(val);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(tag(value));
}

function decodeTaggedJson(text: string): unknown {
  return JSON.parse(text, (_key, v: unknown) => {
    if (
      v !== null &&
      typeof v === 'object' &&
      (v as { __type?: unknown }).__type === 'Uint8Array' &&
      typeof (v as { data?: unknown }).data === 'string'
    ) {
      return new Uint8Array(Buffer.from((v as { data: string }).data, 'base64'));
    }
    return v;
  });
}

/**
 * Delete expired idempotency keys, but only when the deduped job is gone
 * (completed jobs are deleted; their keys are released in completeJob).
 * Keys whose job is still pending/processing, e.g. scheduled far in the
 * future by a 503 timeoutSeconds or a long retryAfter, must survive the
 * TTL, otherwise a replay re-enqueue would insert a duplicate job.
 */
export async function cleanupExpiredIdempotencyKeys(db: Drizzle, ttlMs: number): Promise<number> {
  // Compute the cutoff server-side: binding a JS Date through raw SQL uses
  // the driver's local timezone while drizzle-written timestamps are UTC.
  const ttlSeconds = Math.ceil(ttlMs / 1000);

  const result = await db.execute(sql`
    DELETE i FROM \`workflow\`.\`workflow_job_idempotency\` i
    WHERE i.\`created_at\` < DATE_SUB(NOW(3), INTERVAL ${ttlSeconds} SECOND)
      AND NOT EXISTS (
        SELECT 1 FROM \`workflow\`.\`workflow_jobs\` j
        WHERE j.\`job_id\` = i.\`message_id\`
          AND j.\`status\` IN ('pending', 'processing')
      )
  `);

  const affectedRows =
    (result as unknown as [{ affectedRows: number }, unknown])[0]?.affectedRows ?? 0;
  debug('Cleaned up expired idempotency keys', {
    affectedRows,
    ttlSeconds,
  });
  return affectedRows;
}

/**
 * Reclaim jobs orphaned in 'processing' by a crashed/restarted worker:
 * reset them to 'pending' so another worker picks them up, or mark them
 * 'failed' when their attempts are exhausted. Without this, any process
 * death between fetchJob's commit and completeJob strands the run forever.
 */
export async function reclaimStaleJobs(db: Drizzle, visibilityTimeoutMs: number): Promise<number> {
  // Compute the cutoff server-side: binding a JS Date through raw SQL uses
  // the driver's local timezone while drizzle-written timestamps are UTC.
  const timeoutSeconds = Math.ceil(visibilityTimeoutMs / 1000);

  const reset = await db.execute(sql`
    UPDATE \`workflow\`.\`workflow_jobs\`
    SET \`status\` = 'pending',
        \`locked_at\` = NULL,
        \`locked_by\` = NULL,
        \`updated_at\` = NOW(3)
    WHERE \`status\` = 'processing'
      AND \`locked_at\` < DATE_SUB(NOW(3), INTERVAL ${timeoutSeconds} SECOND)
      AND \`attempt\` < \`max_attempts\`
  `);
  const resetRows = (reset as unknown as [{ affectedRows: number }, unknown])[0]?.affectedRows ?? 0;

  const failed = await db.execute(sql`
    UPDATE \`workflow\`.\`workflow_jobs\`
    SET \`status\` = 'failed',
        \`error\` = 'Job lock expired: worker crashed or timed out',
        \`locked_at\` = NULL,
        \`locked_by\` = NULL,
        \`updated_at\` = NOW(3)
    WHERE \`status\` = 'processing'
      AND \`locked_at\` < DATE_SUB(NOW(3), INTERVAL ${timeoutSeconds} SECOND)
      AND \`attempt\` >= \`max_attempts\`
  `);
  const failedRows =
    (failed as unknown as [{ affectedRows: number }, unknown])[0]?.affectedRows ?? 0;

  if (resetRows > 0 || failedRows > 0) {
    debug('Reclaimed stale processing jobs', {
      resetRows,
      failedRows,
      timeoutSeconds,
    });
  }
  return resetRows + failedRows;
}

async function fetchJob(
  db: Drizzle,
  queueName: string,
  workerId: string,
): Promise<RawJobRow | null> {
  return await db.transaction(async (tx) => {
    const rawResult = await tx.execute(sql`
      SELECT * FROM \`workflow\`.\`workflow_jobs\`
      WHERE \`queue_name\` = ${queueName}
        AND \`status\` = 'pending'
        AND (\`scheduled_for\` IS NULL OR \`scheduled_for\` <= NOW())
      ORDER BY \`id\` ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `);

    const outerResult = rawResult as unknown as [RawJobRow[], unknown];
    const rows = outerResult[0];
    if (!rows || rows.length === 0) return null;
    const job = rows[0];
    if (!job || !job.id) return null;

    await tx.execute(sql`
      UPDATE \`workflow\`.\`workflow_jobs\`
      SET \`status\` = 'processing',
          \`locked_at\` = NOW(),
          \`locked_by\` = ${workerId},
          \`attempt\` = \`attempt\` + 1,
          \`delivery_count\` = \`delivery_count\` + 1,
          \`updated_at\` = NOW()
      WHERE \`id\` = ${job.id}
    `);

    return {
      ...job,
      status: 'processing',
      locked_by: workerId,
      attempt: (job.attempt ?? 0) + 1,
      delivery_count: job.delivery_count + 1,
    };
  });
}

async function enqueueJob(
  db: Drizzle,
  queueName: string,
  envelope: JobEnvelope,
  opts?: { idempotencyKey?: string; delaySeconds?: number; maxAttempts?: number },
): Promise<{ messageId: MessageId }> {
  const generateId = monotonicFactory();
  const messageId = MessageId.parse(`msg_${generateId()}`);
  const idempotencyKey = opts?.idempotencyKey ?? messageId;

  try {
    return await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.idempotency)
        .where(eq(schema.idempotency.idempotencyKey, idempotencyKey))
        .limit(1);

      if (existing) {
        return { messageId: MessageId.parse(existing.messageId) };
      }

      const scheduledFor = opts?.delaySeconds
        ? new Date(Date.now() + opts.delaySeconds * 1000)
        : null;

      await tx.insert(schema.idempotency).values({
        idempotencyKey,
        messageId,
        queueName,
      });

      await tx.insert(schema.jobs).values({
        jobId: messageId,
        queueName,
        // Persist the effective key so job completion can release it
        idempotencyKey,
        payload: Buffer.from(encode(envelope)),
        status: 'pending',
        maxAttempts: opts?.maxAttempts ?? 3,
        scheduledFor,
      });

      return { messageId };
    });
  } catch (error: unknown) {
    // Concurrent INSERTs racing on the same idempotency key; treat the
    // duplicate-key error as a hit.
    const errorCode =
      (error as { code?: string; cause?: { code?: string } })?.code ??
      (error as { cause?: { code?: string } })?.cause?.code;

    if (errorCode === 'ER_DUP_ENTRY') {
      const [existing] = await db
        .select()
        .from(schema.idempotency)
        .where(eq(schema.idempotency.idempotencyKey, idempotencyKey))
        .limit(1);

      if (existing) {
        return { messageId: MessageId.parse(existing.messageId) };
      }
      return { messageId };
    }
    throw error;
  }
}

async function handleJobFailure(db: Drizzle, job: RawJobRow, error: unknown): Promise<void> {
  const errorMessage = error instanceof Error ? error.message : String(error);
  const attempt = job.attempt ?? 1;
  const maxAttempts = job.max_attempts ?? 3;

  if (attempt >= maxAttempts) {
    await db
      .update(schema.jobs)
      .set({
        status: 'failed',
        error: errorMessage,
        lockedAt: null,
        lockedBy: null,
      })
      .where(eq(schema.jobs.id, job.id));
    // Permanent failure: release the idempotency key so the failed job does
    // not block a future re-enqueue of the same logical message.
    if (job.idempotency_key) {
      await db
        .delete(schema.idempotency)
        .where(eq(schema.idempotency.idempotencyKey, job.idempotency_key));
    }
  } else {
    const backoffMs = Math.min(1000 * 2 ** (attempt - 1), 30000);
    const scheduledFor = new Date(Date.now() + backoffMs);

    await db
      .update(schema.jobs)
      .set({
        status: 'pending',
        error: errorMessage,
        lockedAt: null,
        lockedBy: null,
        scheduledFor,
      })
      .where(eq(schema.jobs.id, job.id));
  }
}

async function completeJob(db: Drizzle, job: RawJobRow): Promise<void> {
  await db.delete(schema.jobs).where(eq(schema.jobs.id, job.id));
  // Release the idempotency key recorded at enqueue time. Rows written
  // before the idempotency_key column existed fall back to the messageId,
  // which was the default key.
  const idempotencyKey = job.idempotency_key ?? job.job_id;
  await db.delete(schema.idempotency).where(eq(schema.idempotency.idempotencyKey, idempotencyKey));
}

/**
 * Pure MySQL queue: jobs are rows in `workflow_jobs`, picked with FOR UPDATE
 * SKIP LOCKED. Worker dispatches via HTTP fetch to the user's server.
 */
export function createQueue(
  db: Drizzle,
  config: MysqlQueueConfig = {},
): Queue & {
  start(): Promise<void>;
  close(): Promise<void>;
  stop(): void;
  getMetrics(queueName: string): Promise<QueueMetrics>;
} {
  const {
    pollIntervalMs = 50,
    concurrency = 10,
    maxAttempts = 3,
    workerId = `worker_${monotonicFactory()()}`,
    idempotencyTtlMs = 5 * 60 * 1000,
    cleanupIntervalMs = 60 * 1000,
    httpTimeoutMs = 300_000,
    visibilityTimeoutMs = httpTimeoutMs + 60_000,
  } = config;

  let cleanupTimer: ReturnType<typeof setInterval> | null = null;

  let running = false;

  // Preserves step fan-out while preventing two workflow replays from
  // mutating the same run's event log at the same time; a lost slot race is
  // a bump-and-report merge either way, this just avoids paying it locally.
  const inflightWorkflowRuns = new Map<string, Promise<void>>();

  function runSerialized(key: string | undefined, task: () => Promise<void>): Promise<void> {
    if (!key) {
      return task();
    }
    const previous = inflightWorkflowRuns.get(key);
    const execution = (previous ?? Promise.resolve())
      .catch(() => {})
      .then(task)
      .finally(() => {
        if (inflightWorkflowRuns.get(key) === execution) {
          inflightWorkflowRuns.delete(key);
        }
      });
    inflightWorkflowRuns.set(key, execution);
    return execution;
  }

  const leases = schema.orchestratorLeases;
  async function claimRun(runId: string, owner: string): Promise<boolean> {
    const expires = sql`TIMESTAMPADD(MICROSECOND, ${(httpTimeoutMs + 30_000) * 1000}, NOW(3))`;
    return db.transaction(async (tx) => {
      await tx
        .insert(leases)
        .values({ runId, owner, expiresAt: expires })
        .onDuplicateKeyUpdate({ set: { runId: sql`${leases.runId}` } });
      const [existing] = await tx
        .select({ owner: leases.owner })
        .from(leases)
        .where(eq(leases.runId, runId))
        .for('update');
      if (!existing) throw new Error(`Missing orchestrator lease for run "${runId}"`);
      if (existing.owner === owner) return true;
      const [updated] = await tx
        .update(leases)
        .set({ owner, expiresAt: expires })
        .where(and(eq(leases.runId, runId), lte(leases.expiresAt, sql`NOW(3)`)));
      return updated.affectedRows === 1;
    });
  }

  const getDeploymentId: Queue['getDeploymentId'] = async () => 'mysql';

  const queue: Queue['queue'] = async (
    queueName: ValidQueueName,
    message: QueuePayload,
    opts?: QueueOptions,
  ) => {
    // Validates the name shape; every message rides the single flow list.
    parseQueueName(queueName);
    const envelope: JobEnvelope = { queueName, message };

    return enqueueJob(db, FLOW_QUEUE, envelope, {
      idempotencyKey: opts?.idempotencyKey,
      delaySeconds: opts?.delaySeconds,
      maxAttempts,
    });
  };

  const queueBatch: NonNullable<Queue['queueBatch']> = async (queueName, messages) => {
    parseQueueName(queueName);
    const results: QueueBatchResult[] = [];
    for (const { message, opts } of messages) {
      if (!QueuePayloadSchema.safeParse(message).success) {
        results.push({ messageId: null, error: 'Invalid queue payload', retryable: false });
        continue;
      }
      try {
        const result = await queue(queueName, message, opts);
        results.push({ messageId: result.messageId });
      } catch (error: unknown) {
        const status = WorkflowWorldError.is(error) ? error.status : undefined;
        results.push({
          messageId: null,
          error: error instanceof Error ? error.message : 'Queue publish failed',
          retryable: status === undefined || status === 429 || status >= 500,
        });
      }
    }
    return results;
  };

  const queueAuthKey = process.env.WORKFLOW_QUEUE_AUTH_KEY ?? getQueueAuthKey();
  if (!isWellFormedQueueAuthKey(queueAuthKey)) {
    throw new Error('WORKFLOW_QUEUE_AUTH_KEY must be a base64url-encoded 32-byte key');
  }
  setQueueAuthKeySource('fantasticfour/workflow-queue', {
    current: () => queueAuthKey,
    reload: async () => queueAuthKey,
  });

  const createQueueHandler: Queue['createQueueHandler'] = (queueNamePrefix, handler) => {
    return async (req) => {
      const reqQueueName = req.headers.get('x-vqs-queue-name') as ValidQueueName | null;
      const reqMessageId = req.headers.get('x-vqs-message-id') as MessageId | null;
      const attemptStr = req.headers.get('x-vqs-message-attempt');

      if (!reqQueueName || !reqMessageId || !attemptStr || !req.body) {
        return Response.json({ error: 'Missing required headers or body' }, { status: 400 });
      }
      if (!reqQueueName.startsWith(queueNamePrefix)) {
        return Response.json({ error: 'Unhandled queue' }, { status: 400 });
      }

      const attempt = Number.parseInt(attemptStr, 10);
      const invocationStartedAt = Date.now();
      const createdAt = req.headers.get('x-workflow-message-created-at');
      const deliveryCount = req.headers.get('x-workflow-message-delivery-count');
      try {
        // Tagged-JSON transport: restores Uint8Array values that dispatch()
        // encoded, keeping binary payloads (e.g. runInput.input) intact.
        const body = decodeTaggedJson(await req.text());
        const result = await handler(body, {
          attempt,
          invocationStartedAt,
          ...(createdAt ? { createdAt: new Date(createdAt) } : {}),
          ...(deliveryCount ? { deliveryCount: Number(deliveryCount) } : {}),
          queueName: reqQueueName,
          messageId: reqMessageId,
        });
        if (
          result !== null &&
          typeof result === 'object' &&
          'timeoutSeconds' in result &&
          typeof result.timeoutSeconds === 'number'
        ) {
          return Response.json({ timeoutSeconds: result.timeoutSeconds }, { status: 503 });
        }
        return Response.json({ ok: true });
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 500 });
      }
    };
  };

  async function dispatch(envelope: JobEnvelope, job: RawJobRow): Promise<Response> {
    const baseUrl = resolveBaseUrl(config);
    // Everything executes in the combined flow handler; the /step endpoint
    // no longer exists in v5.
    const url = createWorkflowUrl(baseUrl, { type: 'flow' });
    return fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [QUEUE_AUTH_HEADER]: queueAuthKey,
        'x-vqs-queue-name': envelope.queueName,
        'x-vqs-message-id': job.job_id,
        'x-vqs-message-attempt': String(job.attempt),
        'x-workflow-message-created-at': new Date(job.created_at).toISOString(),
        'x-workflow-message-delivery-count': String(job.delivery_count),
      },
      body: encodeTaggedJson(envelope.message),
      signal: AbortSignal.timeout(httpTimeoutMs),
    });
  }

  async function processJob(job: RawJobRow): Promise<void> {
    const startTime = Date.now();
    let envelope: JobEnvelope;
    try {
      envelope = decode(job.payload) as JobEnvelope;
    } catch (error) {
      metrics.recordError(FLOW_QUEUE, false);
      await handleJobFailure(db, job, error);
      return;
    }
    // Stable across redeliveries: the message id doubles as the inline-step
    // ownership liveness lease (ownerMessageId), so it must not be re-minted.
    const spec9 = isSingleOrchestratorMessage(envelope.message);
    const runId = singleOrchestratorRunIdOf(envelope.message);
    const invoke = WorkflowInvokePayloadSchema.safeParse(envelope.message);
    const legacyKey =
      !spec9 && invoke.success && !invoke.data.stepId ? `workflow:${invoke.data.runId}` : undefined;

    await runSerialized(legacyKey, async () => {
      const owner = randomUUID();
      let leased = false;
      try {
        if (runId) {
          leased = await claimRun(runId, owner);
          if (!leased) {
            await db
              .update(schema.jobs)
              .set({
                status: 'pending',
                lockedAt: null,
                lockedBy: null,
                scheduledFor: new Date(Date.now() + 250),
                attempt: job.attempt - 1,
                deliveryCount: job.delivery_count - 1,
              })
              .where(eq(schema.jobs.id, job.id));
            return;
          }
        }
        const response = await dispatch(envelope, job);

        if (response.ok) {
          await completeJob(db, job);
          metrics.recordProcessed(FLOW_QUEUE, Date.now() - startTime);
          return;
        }

        const text = await response.text();

        if (response.status === 503) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = null;
          }
          if (
            parsed &&
            typeof parsed === 'object' &&
            'timeoutSeconds' in parsed &&
            typeof parsed.timeoutSeconds === 'number' &&
            Number.isFinite(parsed.timeoutSeconds) &&
            parsed.timeoutSeconds >= 0
          ) {
            const timeoutMs = Math.min(parsed.timeoutSeconds, 86400) * 1000;
            await db
              .update(schema.jobs)
              .set({
                status: 'pending',
                lockedAt: null,
                lockedBy: null,
                scheduledFor: new Date(Date.now() + timeoutMs),
                attempt: spec9 && timeoutMs > 0 ? job.attempt : job.attempt - 1,
              })
              .where(eq(schema.jobs.id, job.id));
            return;
          }
        }

        throw new Error(`HTTP ${response.status}: ${text}`);
      } catch (error) {
        const isRetry = (job.attempt ?? 1) < (job.max_attempts ?? maxAttempts);
        metrics.recordError(FLOW_QUEUE, isRetry);
        console.error(
          `[world-mysql processJob] Error processing job ${job.job_id} (attempt ${job.attempt}/${job.max_attempts}):`,
          error instanceof Error ? error.message : error,
        );
        await handleJobFailure(db, job, error);
      } finally {
        if (leased && runId) {
          await db
            .delete(leases)
            .where(and(eq(leases.runId, runId), eq(leases.owner, owner)))
            .catch((error: unknown) =>
              console.error('Could not release Workflow orchestrator lease', error),
            );
        }
      }
    });
  }

  async function worker(workerIdx: number) {
    const wId = `${workerId}_flow_${workerIdx}`;

    while (running) {
      try {
        const job = await fetchJob(db, FLOW_QUEUE, wId);
        if (job) {
          await processJob(job);
        } else {
          await delay(pollIntervalMs);
        }
      } catch (error) {
        console.error(`[world-mysql worker ${wId}] Error:`, error);
        await delay(1000);
      }
    }
  }

  const workerLoops: Promise<void>[] = [];
  let cleanup: Promise<void> | undefined;

  function stop() {
    running = false;
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
    debug('Stopped queue workers and cleanup timer');
  }

  function startWorkers() {
    for (let i = 0; i < concurrency; i++) {
      workerLoops.push(
        worker(i).catch((error: unknown) => {
          console.error(`[world-mysql] Worker for ${FLOW_QUEUE} crashed:`, error);
        }),
      );
    }
  }

  function scheduleCleanup() {
    if (cleanup) return;
    cleanup = (async () => {
      await cleanupExpiredIdempotencyKeys(db, idempotencyTtlMs);
      await reclaimStaleJobs(db, visibilityTimeoutMs);
      await db.delete(leases).where(lte(leases.expiresAt, sql`NOW(3)`));
    })()
      .catch((error: unknown) => {
        debug('Error cleaning up the queue', { error });
      })
      .finally(() => {
        cleanup = undefined;
      });
  }

  return {
    queueAuthMode: 'loopback' as const,
    createQueueHandler,
    getDeploymentId,
    queue,
    queueBatch,
    async start() {
      running = true;

      // Recover jobs orphaned by a previous crashed process before workers
      // start pulling new work.
      try {
        await reclaimStaleJobs(db, visibilityTimeoutMs);
      } catch (error) {
        debug('Error reclaiming stale jobs on start', { error });
      }

      startWorkers();

      cleanupTimer = setInterval(scheduleCleanup, cleanupIntervalMs);

      debug('Started queue workers and cleanup timer', {
        concurrency,
        pollIntervalMs,
        idempotencyTtlMs,
        cleanupIntervalMs,
        visibilityTimeoutMs,
      });
    },
    stop,
    async close() {
      stop();
      await Promise.all(workerLoops);
      workerLoops.length = 0;
      await cleanup;
    },
    async getMetrics(queueName: string): Promise<QueueMetrics> {
      return metrics.getMetrics(db, queueName);
    },
  };
}
