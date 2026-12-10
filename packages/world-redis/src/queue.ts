import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MessageId,
  type Queue,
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
import type { Redis } from 'ioredis';
import { monotonicFactory } from 'ulid';
import type { RedisWorldConfig } from './config.js';
import { createQueueAuthKeyStore } from './queue-auth.js';
import { debug, parseWithUint8Array, stringifyWithUint8Array } from './util.js';

/**
 * Queue depth and health statistics for observability.
 */
export interface QueueStats {
  workflowsPending: number;
  workflowsDelayed: number;
  workflowsIdempotencyKeys: number;
  totalPending: number;
}

interface MessageEnvelope {
  /** ulid-based id for this message; stable across delivery attempts, which
   * the runtime relies on for the inline-step ownership lease */
  messageId: string;
  /** original idempotency key (preserved across retries) */
  idempotencyKey?: string;
  /** full queue name (e.g. `__wkf_workflow_wrun_...`) */
  queueName: ValidQueueName;
  /** 1-indexed attempt counter; soft retries do not advance it */
  attempt: number;
  /** deliveries sent so far, soft retries included. A delivery cut short by a
   * crash is not counted, since the reclaimer returns the stored envelope. */
  deliveries?: number;
  /** consecutive queue auth refusals with no new key to retry with */
  authRefusals?: number;
  /** `{ timeoutSeconds > 0 }` redeliveries of a spec 9+ message, each an attempt */
  countedDeferrals?: number;
  /** ISO time the message was first enqueued */
  createdAt?: string;
  /** caller headers forwarded on every delivery */
  headers?: Record<string, string>;
  /** the workflow payload, forwarded as the HTTP fetch body */
  message: QueuePayload;
}

/** TTL for idempotency reservations. A safety net only: reservations are
 * explicitly released on completion or final drop; the TTL guards against
 * reservations orphaned by bugs, not by crashes (crashed deliveries are
 * recovered from the processing list, so their reservations stay valid). */
const IDEMPOTENCY_TTL_SECONDS = 86_400;
/** How often the delayed-set promoter checks for due messages. */
const DELAYED_POLL_INTERVAL_MS = 100;
/** Max messages promoted per Lua call (loops until drained). */
const PROMOTE_BATCH = 100;
/** How often orphaned processing lists are reclaimed. */
const RECLAIM_INTERVAL_MS = 30_000;
/** Default worker liveness key TTL (see `RedisWorldConfig.heartbeatTtlMs`). */
const DEFAULT_HEARTBEAT_TTL_MS = 90_000;
/** Longest delay setInterval accepts; larger values fire every 1ms instead. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** BLMOVE block timeout so worker loops can observe shutdown. */
const BLOCK_TIMEOUT_SECONDS = 5;
/** Auth refusals of one message, with no new key to retry with, after which
 * it is dropped (matches world-local). */
const MAX_QUEUE_AUTH_REFUSALS = 5;
/** Immediate retries after a refusal that a freshly reloaded key fixes. */
const MAX_UNCOUNTED_KEY_ROTATIONS = 16;
/** Headers only the worker sets; a caller cannot supply them. */
const RESERVED_HEADERS = new Set([
  QUEUE_AUTH_HEADER,
  'x-vqs-queue-name',
  'x-vqs-message-id',
  'x-vqs-message-attempt',
  'x-vqs-message-delivery-count',
  'x-vqs-message-created-at',
]);
/** Heartbeats share the BLMOVE connection, so a refresh can wait out a block. */
const MIN_HEARTBEAT_TTL_MS = BLOCK_TIMEOUT_SECONDS * 1000 * 3;
/** Delivery is at-least-once: a reclaim can race a live-but-stalled worker,
 * so duplicate deliveries are possible and are deduplicated by the storage
 * layer's EntityConflictError guards. */

// ============================================================
// Lua scripts: every multi-key queue state change is atomic.
// ============================================================

