import {
  MessageId,
  type Queue,
  type QueueBatchResult,
  type QueueOptions,
  type QueuePayload,
  QueuePayloadSchema,
  type QueuePrefix,
  isSingleOrchestratorMessage,
  ValidQueueName,
} from '@workflow/world';
import { Client, Receiver } from '@upstash/qstash';
import {
  createLogLimiter,
  isQueueAuthRefusal,
  QUEUE_AUTH_HEADER,
  setQueueAuthKeySource,
} from '@workflow/utils';
import { monotonicFactory } from 'ulid';
import type { QueueAuthKeyStore } from './queue-auth.js';
import { debug, parse, stringify } from './util.js';

interface QStashQueueConfig {
  client?: Client;
  token?: string;
  targetUrl?: string;
  deploymentId?: string;
  /**
   * QStash signing keys for signature verification on incoming deliveries.
   * When provided, the queue handler will reject unsigned or improperly signed requests.
   * @see https://upstash.com/docs/qstash/howto/signing
   */
  currentSigningKey?: string;
  nextSigningKey?: string;
  /**
   * Accept unsigned QStash deliveries when no signing keys are configured.
   * Anyone who can reach the flow route can then drive runs, so this is for
   * local development only. Without it, the qstash transport refuses to
   * start unless signing keys are set.
   * @default false
   */
  dangerouslyAcceptUnsignedDeliveries?: boolean;
  /**
   * Where the loopback transport keeps the app's queue auth key. Required
   * for `'loopback'`, which attaches the key to every delivery and lets the
   * runtime refuse any delivery without it.
   */
  queueAuthKeys?: QueueAuthKeyStore;
  /**
   * Enable QStash deduplication via `deduplicationId` on publish.
   * When enabled, `opts.idempotencyKey` (sent by core on every step
   * enqueue) is passed as the deduplication ID, so replayed enqueues of the
   * same logical dispatch are collapsed within QStash's 90-day dedup window.
   * @default true
   */
  enableDeduplication?: boolean;
  /**
   * Number of times QStash redelivers a message whose handler responds with a
   * status outside 200-299 (a hard failure). QStash's own default is small (3
   * on the free plan), well below core's retry budget: core allows up to
   * `MAX_QUEUE_DELIVERIES` (48) total deliveries before marking a run failed.
   * We default to 47 retries (48 total deliveries), so QStash's redelivery
   * budget matches core's expectation and transient failures are not dropped
   * before core would give up.
   *
   * Note: QStash clamps this to the maximum allowed by your plan, so the
   * effective value may be lower on smaller plans.
   * @default 47
   * @see https://upstash.com/docs/qstash/features/retry
   */
  retries?: number;
  /**
   * Queue transport. `'qstash'` (default) publishes via hosted QStash.
   * `'loopback'` POSTs each message straight to the target app's flow route
   * in world-local's wire format (for tests and local development, where
   * hosted QStash cannot reach the app). Also selectable via
   * `WORKFLOW_UPSTASH_QUEUE_MODE=loopback`.
   */
  queueMode?: 'qstash' | 'loopback';
  /**
   * Max concurrent in-flight deliveries for the `'loopback'` transport.
   * @see {@link UpstashWorldConfig.loopbackConcurrency} for the rationale.
   * @default 10
   */
  loopbackConcurrency?: number;
}

/**
 * Wire format of a QStash queue message body. Serialized with the
 * tagged-JSON codec from `@fantasticfour/shared` so `Uint8Array` payloads
 * (e.g. `runInput.input` for resilient start) survive the queue round-trip.
 */
