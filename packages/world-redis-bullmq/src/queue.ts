import { uint8ArrayReplacer } from '@fantasticfour/shared';
import { hasBinary } from './util.js';
import {
  MessageId,
  type Queue as QueueInterface,
  type QueueBatchResult,
  type QueueOptions,
  type QueuePayload,
  QueuePayloadSchema,
  isSingleOrchestratorMessage,
  singleOrchestratorRunIdOf,
  type ValidQueueName,
} from '@workflow/world';
import {
  createLogLimiter,
  createWorkflowUrl,
  isQueueAuthRefusal,
  QUEUE_AUTH_HEADER,
  setQueueAuthKeySource,
} from '@workflow/utils';
import {
  DelayedError,
  type ConnectionOptions,
  type Job,
  Queue,
  UnrecoverableError,
  Worker,
} from 'bullmq';
import { Redis } from 'ioredis';
import { monotonicFactory } from 'ulid';
import type { RedisWorldConfig } from './config.js';
import { createQueueAuthKeyStore } from './queue-auth.js';
import { debug } from './util.js';

/** Auth refusals of one job, with no new key to retry with, after which it
 * fails (matches world-local). */
const MAX_QUEUE_AUTH_REFUSALS = 5;
/** Immediate retries after a refusal that a freshly reloaded key fixes. */
const MAX_UNCOUNTED_KEY_ROTATIONS = 16;
/** How long a run's orchestrator lease outlives its holder's last renewal. */
const RUN_LEASE_MS = 30_000;
/** How often a delivery renews its run's lease. */
const RUN_LEASE_RENEW_MS = 10_000;
/** When a job parked behind its run's lease retries if no release wakes it. */
const RUN_LEASE_BACKSTOP_MS = 5_000;

/** Takes the run's lease when it is free or already this job's (a stalled
 * job re-run keeps its id). */
const LUA_TAKE_RUN_LEASE = `
  local holder = redis.call('GET', KEYS[1])
  if holder and holder ~= ARGV[1] then return 0 end
  redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]))
  return 1
`;

/** Registers a parked job with the run's holder, or reports the lease free. */
const LUA_PARK_ON_RUN_LEASE = `
  if not redis.call('GET', KEYS[1]) then return 1 end
  redis.call('SADD', KEYS[2], ARGV[1])
  redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[2]))
  return 0
`;

const LUA_RENEW_RUN_LEASE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  return redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
`;

/** Frees the run's lease and returns the jobs parked behind it. */
const LUA_RELEASE_RUN_LEASE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return {} end
  redis.call('DEL', KEYS[1])
  local parked = redis.call('SMEMBERS', KEYS[2])
  redis.call('DEL', KEYS[2])
  return parked
`;

/** Headers only the worker sets; a caller cannot supply them. */
const RESERVED_HEADERS = new Set([
  QUEUE_AUTH_HEADER,
  'x-vqs-queue-name',
  'x-vqs-message-id',
  'x-vqs-message-attempt',
  'x-vqs-message-delivery-count',
  'x-vqs-message-created-at',
]);