/**
 * Atomically reserve an idempotency key and enqueue an envelope, either
 * immediately (ready list) or durably delayed (sorted set scored by
 * deliver-at time). A crash can no longer separate the reservation from
 * the message.
 *
 * KEYS[1] = idempotency key
 * KEYS[2] = ready list
 * KEYS[3] = delayed zset
 * ARGV[1] = has idempotency key ("1" | "0")
 * ARGV[2] = idempotency TTL seconds
 * ARGV[3] = envelope JSON
 * ARGV[4] = deliver-at ms ("0" = immediate)
 * ARGV[5] = notify channel
 * Returns: 1 if enqueued, 0 if deduplicated
 */
const LUA_ENQUEUE = `
  if ARGV[1] == '1' then
    local reserved = redis.call('SET', KEYS[1], '1', 'NX', 'EX', tonumber(ARGV[2]))
    if not reserved then
      return 0
    end
  end
  if ARGV[4] ~= '0' then
    redis.call('ZADD', KEYS[3], tonumber(ARGV[4]), ARGV[3])
  else
    redis.call('LPUSH', KEYS[2], ARGV[3])
    redis.call('PUBLISH', ARGV[5], 'new')
  end
  return 1
`;

/**
 * Atomically promote due delayed messages to the ready list.
 *
 * KEYS[1] = delayed zset
 * KEYS[2] = ready list
 * ARGV[1] = now ms
 * ARGV[2] = batch size
 * ARGV[3] = notify channel
 * Returns: number of promoted messages
 */
const LUA_PROMOTE_DUE = `
  local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
  for i = 1, #due do
    redis.call('LPUSH', KEYS[2], due[i])
    redis.call('ZREM', KEYS[1], due[i])
  end
  if #due > 0 then
    redis.call('PUBLISH', ARGV[3], 'new')
  end
  return #due
`;

/**
 * Atomically acknowledge a delivery: remove it from the worker's processing
 * list and (optionally) release its idempotency reservation. Fenced: if the
 * entry is gone, a reclaim already redelivered it, so shared state is untouched.
 *
 * KEYS[1] = processing list
 * KEYS[2] = idempotency key
 * ARGV[1] = envelope JSON as popped
 * ARGV[2] = release idempotency key ("1" | "0")
 * Returns: 1 if settled, 0 if the claim was stale
 */
const LUA_ACK = `
  if redis.call('LREM', KEYS[1], 1, ARGV[1]) == 0 then
    return 0
  end
  if ARGV[2] == '1' then
    redis.call('DEL', KEYS[2])
  end
  return 1
`;

/**
 * Atomically defer a delivery: remove it from the worker's processing list
 * and park (a possibly updated copy of) it in the delayed zset. Used for
 * both 503 soft retries and hard-failure backoff; the message is durable
 * in Redis for the entire wait, so a process restart cannot lose it.
 * Fenced like LUA_ACK so a stale defer cannot duplicate a reclaimed message.
 *
 * KEYS[1] = processing list
 * KEYS[2] = delayed zset
 * ARGV[1] = old envelope JSON (as popped)
 * ARGV[2] = new envelope JSON
 * ARGV[3] = deliver-at ms
 * Returns: 1 if settled, 0 if the claim was stale
 */
const LUA_DEFER = `
  if redis.call('LREM', KEYS[1], 1, ARGV[1]) == 0 then
    return 0
  end
  redis.call('ZADD', KEYS[2], tonumber(ARGV[3]), ARGV[2])
  return 1
`;

/**
 * Atomically reclaim an orphaned processing list (its owner heartbeat has
 * expired) by moving every entry back to the ready list.
 *
 * KEYS[1] = processing list
 * KEYS[2] = ready list
 * KEYS[3] = owner heartbeat key
 * ARGV[1] = notify channel
 * Returns: number of reclaimed messages
 */
const LUA_RECLAIM = `
  if redis.call('EXISTS', KEYS[3]) == 1 then
    return 0
  end
  local moved = 0
  while true do
    local v = redis.call('RPOPLPUSH', KEYS[1], KEYS[2])
    if not v then
      break
    end
    moved = moved + 1
  end
  if moved > 0 then
    redis.call('PUBLISH', ARGV[1], 'new')
  end
  return moved
`;

/** How long a run's orchestrator lease outlives its holder's last renewal. */
const RUN_LEASE_MS = 30_000;
/** How often a delivery renews its run's lease. */
const RUN_LEASE_RENEW_MS = 10_000;
/** When a message parked behind its run's lease retries if no release wakes it. */
const RUN_LEASE_BACKSTOP_MS = 5_000;