interface QueueMessageBody {
  queueName: ValidQueueName;
  /** The workflow payload. Named `payload` so `body.payload.runId` is
   * discoverable by tooling that inspects flow deliveries (the conformance
   * harness counts invocations per run this way). */
  payload: unknown;
  messageId: MessageId;
  /**
   * Number of *failed* deliveries carried across self-republishes.
   * QStash's `upstash-retried` header resets to 0 on every republish, so the
   * running total lives in the body. The handler reports
   * `deliveryCount + retried + 1` as the 1-based `attempt`, which core caps
   * at MAX_QUEUE_DELIVERIES (48).
   *
   * Only hard failures (non-2xx responses, which QStash redelivers) count
   * here. A `{ timeoutSeconds }` republish deliberately does not increment
   * it; see {@link QueueMessageBody.republishCount}.
   */
  deliveryCount?: number;
  /**
   * Number of `{ timeoutSeconds }` self-republishes performed so far.
   *
   * These are core's *control-flow* re-invocations, not failed deliveries:
   * `sleep()`, step retry backoff, `TooEarlyError`, and `{ timeoutSeconds: 0 }`
   * ("re-invoke me with a fresh replay"). Counting them
   * against `deliveryCount` would let a run that merely suspends often exhaust
   * core's MAX_QUEUE_DELIVERIES budget and be killed as a runaway, so they are
   * tracked separately and bounded only by {@link MAX_SOFT_REPUBLISHES}.
   */
  republishCount?: number;
  /** Every delivery made before this publish, failed or soft. Feeds the
   * handler's `deliveryCount`; bodies from older publishers fall back to
   * `deliveryCount + republishCount`. */
  deliveries?: number;
  /** Epoch ms of the first enqueue, carried across republishes. */
  createdAt?: number;
  /** The caller's `QueueOptions.headers`, re-sent on every republish. */
  headers?: Record<string, string>;
}

/** A delivery as the handler sees it, whichever transport carried it. */
interface Delivery {
  queueName: ValidQueueName;
  payload: unknown;
  messageId: MessageId;
  /** Failed deliveries before this one; `attempt` is this plus one. */
  failedBefore: number;
  /** Every delivery before this one, failed or soft. */
  deliveriesBefore: number;
  republishCount: number;
  createdAt?: number;
  headers?: Record<string, string>;
}

/** Counters the world-local wire format has no header for. */
const LOOPBACK_STATE_HEADER = 'x-upstash-loopback-state';

interface LoopbackState {
  republishCount: number;
  headers?: Record<string, string>;
}

/** World-local's wire format, which the runtime's flow route speaks: the
 * payload is the body and the delivery counters ride in `x-vqs-*` headers. */
function loopbackHeaders(body: QueueMessageBody, retry: number): Record<string, string> {
  const failedBefore = (body.deliveryCount ?? 0) + retry;
  const deliveriesBefore =
    (body.deliveries ?? (body.deliveryCount ?? 0) + (body.republishCount ?? 0)) + retry;
  const state: LoopbackState = {
    republishCount: body.republishCount ?? 0,
    ...(body.headers ? { headers: body.headers } : {}),
  };
  return {
    'x-vqs-queue-name': body.queueName,
    'x-vqs-message-id': body.messageId,
    'x-vqs-message-attempt': String(failedBefore + 1),
    'x-vqs-message-delivery-count': String(deliveriesBefore + 1),
    ...(body.createdAt !== undefined
      ? { 'x-vqs-message-created-at': new Date(body.createdAt).toISOString() }
      : {}),
    [LOOPBACK_STATE_HEADER]: JSON.stringify(state),
  };
}

function positiveIntHeader(req: Request, name: string): number {
  const raw = req.headers.get(name);
  const value = Number(raw);
  if (raw === null || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`[world-upstash] loopback delivery has an invalid ${name} header: ${raw}`);
  }
  return value;
}

function parseCreatedAt(raw: string): number {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new Error(`[world-upstash] loopback delivery has an invalid created-at header: ${raw}`);
  }
  return ms;
}

function parseLoopbackState(raw: string | null): LoopbackState {
  if (raw === null) return { republishCount: 0 };
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('republishCount' in parsed) ||
    typeof parsed.republishCount !== 'number'
  ) {
    throw new Error(`[world-upstash] malformed ${LOOPBACK_STATE_HEADER} header`);
  }
  const headers = 'headers' in parsed ? parsed.headers : undefined;
  if (
    headers !== undefined &&
    (typeof headers !== 'object' ||
      headers === null ||
      !Object.values(headers).every((v) => typeof v === 'string'))
  ) {
    throw new Error(`[world-upstash] malformed headers in ${LOOPBACK_STATE_HEADER}`);
  }
  return {
    republishCount: parsed.republishCount,
    ...(headers ? { headers: Object.fromEntries(Object.entries(headers)) } : {}),
  };
}