/** Caller headers minus the ones the worker owns. */
function callerHeaders(headers: Record<string, string> | undefined) {
  if (!headers) return undefined;
  const kept = Object.entries(headers).filter(
    ([name]) => !RESERVED_HEADERS.has(name.toLowerCase()),
  );
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/**
 * Queue statistics from BullMQ, useful for monitoring and observability.
 */
export interface QueueStats {
  /** Jobs waiting to be processed */
  waiting: number;
  /** Jobs currently being processed */
  active: number;
  /** Successfully completed jobs (still retained) */
  completed: number;
  /** Failed jobs (still retained) */
  failed: number;
  /** Jobs scheduled for future execution */
  delayed: number;
}

/**
 * Node coerces a timer delay above this to 1 ms. BullMQ derives its lock
 * renewal timer from lockDuration, so the option is capped here.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

interface QueueJobData {
  /** The full workflow queue name (e.g. `__wkf_workflow_wrun_...`) */
  queueName: ValidQueueName;
  /**
   * The queue payload, serialized with the tagged-JSON transport, forwarded
   * verbatim as the fetch body. Pre-serializing keeps Uint8Array values (e.g.
   * the resilient-start runInput.input) intact through BullMQ's own JSON
   * serialization of job data.
   */
  message: string;
  /** caller headers forwarded on every delivery */
  headers?: Record<string, string>;
  /** consecutive queue auth refusals with no new key to retry with */
  authRefusals?: number;
  /** The single-orchestrator run whose deliveries this job is serialized with. */
  orchestratorRunId?: string;
  /** A message of a spec 9+ run, where `{ timeoutSeconds }` results are queue control. */
  singleOrchestrator?: true;
  /** Moves to active spent parked behind the run's lease, never delivered. */
  leaseDeferrals?: number;
  /** `{ timeoutSeconds > 0 }` redeliveries of a single-orchestrator message,
   * each one an attempt. */
  countedDeferrals?: number;
}

/**
 * JSON transport that preserves Uint8Array values via a tagged envelope
 * ({ __type: 'Uint8Array', data: '<base64>' }), matching the upstream
 * world-local/world-postgres queue transports. Required because BullMQ
 * JSON-serializes job data, which would otherwise mangle binary payloads.
 */
// Same fast path as storage: a replacer/reviver forces V8 off its fast path,
// costing ~2.6x on serialize and ~8x on parse. Queue payloads carry the same
// step inputs and results, so this applies per enqueue and dequeue.
function serializeQueueMessage(message: unknown): string {
  return hasBinary(message) ? JSON.stringify(message, uint8ArrayReplacer) : JSON.stringify(message);
}

function queueMessageReviver(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === 'object') {
    const tagged = value as { __type?: unknown; data?: unknown };
    if (tagged.__type === 'Uint8Array' && typeof tagged.data === 'string') {
      return new Uint8Array(Buffer.from(tagged.data, 'base64'));
    }
  }
  return value;
}

function deserializeQueueMessage(text: string): QueuePayload {
  // Queue messages carry no Date fields, so with the tag absent a plain parse
  // is exactly equivalent.
  return (
    text.includes('"__type"') ? JSON.parse(text, queueMessageReviver) : JSON.parse(text)
  ) as QueuePayload;
}

/**
 * Build the HTTP callback URL the BullMQ worker will POST to. The user must
 * mount `world.createQueueHandler(...)` at `/.well-known/workflow/v1/flow`
 * (the Workflow DevKit convention).
 */