/**
 * Take the run's orchestrator lease, or park the message behind it: out of
 * the processing list into the delayed zset, registered for the holder's
 * release to wake. Parking is fenced like LUA_DEFER: a reclaimed entry is
 * not parked a second time.
 *
 * KEYS[1] = run lease key
 * KEYS[2] = parked set
 * KEYS[3] = processing list
 * KEYS[4] = delayed zset
 * ARGV[1] = message id
 * ARGV[2] = lease ms
 * ARGV[3] = envelope JSON as popped
 * ARGV[4] = backstop deliver-at ms
 * Returns: 1 if taken, 0 if parked or the claim was stale
 */
const LUA_TAKE_OR_PARK = `
  local holder = redis.call('GET', KEYS[1])
  if not holder or holder == ARGV[1] then
    redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]))
    return 1
  end
  if redis.call('LREM', KEYS[3], 1, ARGV[3]) == 0 then
    return 0
  end
  redis.call('ZADD', KEYS[4], tonumber(ARGV[4]), ARGV[3])
  redis.call('SADD', KEYS[2], ARGV[3])
  redis.call('PEXPIRE', KEYS[2], tonumber(ARGV[2]) * 2)
  return 0
`;

const LUA_RENEW_RUN_LEASE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  return redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
`;

/**
 * Free the run's lease and move the messages parked behind it to the ready
 * list. One already promoted by its backstop is left alone.
 *
 * KEYS[1] = run lease key
 * KEYS[2] = parked set
 * KEYS[3] = delayed zset
 * KEYS[4] = ready list
 * ARGV[1] = message id
 * ARGV[2] = notify channel
 */
const LUA_RELEASE_RUN_LEASE = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('DEL', KEYS[1])
  local woken = 0
  for _, item in ipairs(redis.call('SMEMBERS', KEYS[2])) do
    if redis.call('ZREM', KEYS[3], item) == 1 then
      redis.call('LPUSH', KEYS[4], item)
      woken = woken + 1
    end
  end
  redis.call('DEL', KEYS[2])
  if woken > 0 then redis.call('PUBLISH', ARGV[2], 'new') end
  return woken
`;