/** Reads a loopback delivery; anything malformed throws, failing it with a 500. */
function loopbackDelivery(req: Request, text: string): Delivery {
  const createdAt = req.headers.get('x-vqs-message-created-at');
  const state = parseLoopbackState(req.headers.get(LOOPBACK_STATE_HEADER));
  return {
    queueName: ValidQueueName.parse(req.headers.get('x-vqs-queue-name')),
    payload: parse(text),
    messageId: MessageId.parse(req.headers.get('x-vqs-message-id')),
    failedBefore: positiveIntHeader(req, 'x-vqs-message-attempt') - 1,
    deliveriesBefore: positiveIntHeader(req, 'x-vqs-message-delivery-count') - 1,
    republishCount: state.republishCount,
    ...(createdAt ? { createdAt: parseCreatedAt(createdAt) } : {}),
    ...(state.headers ? { headers: state.headers } : {}),
  };
}

/** Reads a QStash delivery: the envelope is the body, and `upstash-retried`
 * counts redeliveries since the last publish. */
function qstashDelivery(req: Request, text: string): Delivery | Response {
  const body = parse<QueueMessageBody>(text);
  // Envelope shape guard: the v4 wire format carried the workflow payload
  // under `message`; delivering such a body would hand the handler
  // `undefined` and ACK the message for good. Refuse with a named non-2xx
  // error instead so the delivery stays visible in the QStash retry/DLQ path.
  if (typeof body !== 'object' || body === null || !('payload' in body)) {
    const detail =
      `[world-upstash] InvalidQueueEnvelopeError: queue body has no 'payload' field ` +
      `(a v4 'message' envelope?). Drain in-flight 4.x messages before upgrading.`;
    console.error(detail);
    return new Response(detail, { status: 500 });
  }
  const retried = Number.parseInt(req.headers.get('upstash-retried') || '0', 10);
  const failed = body.deliveryCount ?? 0;
  const republishCount = body.republishCount ?? 0;
  return {
    queueName: body.queueName,
    payload: body.payload,
    messageId: body.messageId,
    // upstash-retried resets on every publish, so the body carries the rest.
    failedBefore: failed + retried,
    deliveriesBefore: (body.deliveries ?? failed + republishCount) + retried,
    republishCount,
    ...(typeof body.createdAt === 'number' ? { createdAt: body.createdAt } : {}),
    ...(body.headers ? { headers: body.headers } : {}),
  };
}

/**
 * Cap for self-republish delays, matching QStash's smallest plan limit for
 * message delay (7 days). Waking up early is safe: the handler recomputes
 * the remaining time from persistent state and returns another
 * `{ timeoutSeconds }` if the wait is not over.
 */
const MAX_REDELIVERY_DELAY_SECONDS = 7 * 24 * 60 * 60;

/**
 * Default QStash hard-failure retry count. 47 retries = 48 total deliveries,
 * matching core's MAX_QUEUE_DELIVERIES so QStash keeps redelivering right up to
 * (but not past) the point where core gives up on the run.
 */
const DEFAULT_QSTASH_RETRIES = 47;

/**
 * Safety ceiling on consecutive `{ timeoutSeconds }` self-republishes for a
 * single message, mirroring world-local's `MAX_LOCAL_SAFETY_LIMIT`.
 *
 * Soft republishes are legitimate control flow and must not consume core's
 * delivery budget, but an unbounded soft loop would spin a run forever. Set
 * comfortably above MAX_QUEUE_DELIVERIES (48) so it only trips on a genuine
 * runaway; exceeding it fails the delivery loudly (500) rather than silently
 * stranding the message, which hands the run back to the hard-failure path
 * where core's own cap applies.
 */
const MAX_SOFT_REPUBLISHES = 256;

/** @see {@link UpstashWorldConfig.loopbackConcurrency} */
const DEFAULT_LOOPBACK_CONCURRENCY = 10;

/** Messages per QStash batch request; a larger fan-out takes several. */
const QSTASH_BATCH_LIMIT = 100;