function resolveBaseUrl(config: RedisWorldConfig): string {
  if (config.baseUrl) return config.baseUrl;
  if (process.env.WORKFLOW_BASE_URL) return process.env.WORKFLOW_BASE_URL;
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

/**
 * BullMQ-backed Queue. Job dispatch happens via HTTP fetch to the user's
 * server; this package does not embed a workflow runtime.
 *
 * One BullMQ queue per world: `${prefix}flows`. Steps travel on the workflow
 * topic (v5 retired the step queue kind) carrying stepId/stepName in the
 * payload, and execute in the combined flow handler. Waits are plain
 * delaySeconds continuations, which BullMQ parks in its delayed set; a
 * suspension enqueues its steps and waits as one parallel batch of jobs,
 * each an independent job here.
 */
export function createQueue(
  redis: Redis,
  config: RedisWorldConfig,
): QueueInterface & {
  start(): Promise<void>;
  close(): Promise<void>;
  getQueueStats(): Promise<QueueStats>;
} {
  const generateMessageId = monotonicFactory();

  const prefix = config.jobPrefix || 'workflow_';
  const queueName = `${prefix}flows`;

  const maxAttempts = config.maxAttempts ?? 5;
  const backoffType = config.backoffType ?? 'exponential';
  const backoffDelayMs = config.backoffDelayMs ?? 1000;
  const httpTimeoutMs = config.httpTimeoutMs ?? 300_000;
  const stalledInterval = config.stalledInterval ?? 30_000;
  const maxStalledCount = config.maxStalledCount ?? 1;
  const lockDuration = config.lockDuration;
  if (
    lockDuration !== undefined &&
    (!Number.isSafeInteger(lockDuration) || lockDuration <= 0 || lockDuration > MAX_TIMER_DELAY_MS)
  ) {
    throw new RangeError(
      `lockDuration must be a positive integer <= ${MAX_TIMER_DELAY_MS}, got ${lockDuration}`,
    );
  }
  const idempotencyTtlMs = config.idempotencyTtlMs;

  // Reuse the full ioredis options (tls, username, path, sentinels, ...) so
  // rediss:// and ACL setups work for the queue half too; an allowlist here
  // would silently drop fields. BullMQ manages its own key prefixes and
  // rejects ioredis keyPrefix, so strip it; maxRetriesPerRequest: null is
  // required by BullMQ for blocking connections.
  // Auto-pipelining is a storage-side setting. BullMQ workers hold blocking
  // connections (BZPOPMIN and friends), where batching a blocking call
  // together with other commands would stall them behind it, so it is dropped
  // here rather than inherited.
  const {
    keyPrefix: _unsupportedByBullmq,
    enableAutoPipelining: _storageOnly,
    ...redisOptions
  } = redis.options;
  // Cast: bullmq's ConnectionOptions type doesn't allow retryStrategy: null,
  // though ioredis accepts it fine at runtime.
  const connectionOptions = {
    ...redisOptions,
    maxRetriesPerRequest: null,
  } as ConnectionOptions;

  // The producer side runs on a client this module owns, so close() can drop
  // it: BullMQ QUITs connections it owns, which never settles mid-reconnect.
  const producerRedis = new Redis({ ...redisOptions, maxRetriesPerRequest: null });
  const bullQueue = new Queue<QueueJobData>(queueName, { connection: producerRedis });
  let worker: Worker<QueueJobData> | undefined;

  // One key per job prefix, shared through Redis so every process accepts
  // deliveries from the others.
  const authKey = createQueueAuthKeyStore(redis, `${prefix}queue-auth-key`);
  const authSourceId = `@fantasticfour/world-redis-bullmq//${queueName}//${generateMessageId()}`;
  setQueueAuthKeySource(authSourceId, { current: authKey.current, reload: () => authKey.reload() });
  const logAuthRefusal = createLogLimiter();

  /** The BullMQ job for one message. */
  function jobFor(name: ValidQueueName, message: QueuePayload, opts: QueueOptions | undefined) {
    const messageId = MessageId.parse(`msg_${generateMessageId()}`);
    const delayMs = opts?.delaySeconds ? Math.max(0, opts.delaySeconds * 1000) : undefined;
    const orchestratorRunId = singleOrchestratorRunIdOf(message);
    return {
      messageId,
      name,
      data: {
        queueName: name,
        message: serializeQueueMessage(message),
        headers: callerHeaders(opts?.headers),
        ...(orchestratorRunId !== undefined && { orchestratorRunId }),
        ...(isSingleOrchestratorMessage(message) && { singleOrchestrator: true as const }),
      },
      opts: {
        jobId: messageId,
        delay: delayMs,
        attempts: maxAttempts,
        backoff: { type: backoffType, delay: backoffDelayMs },
        // BullMQ native deduplication. Without a ttl the dedup key lives
        // until the job completes or fails (BullMQ deletes it on
        // finalization), the release-on-completion semantics core relies on
        // when it re-enqueues pending steps with the same idempotencyKey on
        // every replay. A ttl is only applied when explicitly configured.
        ...(opts?.idempotencyKey && {
          deduplication: {
            id: opts.idempotencyKey,
            ...(idempotencyTtlMs !== undefined && { ttl: idempotencyTtlMs }),
          },
        }),
        removeOnComplete: { age: 86_400, count: 1000 },
        removeOnFail: { age: 7 * 86_400 },
      },
    };
  }

  // Core treats queue() success as a durability guarantee, so add()
  // failures must propagate. BullMQ does NOT throw on dedup hits; the
  // addJob script returns the existing job id, so any rejection here is a
  // real failure (connection loss, OOM, ...) and swallowing it would strand
  // the run.
  const queue: QueueInterface['queue'] = async (name, message, opts) => {
    const job = jobFor(name, message, opts);
    await bullQueue.add(job.name, job.data, job.opts);
    return { messageId: job.messageId };
  };

  /** Every valid message in one `addBulk` transaction. A failed transaction
   * adds none of them, so it rejects the whole batch. */
  const queueBatch: NonNullable<QueueInterface['queueBatch']> = async (name, messages) => {
    const planned = messages.map(({ message, opts }) =>
      QueuePayloadSchema.safeParse(message).success ? jobFor(name, message, opts) : undefined,
    );
    const jobs = planned.filter((job) => job !== undefined);
    if (jobs.length > 0) await bullQueue.addBulk(jobs);
    return planned.map((job): QueueBatchResult =>
      job
        ? { messageId: job.messageId }
        : { messageId: null, error: 'Invalid queue payload', retryable: false },
    );
  };

  const runLeaseKey = (runId: string) => `${prefix}run-lease:${runId}`;
  const parkedKey = (runId: string) => `${prefix}run-lease:${runId}:parked`;

  /** Wakes jobs parked behind a released lease. A job no longer delayed was
   * woken already (its backstop fired or it found the lease free). */
  async function wakeParked(jobIds: readonly string[]) {
    for (const id of jobIds) {
      const parked = await bullQueue.getJob(id);
      if (!parked) continue;
      try {
        await parked.promote();
      } catch (error) {
        if (await parked.isDelayed()) {
          console.error(
            `[world-redis-bullmq worker] could not wake ${id}; its backstop will`,
            error,
          );
        }
      }
    }
  }

  /**
   * Delivers a single-orchestrator run's orchestrator messages one at a time
   * (`maxConcurrency`): a job that finds its run's lease held parks in the
   * delayed set, undelivered, until the holder's release wakes it.
   */
  async function processJob(job: Job<QueueJobData>, token?: string): Promise<void> {
    const runId = job.data.orchestratorRunId;
    const jobId = job.id;
    if (runId === undefined || jobId === undefined) return deliverJob(job, token);

    const leaseKey = runLeaseKey(runId);
    const taken = await redis.eval(LUA_TAKE_RUN_LEASE, 1, leaseKey, jobId, RUN_LEASE_MS);
    if (taken !== 1) {
      await job.updateData({ ...job.data, leaseDeferrals: (job.data.leaseDeferrals ?? 0) + 1 });
      await job.moveToDelayed(Date.now() + RUN_LEASE_BACKSTOP_MS, token);
      // Registered only once delayed, so a release can always promote it;
      // a lease freed in between is taken by the job's immediate retry.
      const free = await redis.eval(
        LUA_PARK_ON_RUN_LEASE,
        2,
        leaseKey,
        parkedKey(runId),
        jobId,
        RUN_LEASE_MS * 2,
      );
      if (free === 1) await job.promote();
      throw new DelayedError();
    }

    const renew = setInterval(() => {
      redis
        .eval(LUA_RENEW_RUN_LEASE, 1, leaseKey, jobId, RUN_LEASE_MS)
        .catch((error: unknown) =>
          console.error(`[world-redis-bullmq worker] could not renew ${leaseKey}`, error),
        );
    }, RUN_LEASE_RENEW_MS);
    try {
      return await deliverJob(job, token);
    } finally {
      clearInterval(renew);
      await releaseRunLease(runId, jobId);
    }
  }

  /** The delivery's outcome stands either way: an unreleased lease lapses and
   * parked jobs retry at their backstop. */
  async function releaseRunLease(runId: string, jobId: string): Promise<void> {
    const leaseKey = runLeaseKey(runId);
    try {
      const parked = await redis.eval(LUA_RELEASE_RUN_LEASE, 2, leaseKey, parkedKey(runId), jobId);
      if (!Array.isArray(parked) || !parked.every((id) => typeof id === 'string')) {
        throw new Error(`Unexpected run lease release reply: ${String(parked)}`);
      }
      await wakeParked(parked);
    } catch (error) {
      console.error(`[world-redis-bullmq worker] could not release ${leaseKey}`, error);
    }
  }

  async function deliverJob(job: Job<QueueJobData>, token?: string): Promise<void> {
    const baseUrl = resolveBaseUrl(config);
    const url = createWorkflowUrl(baseUrl, { type: 'flow' });
    const messageId = job.id ?? `msg_${generateMessageId()}`;

    let sentKey = await authKey.get();
    const send = () =>
      fetch(url, {
        method: 'POST',
        headers: {
          ...job.data.headers,
          'content-type': 'application/json',
          [QUEUE_AUTH_HEADER]: sentKey,
          'x-vqs-queue-name': job.data.queueName,
          'x-vqs-message-id': messageId,
          'x-vqs-message-attempt': String(job.attemptsMade + 1 + (job.data.countedDeferrals ?? 0)),
          // BullMQ counts every move to active, stalls and deferrals included;
          // a move that parked behind the run's lease delivered nothing.
          'x-vqs-message-delivery-count': String(
            Math.max(job.attemptsStarted - (job.data.leaseDeferrals ?? 0), 1),
          ),
          'x-vqs-message-created-at': new Date(job.timestamp).toISOString(),
        },
        body: job.data.message,
        signal: AbortSignal.timeout(httpTimeoutMs),
      });

    let response = await send();
    // Another process may have written a new key (e.g. after a Redis
    // flush): retry at once with it, without counting a refusal.
    for (
      let rotations = 0;
      isQueueAuthRefusal(response) && rotations < MAX_UNCOUNTED_KEY_ROTATIONS;
      rotations++
    ) {
      const reloaded = await authKey.reload(true);
      if (reloaded === undefined || reloaded === sentKey) break;
      await response.body?.cancel();
      sentKey = reloaded;
      response = await send();
    }

    if (response.ok) return;

    const text = await response.text();

    // A refused delivery touched no run, so it is deferred without spending
    // an attempt, and failed for good after a few refusals.
    if (isQueueAuthRefusal(response)) {
      const authRefusals = (job.data.authRefusals ?? 0) + 1;
      if (authRefusals < MAX_QUEUE_AUTH_REFUSALS) {
        await job.updateData({ ...job.data, authRefusals });
        await job.moveToDelayed(Date.now() + backoffDelayMs * 2 ** (authRefusals - 1), token);
        throw new DelayedError();
      }
      logAuthRefusal((refusedSinceLastLog) =>
        console.error(
          `[world-redis-bullmq worker] dropping ${messageId}: the app refused it as unauthenticated ${authRefusals} times. Every sender and the app must share the Redis key ${prefix}queue-auth-key.`,
          { refusedSinceLastLog },
        ),
      );
      throw new UnrecoverableError(`Queue auth refused ${authRefusals} times`);
    }

    // 503 with { timeoutSeconds } means "retry later without consuming an
    // attempt": defer the job via BullMQ's delayed queue. BullMQ requires
    // throwing DelayedError after moveToDelayed so the worker skips its
    // completion/failure machinery for this invocation.
    if (response.status === 503) {
      let timeoutSeconds: number | undefined;
      try {
        const parsed = JSON.parse(text) as { timeoutSeconds?: unknown };
        if (typeof parsed?.timeoutSeconds === 'number') {
          timeoutSeconds = parsed.timeoutSeconds;
        }
      } catch {
        // fall through to generic failure
      }
      if (timeoutSeconds !== undefined) {
        const delayMs = Math.max(0, timeoutSeconds) * 1000;
        // On a single-orchestrator run a delayed redelivery is an attempt and
        // `{ timeoutSeconds: 0 }` (a handoff) is not.
        if (delayMs > 0 && job.data.singleOrchestrator === true) {
          await job.updateData({
            ...job.data,
            countedDeferrals: (job.data.countedDeferrals ?? 0) + 1,
          });
        }
        await job.moveToDelayed(Date.now() + delayMs, token);
        throw new DelayedError();
      }
    }

    throw new Error(`HTTP ${response.status}: ${text}`);
  }

  const createQueueHandler: QueueInterface['createQueueHandler'] = (queueNamePrefix, handler) => {
    return async (req) => {
      const invocationStartedAt = Date.now();
      const name = req.headers.get('x-vqs-queue-name') as ValidQueueName | null;
      const messageId = req.headers.get('x-vqs-message-id') as MessageId | null;
      const attemptStr = req.headers.get('x-vqs-message-attempt');

      if (!name || !messageId || !attemptStr || !req.body) {
        return Response.json({ error: 'Missing required headers or body' }, { status: 400 });
      }
      if (!name.startsWith(queueNamePrefix)) {
        return Response.json({ error: 'Unhandled queue' }, { status: 400 });
      }

      const attempt = Number.parseInt(attemptStr, 10);
      const deliveryCountStr = req.headers.get('x-vqs-message-delivery-count');
      const createdAtStr = req.headers.get('x-vqs-message-created-at');
      const deliveryCount = deliveryCountStr ? Number.parseInt(deliveryCountStr, 10) : attempt;
      const createdAt = createdAtStr ? new Date(createdAtStr) : undefined;
      if (
        !Number.isInteger(attempt) ||
        !Number.isInteger(deliveryCount) ||
        (createdAt && Number.isNaN(createdAt.getTime()))
      ) {
        return Response.json({ error: 'Malformed delivery headers' }, { status: 400 });
      }

      try {
        const body = deserializeQueueMessage(await req.text());
        const result = await handler(body, {
          attempt,
          deliveryCount,
          ...(createdAt && { createdAt }),
          invocationStartedAt,
          queueName: name,
          messageId,
        });

        if (
          typeof result === 'object' &&
          result !== null &&
          'timeoutSeconds' in result &&
          typeof result.timeoutSeconds === 'number'
        ) {
          return Response.json({ timeoutSeconds: result.timeoutSeconds }, { status: 503 });
        }
        return Response.json({ ok: true });
      } catch (error) {
        debug('queue handler error:', error);
        return Response.json({ error: String(error) }, { status: 500 });
      }
    };
  };

  const getDeploymentId: QueueInterface['getDeploymentId'] = async () => 'redis';

  async function startWorker() {
    if (worker) return;
    const concurrency = config.queueConcurrency || 10;

    worker = new Worker<QueueJobData>(queueName, processJob, {
      connection: connectionOptions,
      concurrency,
      stalledInterval,
      maxStalledCount,
      ...(lockDuration !== undefined && { lockDuration }),
      // Low drainDelay reduces idle pickup latency.
      drainDelay: 300,
    });

    worker.on('failed', (job, err) => {
      console.error(`Job ${job?.id} failed:`, err);
    });
    worker.on('error', (err) => {
      console.error('Worker error:', err);
    });

    await worker.waitUntilReady();
  }

  async function getQueueStats(): Promise<QueueStats> {
    const counts = await bullQueue.getJobCounts(
      'waiting',
      'active',
      'completed',
      'failed',
      'delayed',
    );
    return {
      waiting: counts.waiting,
      active: counts.active,
      completed: counts.completed,
      failed: counts.failed,
      delayed: counts.delayed,
    };
  }

  return {
    createQueueHandler,
    getDeploymentId,
    queue,
    queueBatch,
    queueAuthMode: 'loopback' as const,
    getQueueStats,
    async start() {
      await startWorker();
    },
    async close() {
      setQueueAuthKeySource(authSourceId, undefined);
      if (worker) {
        // A graceful close QUITs, which ioredis never settles while it is
        // reconnecting; with the server unreachable there is nothing to flush.
        const force = redis.status !== 'ready';
        await worker.close(force);
        worker = undefined;
      }
      await bullQueue.close();
      producerRedis.disconnect();
    },
  };
}