/** Caller headers minus the ones the worker owns. */
function callerHeaders(headers: Record<string, string> | undefined) {
  if (!headers) return undefined;
  const kept = Object.entries(headers).filter(
    ([name]) => !RESERVED_HEADERS.has(name.toLowerCase()),
  );
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

function resolveBaseUrl(config: RedisWorldConfig): string {
  if (config.baseUrl) return config.baseUrl;
  if (process.env.WORKFLOW_BASE_URL) return process.env.WORKFLOW_BASE_URL;
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

function computeBackoffMs(attempt: number, config: RedisWorldConfig): number {
  const base = config.backoffDelayMs ?? 1000;
  if (config.backoffType === 'fixed') return base;
  return base * 2 ** Math.max(0, attempt - 1);
}

/**
 * Redis Lists queue. One list per world: `${prefix}flows`. Steps travel on
 * the workflow topic (v5 retired the step queue kind) and execute in the
 * combined flow handler.
 *
 * `queue()` atomically reserves the idempotency key and LPUSHes a JSON
 * envelope (or ZADDs it into `${list}:delayed` when delaySeconds is set).
 * Workers BLMOVE into a per-worker `${list}:processing:*` list, dispatch the
 * payload via HTTP fetch to `${baseUrl}/.well-known/workflow/v1/flow`,
 * and only then remove the entry; a crash mid-dispatch leaves the message in
 * the processing list, where the reclaimer returns it to the ready list once
 * the worker's heartbeat expires. Retries and 503-soft-retry park the message
 * in the delayed zset (never an in-process timer), so restarts cannot lose
 * deferred deliveries. A suspension dispatches its steps and waits as one
 * parallel batch of messages; each is an independent envelope here.
 */
export function createQueue(
  redis: Redis,
  config: RedisWorldConfig,
): Queue & {
  start(): Promise<void>;
  stop(): Promise<void>;
  getQueueStats(): Promise<QueueStats>;
} {
  const generateMessageId = monotonicFactory();
  const maxAttempts = config.maxAttempts ?? 5;
  const httpTimeoutMs = config.httpTimeoutMs ?? 300_000;
  const heartbeatTtlMs = config.heartbeatTtlMs ?? DEFAULT_HEARTBEAT_TTL_MS;
  if (!Number.isSafeInteger(heartbeatTtlMs) || heartbeatTtlMs < MIN_HEARTBEAT_TTL_MS) {
    throw new RangeError(
      `heartbeatTtlMs must be an integer >= ${MIN_HEARTBEAT_TTL_MS}, got ${heartbeatTtlMs}`,
    );
  }
  // Refresh three times per TTL so two missed refreshes still keep the key.
  const heartbeatRefreshMs = Math.min(Math.floor(heartbeatTtlMs / 3), MAX_TIMER_DELAY_MS);

  const prefix = config.jobPrefix || 'workflow_';
  const listKey = `${prefix}flows`;

  const delayedKey = (list: string) => `${list}:delayed`;
  const idempotencyKeyFor = (list: string, key: string) => `${list}:idempotent:${key}`;
  const channelFor = (list: string) => `chan:${list}`;

  let started = false;
  let stopped = false;
  const abort = new AbortController();
  const workerClients = new Set<Redis>();
  const loopPromises: Promise<void>[] = [];

  /** Abortable sleep that resolves early (instead of throwing) on shutdown. */
  async function sleep(ms: number): Promise<void> {
    try {
      await delay(ms, undefined, { signal: abort.signal });
    } catch {
      // Aborted: shutting down.
    }
  }

  /** Settles like `pending`, or rejects once stop() aborts: ioredis leaves a
   * command pending forever when disconnect() lands during a reconnect. */
  function untilStopped<T>(pending: Promise<T>): Promise<T> {
    const signal = abort.signal;
    if (signal.aborted) {
      pending.catch(() => {});
      return Promise.reject(new Error('Queue stopped'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        pending.catch(() => {});
        reject(new Error('Queue stopped'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  const getDeploymentId: Queue['getDeploymentId'] = async () => 'redis';

  // Loopback auth: the flow route is an ordinary app route, so deliveries
  // carry a key shared through Redis and the runtime refuses any without it.
  const authKey = createQueueAuthKeyStore(redis, `${prefix}queue-auth-key`);
  const authSourceId = `@fantasticfour/world-redis//${listKey}//${generateMessageId()}`;
  setQueueAuthKeySource(authSourceId, { current: authKey.current, reload: () => authKey.reload() });
  const logAuthRefusal = createLogLimiter();

  /** The `LUA_ENQUEUE` arguments for one message. */
  function enqueueArgs(
    queueName: ValidQueueName,
    message: QueuePayload,
    opts: QueueOptions | undefined,
  ) {
    const messageId = MessageId.parse(`msg_${generateMessageId()}`);

    const envelope: MessageEnvelope = {
      messageId,
      idempotencyKey: opts?.idempotencyKey,
      queueName,
      attempt: 1,
      deliveries: 0,
      createdAt: new Date().toISOString(),
      headers: callerHeaders(opts?.headers),
      message,
    };

    const delayMs = opts?.delaySeconds ? Math.max(0, opts.delaySeconds * 1000) : 0;
    const deliverAt = delayMs > 0 ? Date.now() + delayMs : 0;

    return {
      messageId,
      args: [
        idempotencyKeyFor(listKey, opts?.idempotencyKey ?? messageId),
        listKey,
        delayedKey(listKey),
        opts?.idempotencyKey ? '1' : '0',
        IDEMPOTENCY_TTL_SECONDS.toString(),
        stringifyWithUint8Array(envelope),
        deliverAt.toString(),
        channelFor(listKey),
      ],
    };
  }

  // Reservation + enqueue is a single atomic Lua call: a crash can no
  // longer reserve the key without the message landing, and delayed
  // deliveries survive process restarts in the `:delayed` zset.
  // Deduplicated enqueues still return a messageId, matching the previous
  // behavior (callers cannot distinguish a dedup from a fresh enqueue).
  const queue: Queue['queue'] = async (queueName, message, opts) => {
    const { messageId, args } = enqueueArgs(queueName, message, opts);
    await redis.eval(LUA_ENQUEUE, 3, ...args);
    return { messageId };
  };

  /** Every message's enqueue script in one pipelined round trip. */
  const queueBatch: NonNullable<Queue['queueBatch']> = async (queueName, messages) => {
    const pipeline = redis.pipeline();
    const planned = messages.map(({ message, opts }): QueueBatchResult | MessageId => {
      if (!QueuePayloadSchema.safeParse(message).success) {
        return { messageId: null, error: 'Invalid queue payload', retryable: false };
      }
      const { messageId, args } = enqueueArgs(queueName, message, opts);
      pipeline.eval(LUA_ENQUEUE, 3, ...args);
      return messageId;
    });
    const replies = pipeline.length > 0 ? ((await pipeline.exec()) ?? []) : [];
    if (replies.length !== pipeline.length) {
      throw new Error('Queue batch lost replies; no entry outcome is known');
    }
    let reply = 0;
    return planned.map((entry): QueueBatchResult => {
      if (typeof entry !== 'string') return entry;
      const [error] = replies[reply++] ?? [];
      return error
        ? { messageId: null, error: error.message || 'Queue publish failed', retryable: true }
        : { messageId: entry };
    });
  };

  const createQueueHandler: Queue['createQueueHandler'] = (queueNamePrefix, handler) => {
    return async (req) => {
      const invocationStartedAt = Date.now();
      const queueName = req.headers.get('x-vqs-queue-name') as ValidQueueName | null;
      const messageId = req.headers.get('x-vqs-message-id') as MessageId | null;
      const attemptStr = req.headers.get('x-vqs-message-attempt');
      const deliveryCountStr = req.headers.get('x-vqs-message-delivery-count');
      const createdAtStr = req.headers.get('x-vqs-message-created-at');

      if (!queueName || !messageId || !attemptStr || !req.body) {
        return Response.json({ error: 'Missing required headers or body' }, { status: 400 });
      }
      if (!queueName.startsWith(queueNamePrefix)) {
        return Response.json({ error: 'Unhandled queue' }, { status: 400 });
      }

      const attempt = Number.parseInt(attemptStr, 10);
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
        // Binary-safe transport: revive Uint8Array markers (e.g. the CBOR
        // runInput payload used by resilient start) that the worker
        // serialized with the matching replacer.
        const body = parseWithUint8Array<QueuePayload>(await req.text());
        const result = await handler(body, {
          attempt,
          deliveryCount,
          ...(createdAt && { createdAt }),
          invocationStartedAt,
          queueName,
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

  /** Ack a delivery: drop it from the processing list and release its key. */
  async function ack(
    client: Redis,
    processingKey: string,
    item: string,
    envelope: MessageEnvelope,
  ) {
    const settled = await untilStopped(
      client.eval(
        LUA_ACK,
        2,
        processingKey,
        idempotencyKeyFor(listKey, envelope.idempotencyKey ?? envelope.messageId),
        item,
        envelope.idempotencyKey ? '1' : '0',
      ),
    );
    if (settled === 0) debug(`stale ack of ${envelope.messageId}: already reclaimed`);
  }

  /** Defer a delivery into the delayed zset (durable, restart-safe). */
  async function defer(
    client: Redis,
    processingKey: string,
    item: string,
    messageId: string,
    nextPayload: string,
    deliverAtMs: number,
  ) {
    const settled = await untilStopped(
      client.eval(
        LUA_DEFER,
        2,
        processingKey,
        delayedKey(listKey),
        item,
        nextPayload,
        Math.round(deliverAtMs).toString(),
      ),
    );
    if (settled === 0) debug(`stale defer of ${messageId}: already reclaimed`);
  }

  const runLeaseKey = (runId: string) => `${listKey}:orchestrator:${runId}`;
  const parkedKey = (runId: string) => `${listKey}:orchestrator:${runId}:parked`;

  /**
   * Holds a single-orchestrator run's lease for one delivery
   * (`maxConcurrency`), or parks the message behind it and returns undefined.
   * The returned release frees it and wakes what parked meanwhile.
   */
  async function takeRunLease(
    client: Redis,
    runId: string,
    processingKey: string,
    item: string,
    envelope: MessageEnvelope,
  ): Promise<(() => Promise<void>) | undefined> {
    const leaseKey = runLeaseKey(runId);
    const taken = await untilStopped(
      client.eval(
        LUA_TAKE_OR_PARK,
        4,
        leaseKey,
        parkedKey(runId),
        processingKey,
        delayedKey(listKey),
        envelope.messageId,
        RUN_LEASE_MS.toString(),
        item,
        (Date.now() + RUN_LEASE_BACKSTOP_MS).toString(),
      ),
    );
    if (taken !== 1) return undefined;
    const renew = setInterval(() => {
      client
        .eval(LUA_RENEW_RUN_LEASE, 1, leaseKey, envelope.messageId, RUN_LEASE_MS.toString())
        .catch((error: unknown) =>
          console.error(`[world-redis worker] could not renew ${leaseKey}`, error),
        );
    }, RUN_LEASE_RENEW_MS);
    renew.unref();
    // The delivery's outcome stands either way: an unreleased lease lapses and
    // parked messages retry at their backstop.
    return async () => {
      clearInterval(renew);
      await untilStopped(
        client.eval(
          LUA_RELEASE_RUN_LEASE,
          4,
          leaseKey,
          parkedKey(runId),
          delayedKey(listKey),
          listKey,
          envelope.messageId,
          channelFor(listKey),
        ),
      ).catch((error: unknown) => {
        if (!stopped) console.error(`[world-redis worker] could not release ${leaseKey}`, error);
      });
    };
  }

  async function worker() {
    const consumerId = `${hostname()}-${process.pid}-${generateMessageId()}`;
    const processingKey = `${listKey}:processing:${consumerId}`;
    const ownerKey = `${processingKey}:owner`;
    // BLMOVE blocks the connection, so each worker uses its own client.
    // `duplicate()` copies the parent's options, and auto-pipelining is a
    // storage-side setting: batching a blocking call with other commands would
    // stall them behind it, so it is turned off here.
    const workerRedis = redis.duplicate({ enableAutoPipelining: false });
    workerClients.add(workerRedis);

    // Liveness heartbeat. If this process dies, the key expires and the
    // reclaimer returns any in-flight message to the ready list.
    const heartbeat = setInterval(() => {
      void workerRedis.set(ownerKey, '1', 'PX', heartbeatTtlMs).catch((error: unknown) => {
        if (stopped) return;
        // A missed refresh can let the key expire and the message be reclaimed.
        console.error(`[world-redis worker] heartbeat refresh failed on ${listKey}:`, error);
      });
    }, heartbeatRefreshMs);
    heartbeat.unref();

    try {
      while (!stopped) {
        let item: string | null;
        try {
          await untilStopped(workerRedis.set(ownerKey, '1', 'PX', heartbeatTtlMs));
          item = await untilStopped(
            workerRedis.blmove(listKey, processingKey, 'RIGHT', 'LEFT', BLOCK_TIMEOUT_SECONDS),
          );
        } catch (error) {
          if (stopped) break;
          console.error(`[world-redis worker] blmove error on ${listKey}:`, error);
          await sleep(1000);
          continue;
        }
        if (!item) continue;

        let envelope: MessageEnvelope;
        try {
          envelope = parseWithUint8Array<MessageEnvelope>(item);
        } catch (error) {
          console.error(`[world-redis worker] invalid envelope on ${listKey}:`, error);
          // Poison message: drop it from the processing list.
          await untilStopped(workerRedis.lrem(processingKey, 1, item)).catch(() => {});
          continue;
        }

        const runId = singleOrchestratorRunIdOf(envelope.message);
        let release: (() => Promise<void>) | undefined;
        if (runId !== undefined) {
          try {
            release = await takeRunLease(workerRedis, runId, processingKey, item, envelope);
          } catch (error) {
            if (stopped) break;
            // Left in the processing list for the reclaimer.
            console.error(`[world-redis worker] run lease error on ${listKey}:`, error);
            await sleep(1000);
            continue;
          }
          if (!release) continue;
        }

        let deliveries = envelope.deliveries ?? 0;
        try {
          const baseUrl = resolveBaseUrl(config);
          const url = createWorkflowUrl(baseUrl, { type: 'flow' });
          let sentKey = await authKey.get();
          const send = () => {
            deliveries++;
            return fetch(url, {
              method: 'POST',
              headers: {
                ...envelope.headers,
                'content-type': 'application/json',
                [QUEUE_AUTH_HEADER]: sentKey,
                'x-vqs-queue-name': envelope.queueName,
                'x-vqs-message-id': envelope.messageId,
                'x-vqs-message-attempt': String(
                  envelope.attempt + (envelope.countedDeferrals ?? 0),
                ),
                'x-vqs-message-delivery-count': String(deliveries),
                ...(envelope.createdAt && { 'x-vqs-message-created-at': envelope.createdAt }),
              },
              body: stringifyWithUint8Array(envelope.message),
              signal: AbortSignal.timeout(httpTimeoutMs),
            });
          };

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

          if (response.ok) {
            // Success: ack and release the idempotency reservation so the
            // same key can be queued again later.
            await ack(workerRedis, processingKey, item, envelope);
            continue;
          }

          const text = await response.text();

          // A refused delivery touched no run, so it is safe to retry; give
          // it up after a few refusals rather than retrying for hours.
          if (isQueueAuthRefusal(response)) {
            const authRefusals = (envelope.authRefusals ?? 0) + 1;
            if (authRefusals < MAX_QUEUE_AUTH_REFUSALS) {
              const next: MessageEnvelope = { ...envelope, deliveries, authRefusals };
              await defer(
                workerRedis,
                processingKey,
                item,
                envelope.messageId,
                stringifyWithUint8Array(next),
                Date.now() + computeBackoffMs(authRefusals, config),
              );
            } else {
              logAuthRefusal((refusedSinceLastLog) =>
                console.error(
                  `[world-redis worker] dropping ${envelope.messageId}: the app refused it as unauthenticated ${authRefusals} times. Every sender and the app must share the Redis key ${prefix}queue-auth-key.`,
                  { refusedSinceLastLog },
                ),
              );
              await ack(workerRedis, processingKey, item, envelope);
            }
            continue;
          }

          // 503 + { timeoutSeconds }: soft retry. Park in the delayed zset
          // (durable across restarts) without incrementing attempt.
          if (response.status === 503) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
            if (
              typeof parsed === 'object' &&
              parsed !== null &&
              'timeoutSeconds' in parsed &&
              typeof parsed.timeoutSeconds === 'number'
            ) {
              const delayMs = Math.max(0, parsed.timeoutSeconds) * 1000;
              // On a spec 9+ run a delayed redelivery is an attempt, and
              // `{ timeoutSeconds: 0 }` (a handoff) is not.
              const counted = delayMs > 0 && isSingleOrchestratorMessage(envelope.message);
              const next: MessageEnvelope = {
                ...envelope,
                deliveries,
                ...(counted && { countedDeferrals: (envelope.countedDeferrals ?? 0) + 1 }),
              };
              await defer(
                workerRedis,
                processingKey,
                item,
                envelope.messageId,
                stringifyWithUint8Array(next),
                Date.now() + delayMs,
              );
              continue;
            }
          }

          // Hard failure: increment attempt and park with backoff. Drop
          // after maxAttempts.
          if (envelope.attempt < maxAttempts) {
            const nextAttempt = envelope.attempt + 1;
            const backoffMs = computeBackoffMs(nextAttempt, config);
            const next: MessageEnvelope = { ...envelope, attempt: nextAttempt, deliveries };
            await defer(
              workerRedis,
              processingKey,
              item,
              envelope.messageId,
              stringifyWithUint8Array(next),
              Date.now() + backoffMs,
            );
          } else {
            console.error(
              `[world-redis worker] dropping ${envelope.messageId} after ${envelope.attempt} attempts: HTTP ${response.status}: ${text}`,
            );
            // Final drop: ack releases the idempotency reservation so the
            // message can be re-enqueued instead of wedging the run forever.
            await ack(workerRedis, processingKey, item, envelope);
          }
        } catch (error) {
          if (stopped) break;
          console.error(`[world-redis worker] dispatch error on ${listKey}:`, error);
          try {
            if (envelope.attempt < maxAttempts) {
              const nextAttempt = envelope.attempt + 1;
              const backoffMs = computeBackoffMs(nextAttempt, config);
              const next: MessageEnvelope = { ...envelope, attempt: nextAttempt, deliveries };
              await defer(
                workerRedis,
                processingKey,
                item,
                envelope.messageId,
                stringifyWithUint8Array(next),
                Date.now() + backoffMs,
              );
            } else {
              await ack(workerRedis, processingKey, item, envelope);
            }
          } catch (redisError) {
            // The message stays in the processing list and will be
            // reclaimed once this worker's heartbeat expires.
            console.error(`[world-redis worker] failed to defer/ack on ${listKey}:`, redisError);
          }
        } finally {
          await release?.();
        }
      }
    } finally {
      clearInterval(heartbeat);
      workerClients.delete(workerRedis);
      // disconnect() (not quit()); quit() on an already-disconnected client
      // would queue the QUIT command and trigger reconnection attempts.
      workerRedis.disconnect();
    }
  }

  /** Promote due delayed messages to the ready list. */
  async function promoterLoop() {
    while (!stopped) {
      try {
        let promoted: unknown;
        do {
          promoted = await untilStopped(
            redis.eval(
              LUA_PROMOTE_DUE,
              2,
              delayedKey(listKey),
              listKey,
              Date.now().toString(),
              PROMOTE_BATCH.toString(),
              channelFor(listKey),
            ),
          );
        } while (promoted === PROMOTE_BATCH);
      } catch (error) {
        if (stopped) return;
        console.error(`[world-redis promoter] error on ${listKey}:`, error);
      }
      await sleep(DELAYED_POLL_INTERVAL_MS);
    }
  }

  /** Return messages stranded in dead workers' processing lists. */
  async function reclaimOnce(): Promise<void> {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        `${listKey}:processing:*`,
        'COUNT',
        100,
      );
      cursor = next;
      for (const key of keys) {
        if (key.endsWith(':owner')) continue;
        const reclaimed = await redis.eval(
          LUA_RECLAIM,
          3,
          key,
          listKey,
          `${key}:owner`,
          channelFor(listKey),
        );
        if (typeof reclaimed === 'number' && reclaimed > 0) {
          debug(`reclaimed ${reclaimed} message(s) from ${key}`);
        }
      }
    } while (cursor !== '0');
  }

  async function reclaimerLoop() {
    while (!stopped) {
      try {
        await untilStopped(reclaimOnce());
      } catch (error) {
        if (stopped) return;
        console.error(`[world-redis reclaimer] error on ${listKey}:`, error);
      }
      await sleep(RECLAIM_INTERVAL_MS);
    }
  }

  async function countKeys(pattern: string): Promise<number> {
    let cursor = '0';
    let count = 0;
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
      cursor = next;
      count += keys.length;
    } while (cursor !== '0');
    return count;
  }

  async function getQueueStats(): Promise<QueueStats> {
    const [workflowsPending, workflowsDelayed, workflowsIdempotencyKeys] = await Promise.all([
      redis.llen(listKey),
      redis.zcard(delayedKey(listKey)),
      countKeys(`${listKey}:idempotent:*`),
    ]);

    const stats: QueueStats = {
      workflowsPending,
      workflowsDelayed,
      workflowsIdempotencyKeys,
      totalPending: workflowsPending + workflowsDelayed,
    };

    debug('queue stats', stats);
    return stats;
  }

  return {
    queueAuthMode: 'loopback' as const,
    createQueueHandler,
    getDeploymentId,
    queue,
    queueBatch,
    getQueueStats,
    async start() {
      if (started) return;
      started = true;
      const concurrency = config.queueConcurrency || 10;
      loopPromises.push(
        ...Array.from({ length: concurrency }, () => worker()),
        promoterLoop(),
        reclaimerLoop(),
      );
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      setQueueAuthKeySource(authSourceId, undefined);
      abort.abort();
      // Interrupt blocked BLMOVE calls so worker loops can observe `stopped`.
      for (const client of workerClients) {
        client.disconnect();
      }
      await Promise.allSettled(loopPromises);
    },
  };
}