/** Simple counting semaphore bounding concurrent loopback deliveries. */
class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(concurrency: number) {
    this.available = concurrency;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.available++;
    }
  }
}

export function createQueue(config: QStashQueueConfig): Queue & { close(): Promise<void> } {
  const queueMode =
    config.queueMode ??
    (process.env.WORKFLOW_UPSTASH_QUEUE_MODE === 'loopback' ? 'loopback' : 'qstash');
  const token = config.token || process.env.QSTASH_TOKEN;
  const targetUrl = config.targetUrl || process.env.QSTASH_TARGET_URL;
  const deploymentId =
    config.deploymentId || process.env.WORKFLOW_DEPLOYMENT_ID || 'upstash-default';
  const ulid = monotonicFactory();
  const enableDeduplication = config.enableDeduplication ?? true;
  const retries = config.retries ?? DEFAULT_QSTASH_RETRIES;

  if (queueMode === 'qstash' && !token) {
    throw new Error('QStash token is required. Set QSTASH_TOKEN environment variable.');
  }

  if (queueMode === 'qstash' && !targetUrl) {
    throw new Error('QStash target URL is required. Set QSTASH_TARGET_URL environment variable.');
  }

  const client = queueMode === 'qstash' ? config.client || new Client({ token: token! }) : null;

  // Loopback deliveries are ordinary requests to an app route, so each one
  // carries the app's key and the runtime refuses any without it.
  const authKeys = queueMode === 'loopback' ? config.queueAuthKeys : undefined;
  if (queueMode === 'loopback' && !authKeys) {
    throw new Error('[world-upstash] the loopback queue needs a queue auth key store.');
  }
  const authSourceId = `@fantasticfour/world-upstash//${deploymentId}//${ulid()}`;
  if (authKeys) {
    setQueueAuthKeySource(authSourceId, {
      current: authKeys.current,
      reload: () => authKeys.reload(),
    });
  }
  const logAuthRefusal = createLogLimiter();

  /** Loopback delivery target, resolved lazily per publish: the
   * world-testing harness binds its port (and sets `process.env.PORT`) only
   * after the server is listening, which is after the world is created. */
  function loopbackUrl(): string {
    const base = targetUrl ?? `http://localhost:${process.env.PORT ?? '3000'}`;
    // v5 retired the step queue kind: everything travels on the flow route.
    return `${base.replace(/\/$/, '')}/.well-known/workflow/v1/flow`;
  }

  /** deduplicationIds the loopback pump has accepted; mirrors the
   * QStash-side dedup core relies on to collapse replayed step enqueues. */
  const loopbackDeliveredDedupIds = new Set<string>();

  /** Loopback hard-failure budget: QStash redelivers on non-2xx; the pump
   * mirrors that with a short linear backoff, sized for tests. */
  const LOOPBACK_MAX_DELIVERIES = 5;
  const LOOPBACK_RETRY_DELAY_MS = 1_000;

  /** Bounds concurrent loopback deliveries; see {@link QStashQueueConfig.loopbackConcurrency}. */
  const loopbackSemaphore = new Semaphore(
    config.loopbackConcurrency ?? DEFAULT_LOOPBACK_CONCURRENCY,
  );

  /** Fire-and-forget delivery to the target app in world-local's wire
   * format, honouring the publish delay and retrying non-2xx responses. */
  function scheduleLoopbackDelivery(
    body: QueueMessageBody,
    opts: { delaySeconds?: number; headers?: Record<string, string>; deduplicationId?: string },
  ): void {
    const payload = stringify(body.payload);
    void (async () => {
      if (opts.delaySeconds) {
        await new Promise((resolve) => setTimeout(resolve, opts.delaySeconds! * 1000));
      }
      // Self-POSTs have no natural throttle the way real QStash round trips
      // do, so an immediate `{ timeoutSeconds: 0 }` republish loop would
      // otherwise fire unboundedly many concurrent requests. The slot is held
      // only while a request is in flight; a retry sleeping through its
      // backoff releases it so a slow or down target cannot head-of-line
      // block healthy deliveries.
      for (let attempt = 0; attempt < LOOPBACK_MAX_DELIVERIES; attempt++) {
        await loopbackSemaphore.acquire();
        try {
          let sentKey = await authKeys!.get();
          const send = () =>
            fetch(loopbackUrl(), {
              method: 'POST',
              headers: {
                ...opts.headers,
                'Content-Type': 'application/json',
                ...loopbackHeaders(body, attempt),
                [QUEUE_AUTH_HEADER]: sentKey,
              },
              body: payload,
            });
          let res = await send();
          // Another process may have written a new key: retry once with it
          // without spending a delivery.
          if (isQueueAuthRefusal(res)) {
            const reloaded = await authKeys!.reload(true);
            if (reloaded !== undefined && reloaded !== sentKey) {
              await res.body?.cancel();
              sentKey = reloaded;
              res = await send();
            }
          }
          if (res.ok) return;
          if (isQueueAuthRefusal(res)) {
            logAuthRefusal((refusedSinceLastLog) =>
              console.error(
                `[world-upstash] the app refused loopback delivery ${body.messageId} as unauthenticated. Every process must share the queue auth key in the same Upstash database.`,
                { refusedSinceLastLog },
              ),
            );
          }
          debug(`loopback delivery got ${res.status} for ${body.messageId}`);
        } catch (err) {
          debug('loopback delivery failed', err);
        } finally {
          loopbackSemaphore.release();
        }
        await new Promise((resolve) => setTimeout(resolve, LOOPBACK_RETRY_DELAY_MS));
      }
      // Release the dedup reservation before giving up. The pump has
      // dropped this message for good, so leaving the key in place would
      // silently swallow core's next re-enqueue of the same step and wedge
      // the run forever (world-redis releases its reservation on final
      // drop for the same reason).
      if (opts.deduplicationId) {
        loopbackDeliveredDedupIds.delete(opts.deduplicationId);
      }
      // Crash loudly in logs rather than stranding the run silently.
      console.error(
        `[world-upstash] loopback delivery permanently failed for message ${body.messageId}`,
      );
    })();
  }

  type PublishOptions = {
    delaySeconds?: number;
    deduplicationId?: string;
    headers?: Record<string, string>;
  };

  function qstashRequest(body: QueueMessageBody, opts: PublishOptions) {
    return {
      url: targetUrl!,
      body: stringify(body),
      // Give QStash the same hard-failure redelivery budget core expects.
      retries,
      headers: {
        'Content-Type': 'application/json',
        ...opts.headers,
      },
      ...(opts.delaySeconds ? { delay: opts.delaySeconds } : {}),
      ...(opts.deduplicationId ? { deduplicationId: opts.deduplicationId } : {}),
    };
  }

  function loopbackPublish(body: QueueMessageBody, opts: PublishOptions): void {
    if (opts.deduplicationId) {
      if (loopbackDeliveredDedupIds.has(opts.deduplicationId)) return;
      loopbackDeliveredDedupIds.add(opts.deduplicationId);
    }
    scheduleLoopbackDelivery(body, opts);
  }

  async function publishBody(body: QueueMessageBody, opts: PublishOptions): Promise<void> {
    if (queueMode === 'loopback') return loopbackPublish(body, opts);
    await client!.publish(qstashRequest(body, opts));
  }

  /** The body and publish options for one `queue()` message. */
  function outgoing(queueName: ValidQueueName, message: QueuePayload, opts: QueueOptions) {
    const messageId = `wmsg_${ulid()}` as MessageId;
    const body: QueueMessageBody = {
      queueName,
      payload: message,
      messageId,
      createdAt: Date.now(),
      ...(opts.headers ? { headers: opts.headers } : {}),
    };
    const publish: PublishOptions = {
      delaySeconds: opts.delaySeconds,
      headers: opts.headers,
      // Pass core's idempotencyKey through as QStash's deduplicationId.
      // Core re-enqueues pending step messages with idempotencyKey=stepId
      // on every workflow replay and relies on queue-level dedup to
      // prevent the same step from executing concurrently twice.
      ...(enableDeduplication && opts.idempotencyKey && { deduplicationId: opts.idempotencyKey }),
    };
    return { messageId, body, publish };
  }

  /** One QStash batch request; a failed request fails only its own entries. */
  async function publishQStashBatch(
    entries: { messageId: MessageId; body: QueueMessageBody; publish: PublishOptions }[],
  ): Promise<QueueBatchResult[]> {
    // A failed request may have published some entries, so it rejects.
    const responses: unknown[] = await client!.batch(
      entries.map((e) => qstashRequest(e.body, e.publish)),
    );
    if (responses.length !== entries.length) {
      throw new Error(
        `QStash answered ${responses.length} of ${entries.length} batch messages; no entry outcome is known`,
      );
    }
    return entries.map((entry, i): QueueBatchResult => {
      const response = responses[i];
      if (typeof response === 'object' && response !== null && 'messageId' in response) {
        return { messageId: entry.messageId };
      }
      const error =
        typeof response === 'object' && response !== null && 'error' in response
          ? String(response.error)
          : 'QStash did not accept the message';
      return { messageId: null, error, retryable: true };
    });
  }

  // Build Receiver for signature verification if signing keys are provided
  const currentSigningKey = config.currentSigningKey || process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = config.nextSigningKey || process.env.QSTASH_NEXT_SIGNING_KEY;

  // Loopback deliveries never carry a QStash signature; the queue key covers them.
  const receiver =
    queueMode === 'qstash' && (currentSigningKey || nextSigningKey)
      ? new Receiver({
          currentSigningKey: currentSigningKey ?? '',
          nextSigningKey: nextSigningKey ?? '',
        })
      : null;

  // The handler verifies the QStash signature before the runtime sees a
  // delivery, so the platform guarantee 'skip' needs holds only then.
  if (queueMode === 'qstash' && !receiver) {
    if (!config.dangerouslyAcceptUnsignedDeliveries) {
      throw new Error(
        '[world-upstash] QSTASH_CURRENT_SIGNING_KEY and QSTASH_NEXT_SIGNING_KEY are unset, so the flow route could not tell QStash deliveries from forged ones. Set the signing keys, or pass dangerouslyAcceptUnsignedDeliveries: true for local development.',
      );
    }
    console.warn(
      '[world-upstash] dangerouslyAcceptUnsignedDeliveries is set: the flow route accepts unsigned deliveries.',
    );
  }
  const queueAuthMode =
    queueMode === 'loopback' ? ('loopback' as const) : receiver ? ('skip' as const) : undefined;

  return {
    ...(queueAuthMode ? { queueAuthMode } : {}),
    async close(): Promise<void> {
      if (authKeys) setQueueAuthKeySource(authSourceId, undefined);
    },
    async getDeploymentId(): Promise<string> {
      return deploymentId;
    },

    async queue(
      queueName: ValidQueueName,
      message: QueuePayload,
      opts: QueueOptions = {},
    ): Promise<{ messageId: MessageId | null }> {
      const { messageId, body, publish } = outgoing(queueName, message, opts);
      await publishBody(body, publish);
      return { messageId };
    },

    async queueBatch(queueName, messages) {
      const results: QueueBatchResult[] = [];
      const valid: { index: number; entry: ReturnType<typeof outgoing> }[] = [];
      messages.forEach(({ message, opts }, index) => {
        if (QueuePayloadSchema.safeParse(message).success) {
          const entry = outgoing(queueName, message, opts ?? {});
          valid.push({ index, entry });
          results.push({ messageId: entry.messageId });
        } else {
          results.push({ messageId: null, error: 'Invalid queue payload', retryable: false });
        }
      });
      if (queueMode === 'loopback') {
        for (const { entry } of valid) loopbackPublish(entry.body, entry.publish);
        return results;
      }
      for (let start = 0; start < valid.length; start += QSTASH_BATCH_LIMIT) {
        const chunk = valid.slice(start, start + QSTASH_BATCH_LIMIT);
        const outcomes = await publishQStashBatch(chunk.map(({ entry }) => entry));
        outcomes.forEach((outcome, i) => {
          results[chunk[i].index] = outcome;
        });
      }
      return results;
    },

    createQueueHandler(
      _queueNamePrefix: QueuePrefix,
      handler: (
        message: unknown,
        meta: {
          attempt: number;
          deliveryCount?: number;
          createdAt?: Date;
          queueName: ValidQueueName;
          messageId: MessageId;
          requestId?: string;
          invocationStartedAt?: number;
        },
      ) => Promise<unknown>,
    ): (req: Request) => Promise<Response> {
      return async (req: Request): Promise<Response> => {
        const invocationStartedAt = Date.now();
        try {
          // QStash signature verification
          if (receiver) {
            const body = await req.clone().text();
            const signature = req.headers.get('upstash-signature');

            if (!signature) {
              debug('Queue handler rejected: missing upstash-signature header');
              return new Response('Missing signature', { status: 401 });
            }

            try {
              const isValid = await receiver.verify({
                signature,
                body,
                url: req.url,
              });
              if (!isValid) {
                debug('Queue handler rejected: invalid signature');
                return new Response('Invalid signature', { status: 401 });
              }
            } catch (err) {
              debug('Queue handler rejected: signature verification failed', err);
              return new Response('Signature verification failed', { status: 401 });
            }
          }

          const text = await req.text();
          const delivery =
            queueMode === 'loopback' ? loopbackDelivery(req, text) : qstashDelivery(req, text);
          if (delivery instanceof Response) return delivery;
          const {
            queueName,
            payload,
            messageId,
            failedBefore,
            deliveriesBefore,
            republishCount,
            createdAt,
            headers,
          } = delivery;
          const requestId = req.headers.get('x-request-id') || undefined;

          const result = await handler(payload, {
            // 1-based, matching world-local's x-vqs-message-attempt.
            attempt: failedBefore + 1,
            deliveryCount: deliveriesBefore + 1,
            ...(typeof createdAt === 'number' ? { createdAt: new Date(createdAt) } : {}),
            queueName,
            messageId,
            requestId,
            invocationStartedAt,
          });

          // { timeoutSeconds } is core's retry/sleep signal: the message must
          // be redelivered after the timeout (sleep() waits, step retry
          // backoff, TooEarlyError). Returning a plain 200 would ACK the
          // QStash message permanently and strand the run, so republish the
          // same body with the requested delay before ACKing. Deliberately
          // no deduplicationId here; the redelivery must not be swallowed
          // by QStash dedup. If the republish fails, the thrown error falls
          // through to the 500 below and QStash redelivers this attempt.
          if (
            typeof result === 'object' &&
            result !== null &&
            'timeoutSeconds' in result &&
            typeof result.timeoutSeconds === 'number'
          ) {
            const timeoutSeconds = Math.min(
              Math.max(0, Math.ceil(result.timeoutSeconds)),
              MAX_REDELIVERY_DELAY_SECONDS,
            );
            const republishes = republishCount + 1;
            if (republishes > MAX_SOFT_REPUBLISHES) {
              // Refuse to keep the soft loop going. Throwing lands on the 500
              // below, which QStash redelivers as a hard failure, so core's
              // own MAX_QUEUE_DELIVERIES cap ends the run with a real error
              // instead of this message spinning silently forever.
              throw new Error(
                `[world-upstash] message ${messageId} exceeded ${MAX_SOFT_REPUBLISHES} timeoutSeconds republishes on ${queueName}`,
              );
            }
            await publishBody(
              {
                queueName,
                payload,
                messageId,
                // A soft republish is not a failed delivery, except that a
                // spec 9+ run's delayed redelivery counts as an attempt (a
                // `{ timeoutSeconds: 0 }` handoff still does not).
                deliveryCount:
                  failedBefore +
                  (timeoutSeconds > 0 && isSingleOrchestratorMessage(payload) ? 1 : 0),
                republishCount: republishes,
                deliveries: deliveriesBefore + 1,
                ...(typeof createdAt === 'number' ? { createdAt } : {}),
                ...(headers ? { headers } : {}),
              },
              { delaySeconds: timeoutSeconds, headers },
            );
          }

          return new Response('OK', { status: 200 });
        } catch (error) {
          debug('Queue handler error:', error);
          return new Response('Internal Server Error', { status: 500 });
        }
      };
    },
  };
}
