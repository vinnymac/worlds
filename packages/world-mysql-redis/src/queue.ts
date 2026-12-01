import { randomUUID } from 'node:crypto';
import { WorkflowWorldError } from '@workflow/errors';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MessageId,
  parseQueueName,
  isSingleOrchestratorMessage,
  singleOrchestratorRunIdOf,
  type Queue,
  type QueueBatchResult,
  type QueuePayload,
  QueuePayloadSchema,
  type ValidQueueName,
} from '@workflow/world';
import {
  createWorkflowUrl,
  getQueueAuthKey,
  isWellFormedQueueAuthKey,
  QUEUE_AUTH_HEADER,
  setQueueAuthKeySource,
} from '@workflow/utils';
import type { Redis } from 'ioredis';
import { monotonicFactory } from 'ulid';
import { parse, stringify } from '@fantasticfour/shared';
import type { MysqlRedisWorldConfig } from './config.js';

interface MessageEnvelope {
  createdAt?: number;
  /** ulid-based id for this message; stable across delivery attempts, which
   * the runtime relies on for the inline-step ownership lease */
  messageId: string;
  /** effective idempotency key (caller's, else the messageId fallback), so
   * ack and dead-letter release the exact reservation `queue()` took */
  idempotencyKey?: string;
  queueName: ValidQueueName;
  /** 1-indexed attempt counter */
  attempt: number;
  /** the workflow payload, forwarded as the HTTP fetch body */
  message: QueuePayload;
}

/** How long an idempotency reservation is held (seconds). */
const IDEMPOTENCY_TTL_SECONDS = 86_400;

/** Extra slack past the HTTP timeout before a processing lease is reclaimed. */
const LEASE_GRACE_MS = 30_000;

/** How often the delayed-delivery pump and lease reclaimer run. */
const MAINTENANCE_INTERVAL_MS = 250;

/** Max entries moved per maintenance pass. */
const MAINTENANCE_BATCH_SIZE = 100;

/** How long a worker blocks waiting for an item before re-checking stop. */
const POP_TIMEOUT_SECONDS = 5;

/**
 * Atomically reserve an idempotency key and enqueue the payload.
 * Immediate deliveries go to the ready list; delayed deliveries go to the
 * delayed sorted set (scored by deliver-at) so they survive restarts.
 *
 * KEYS[1] = idempotency key, KEYS[2] = ready list, KEYS[3] = delayed zset
 * ARGV[1] = payload, ARGV[2] = deliverAtMs ('0' = immediate),
 * ARGV[3] = idempotency TTL seconds, ARGV[4] = pubsub channel
 */
const ENQUEUE_SCRIPT = `
local reserved = redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[3])
if not reserved then
  return 0
end
if ARGV[2] == '0' then
  redis.call('LPUSH', KEYS[2], ARGV[1])
  redis.call('PUBLISH', ARGV[4], 'new')
else
  redis.call('ZADD', KEYS[3], ARGV[2], ARGV[1])
end
return 1
`;

/**
 * Move due entries from the delayed sorted set to the ready list.
 *
 * KEYS[1] = delayed zset, KEYS[2] = ready list
 * ARGV[1] = now (ms), ARGV[2] = batch limit, ARGV[3] = pubsub channel
 */
const MOVE_DUE_SCRIPT = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
for _, item in ipairs(due) do
  redis.call('ZREM', KEYS[1], item)
  redis.call('LPUSH', KEYS[2], item)
end
if #due > 0 then
  redis.call('PUBLISH', ARGV[3], 'new')
end
return #due
`;

/**
 * Requeue processing-list entries whose lease expired (worker died mid-flight).
 *
 * KEYS[1] = lease zset, KEYS[2] = processing list, KEYS[3] = ready list
 * ARGV[1] = now (ms), ARGV[2] = batch limit
 */
const RECLAIM_SCRIPT = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
local moved = 0
for _, item in ipairs(due) do
  redis.call('ZREM', KEYS[1], item)
  if redis.call('LREM', KEYS[2], 1, item) > 0 then
    redis.call('LPUSH', KEYS[3], item)
    moved = moved + 1
  end
end
return moved
`;

/**
 * Assign a lease to processing-list entries that have none. This closes the
 * crash window between BRPOPLPUSH and the worker's lease registration: an
 * orphaned entry adopted here will later expire and be reclaimed.
 *
 * KEYS[1] = processing list, KEYS[2] = lease zset
 * ARGV[1] = lease deadline (ms)
 */
const ADOPT_ORPHANS_SCRIPT = `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
local adopted = 0
for _, item in ipairs(items) do
  if not redis.call('ZSCORE', KEYS[2], item) then
    redis.call('ZADD', KEYS[2], ARGV[1], item)
    adopted = adopted + 1
  end
end
return adopted
`;

function resolveBaseUrl(config: MysqlRedisWorldConfig): string {
  if (config.baseUrl) return config.baseUrl;
  if (process.env.WORKFLOW_BASE_URL) return process.env.WORKFLOW_BASE_URL;
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

function computeBackoffMs(attempt: number, config: MysqlRedisWorldConfig): number {
  const base = config.backoffDelayMs ?? 1000;
  if (config.backoffType === 'fixed') return base;
  return base * 2 ** Math.max(0, attempt - 1);
}

/**
 * MySQL-Redis queue.
 *
 * One Redis list per world (`${prefix}flows`) carries queued envelopes. Steps
 * travel on the workflow topic (v5 retired the step queue kind) and execute in
 * the combined flow handler. `queue()` LPUSHes; workers BRPOPLPUSH onto a
 * processing list and dispatch via HTTP fetch to
 * `${baseUrl}/.well-known/workflow/v1/flow`.
 *
 * Durability model (at-least-once):
 * - Delayed deliveries (enqueue delaySeconds, retry backoff, 503 suspension)
 *   live in a `:delayed` sorted set scored by deliver-at time; a maintenance
 *   pump atomically moves due entries to the ready list. No delivery ever
 *   depends on an in-process timer surviving.
 * - Every popped item gets a lease in a `:leases` sorted set; entries whose
 *   lease expires (worker crashed mid-dispatch) are atomically moved back to
 *   the ready list by the reclaimer.
 * - Messages that exhaust maxAttempts are pushed to a `:dlq` list and their
 *   idempotency reservation is released so core's replay-driven re-enqueue
 *   can self-heal the run.
 * - Idempotency reservations are per-key strings with a 24h TTL, released on
 *   successful dispatch.
 *
 * Envelopes are serialized with the shared tagged-JSON codec so Uint8Array
 * values (e.g. the CBOR-transport `runInput.input` on workflow messages)
 * survive the queue round-trip intact. A suspension dispatches its steps and
 * waits as one parallel batch of messages; each is an independent envelope.
 */
export function createQueue(
  redis: Redis,
  config: MysqlRedisWorldConfig,
): Queue & { start(): Promise<void>; stop(): void; close(): Promise<void> } {
  const generateMessageId = monotonicFactory();
  const maxAttempts = config.maxAttempts ?? 5;
  const httpTimeoutMs = config.httpTimeoutMs ?? 300_000;
  const leaseMs = httpTimeoutMs + LEASE_GRACE_MS;

  const prefix = config.jobPrefix || 'workflow_';
  const flowsList = `${prefix}flows`;

  let stopped = false;

  const keysFor = (listKey: string) => ({
    ready: listKey,
    delayed: `${listKey}:delayed`,
    processing: `${listKey}:processing`,
    leases: `${listKey}:leases`,
    dlq: `${listKey}:dlq`,
    channel: `chan:${listKey}`,
    idempotency: (key: string) => `${listKey}:idempotent:${key}`,
  });

  const getDeploymentId: Queue['getDeploymentId'] = async () =>
    config.deploymentId ?? 'mysql-redis';

  const queue: Queue['queue'] = async (queueName, message, opts) => {
    const keys = keysFor(flowsList);
    const messageId = MessageId.parse(`msg_${generateMessageId()}`);

    const idempotencyKey = opts?.idempotencyKey ?? messageId;

    const envelope: MessageEnvelope = {
      createdAt: Date.now(),
      messageId,
      idempotencyKey,
      queueName,
      attempt: 1,
      message,
    };
    const payload = stringify(envelope);
    const deliverAtMs = opts?.delaySeconds ? Date.now() + Math.max(0, opts.delaySeconds * 1000) : 0;

    await redis.eval(
      ENQUEUE_SCRIPT,
      3,
      keys.idempotency(idempotencyKey),
      keys.ready,
      keys.delayed,
      payload,
      String(deliverAtMs),
      String(IDEMPOTENCY_TTL_SECONDS),
      keys.channel,
    );

    return { messageId };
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
        const body = parse<unknown>(await req.text());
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

  async function dispatch(envelope: MessageEnvelope, deliveryCount: number): Promise<Response> {
    const baseUrl = resolveBaseUrl(config);
    const url = createWorkflowUrl(baseUrl, { type: 'flow' });
    return fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [QUEUE_AUTH_HEADER]: queueAuthKey,
        'x-vqs-queue-name': envelope.queueName,
        'x-vqs-message-id': envelope.messageId,
        'x-vqs-message-attempt': String(envelope.attempt),
        'x-workflow-message-delivery-count': String(deliveryCount),
        ...(envelope.createdAt === undefined
          ? {}
          : { 'x-workflow-message-created-at': new Date(envelope.createdAt).toISOString() }),
      },
      body: stringify(envelope.message),
      signal: AbortSignal.timeout(httpTimeoutMs),
    });
  }

  /** Remove a handled item from the processing list and its lease. */
  async function ack(
    workerRedis: Redis,
    listKey: string,
    item: string,
    releaseIdempotencyKey?: string,
  ): Promise<void> {
    const keys = keysFor(listKey);
    const multi = workerRedis.multi().lrem(keys.processing, 1, item).zrem(keys.leases, item);
    if (releaseIdempotencyKey) {
      multi.del(keys.idempotency(releaseIdempotencyKey));
    }
    await multi.exec();
  }

  /**
   * Durably schedule a payload for redelivery: add it to the delayed sorted
   * set BEFORE removing the in-flight copy, so a crash between the two steps
   * duplicates (at-least-once) instead of losing the message.
   */
  async function requeueLater(
    workerRedis: Redis,
    listKey: string,
    item: string,
    payload: string,
    deliverAtMs: number,
  ): Promise<void> {
    const keys = keysFor(listKey);
    await workerRedis
      .multi()
      .zadd(keys.delayed, deliverAtMs, payload)
      .lrem(keys.processing, 1, item)
      .zrem(keys.leases, item)
      .exec();
  }

  /** Move an exhausted message to the dead-letter list and release its key. */
  async function deadLetter(
    workerRedis: Redis,
    listKey: string,
    item: string,
    releaseIdempotencyKey?: string,
  ): Promise<void> {
    const keys = keysFor(listKey);
    const multi = workerRedis
      .multi()
      .lpush(keys.dlq, item)
      .lrem(keys.processing, 1, item)
      .zrem(keys.leases, item);
    if (releaseIdempotencyKey) {
      multi.del(keys.idempotency(releaseIdempotencyKey));
    }
    await multi.exec();
  }

  async function processItem(workerRedis: Redis, listKey: string, item: string): Promise<void> {
    let envelope: MessageEnvelope;
    try {
      envelope = parse<MessageEnvelope>(item);
    } catch (error) {
      console.error(`[world-mysql-redis worker] invalid envelope on ${listKey}:`, error);
      await ack(workerRedis, listKey, item);
      return;
    }

    const retryOrDeadLetter = async (reason: string) => {
      if (envelope.attempt < maxAttempts) {
        const next: MessageEnvelope = { ...envelope, attempt: envelope.attempt + 1 };
        const backoffMs = computeBackoffMs(next.attempt, config);
        await requeueLater(workerRedis, listKey, item, stringify(next), Date.now() + backoffMs);
      } else {
        console.error(
          `[world-mysql-redis worker] dead-lettering ${envelope.messageId} after ${envelope.attempt} attempts: ${reason}`,
        );
        await deadLetter(workerRedis, listKey, item, envelope.idempotencyKey);
      }
    };

    const runId = singleOrchestratorRunIdOf(envelope.message);
    const lease = runId ? `${listKey}:orchestrator:${runId}` : undefined;
    const owner = randomUUID();
    let leased = false;
    try {
      if (lease) {
        leased = (await workerRedis.set(lease, owner, 'PX', leaseMs, 'NX')) === 'OK';
        if (!leased) {
          await requeueLater(workerRedis, listKey, item, item, Date.now() + 250);
          return;
        }
      }
      const deliveryKey = `${listKey}:delivery-count:${envelope.messageId}`;
      const count = await workerRedis.eval(
        "local count = redis.call('INCR', KEYS[1]); redis.call('EXPIRE', KEYS[1], 2678400); return count",
        1,
        deliveryKey,
      );
      if (typeof count !== 'number') throw new Error('Invalid Redis delivery count');
      const response = await dispatch(envelope, count);

      if (response.ok) {
        await ack(workerRedis, listKey, item, envelope.idempotencyKey);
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
          const next =
            isSingleOrchestratorMessage(envelope.message) && timeoutMs > 0
              ? stringify({ ...envelope, attempt: envelope.attempt + 1 })
              : item;
          await requeueLater(workerRedis, listKey, item, next, Date.now() + timeoutMs);
          if (envelope.idempotencyKey) {
            await workerRedis
              .pexpire(
                keysFor(listKey).idempotency(envelope.idempotencyKey),
                timeoutMs + IDEMPOTENCY_TTL_SECONDS * 1000,
              )
              .catch((error: unknown) =>
                console.error('Could not extend Workflow queue deduplication', error),
              );
          }
          return;
        }
      }

      await retryOrDeadLetter(`HTTP ${response.status}: ${text}`);
    } catch (error) {
      console.error(`[world-mysql-redis worker] dispatch error on ${listKey}:`, error);
      await retryOrDeadLetter(String(error));
    } finally {
      if (leased && lease) {
        await workerRedis
          .eval(
            "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end",
            1,
            lease,
            owner,
          )
          .catch((error: unknown) =>
            console.error('Could not release Workflow orchestrator lease', error),
          );
      }
    }
  }

  async function worker(listKey: string) {
    // `duplicate()` copies the parent's options, and auto-pipelining is a
    // storage-side setting: batching a blocking BRPOPLPUSH with other
    // commands would stall them behind it, so it is turned off here.
    const workerRedis = redis.duplicate({ enableAutoPipelining: false });
    const keys = keysFor(listKey);

    try {
      while (!stopped) {
        let item: string | null;
        try {
          item = await workerRedis.brpoplpush(keys.ready, keys.processing, POP_TIMEOUT_SECONDS);
        } catch (error) {
          if (stopped) break;
          console.error(`[world-mysql-redis worker] brpoplpush error on ${listKey}:`, error);
          await delay(1000);
          continue;
        }
        if (!item) continue;
        // Lease the item so the reclaimer can requeue it if this process
        // dies mid-dispatch.
        await workerRedis.zadd(keys.leases, Date.now() + leaseMs, item);
        await processItem(workerRedis, listKey, item);
      }
    } finally {
      await workerRedis.quit();
    }
  }

  /**
   * Per-list maintenance loop: promotes due delayed entries to the ready list
   * and reclaims processing entries whose lease expired.
   */
  async function maintenance(listKey: string) {
    const keys = keysFor(listKey);
    while (!stopped) {
      try {
        await redis.eval(
          MOVE_DUE_SCRIPT,
          2,
          keys.delayed,
          keys.ready,
          String(Date.now()),
          String(MAINTENANCE_BATCH_SIZE),
          keys.channel,
        );
        await redis.eval(
          ADOPT_ORPHANS_SCRIPT,
          2,
          keys.processing,
          keys.leases,
          String(Date.now() + leaseMs),
        );
        const reclaimed = await redis.eval(
          RECLAIM_SCRIPT,
          3,
          keys.leases,
          keys.processing,
          keys.ready,
          String(Date.now()),
          String(MAINTENANCE_BATCH_SIZE),
        );
        if (typeof reclaimed === 'number' && reclaimed > 0) {
          console.warn(
            `[world-mysql-redis] reclaimed ${reclaimed} stale processing item(s) on ${listKey}`,
          );
        }
      } catch (error) {
        if (stopped) break;
        console.error(`[world-mysql-redis] maintenance error on ${listKey}:`, error);
        await delay(1000);
        continue;
      }
      await delay(MAINTENANCE_INTERVAL_MS);
    }
  }

  const workerLoops: Promise<void>[] = [];

  function startWorkers() {
    const concurrency = config.queueConcurrency || 10;
    workerLoops.push(
      maintenance(flowsList).catch((error: unknown) => {
        console.error(`[world-mysql-redis] Maintenance loop for ${flowsList} crashed:`, error);
      }),
    );
    for (let i = 0; i < concurrency; i++) {
      workerLoops.push(
        worker(flowsList).catch((error: unknown) => {
          console.error(`[world-mysql-redis] Worker for ${flowsList} crashed:`, error);
        }),
      );
    }
  }

  return {
    queueAuthMode: 'loopback' as const,
    createQueueHandler,
    getDeploymentId,
    queue,
    queueBatch,
    async start() {
      startWorkers();
    },
    stop() {
      stopped = true;
    },
    async close() {
      stopped = true;
      await Promise.all(workerLoops);
      workerLoops.length = 0;
    },
  };
}
