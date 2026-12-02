import { setTimeout as delay } from 'node:timers/promises';
import { EntityConflictError, RunExpiredError, WorkflowWorldError } from '@workflow/errors';
import { createWorkflowUrl, getQueueAuthKey, QUEUE_AUTH_HEADER } from '@workflow/utils';
import {
  isSingleOrchestratorMessage,
  MessageId,
  type Queue,
  type QueuePayload,
  type ValidQueueName,
} from '@workflow/world';
import { parse, stringify } from '@fantasticfour/shared';
import { monotonicFactory } from 'ulid';
import { debug } from './util.js';

/**
 * HTTP status codes that indicate permanent (non-retryable) failures.
 * Messages with these errors are acked immediately to avoid wasting retry budget.
 *
 * - 404: Resource not found (e.g., run was deleted)
 * - 409: Conflict (e.g., duplicate event that can't be replayed)
 * - 410: Gone (e.g., run was already terminal)
 * - 422: Unprocessable entity (e.g., invalid payload structure)
 */
const PERMANENT_ERROR_STATUSES = new Set([404, 409, 410, 422]);

function isPermanentError(err: unknown): boolean {
  if (err instanceof WorkflowWorldError && err.status !== undefined) {
    return PERMANENT_ERROR_STATUSES.has(err.status);
  }
  // Terminal verdicts that carry no HTTP status upstream: the outcome cannot
  // change on redelivery, so retrying only burns the delivery budget.
  return EntityConflictError.is(err) || RunExpiredError.is(err);
}

/** Caps at 60 seconds. */
function computeBackoff(attempt: number): number {
  return Math.min(60, 2 ** attempt);
}

/**
 * How long a consumer-side dedup claim blocks other messages carrying the
 * same idempotencyKey. Stale claims (holder crashed or the message went to
 * the DLQ without releasing) are stolen after this window so replay
 * re-enqueues cannot be stranded forever.
 */
const DEDUP_CLAIM_STALE_MS = 15 * 60 * 1000;

/**
 * Safety ceiling on consecutive `{ timeoutSeconds }` suspension re-sends for a
 * single message, mirroring world-upstash's MAX_SOFT_REPUBLISHES.
 *
 * Suspensions are legitimate control flow and must not consume core's delivery
 * budget, but an unbounded soft loop would keep re-sending forever. Set
 * comfortably above MAX_QUEUE_DELIVERIES (48) so it only trips on a genuine
 * runaway; exceeding it fails the delivery loudly rather than silently
 * stranding the message, which hands the run back to the retry path where
 * core's own cap applies.
 */
const MAX_SOFT_RESENDS = 256;

export interface CloudflareQueueConfig {
  env: {
    WORKFLOW_QUEUE: CloudflareQueue;
    /**
     * Durable Object namespace used for consumer-side idempotency claims
     * (one claim DO per `claim:<queueName>:<idempotencyKey>`).
     */
    WORKFLOW_DB: InflightClaimNamespace;
  };
  deploymentId: string;
  /**
   * Base URL the in-process test pump uses to dispatch jobs back to the user's
   * HTTP server in test mode. Has no effect in production (Cloudflare Queues
   * is push-based).
   * Default: process.env.WORKFLOW_BASE_URL || `http://localhost:${process.env.PORT ?? 3000}`
   */
  baseUrl?: string;
  /** Per-job HTTP request timeout (ms) for the test pump. Default: 300_000 */
  httpTimeoutMs?: number;
  /** Maximum retry attempts in the test pump before dropping a job. Default: 5 */
  maxAttempts?: number;
  /** Base backoff delay (ms) for test pump retries. Default: 1000 */
  backoffDelayMs?: number;
}

interface CloudflareQueue {
  send(
    body: string,
    options?: { contentType?: 'text' | 'json'; delaySeconds?: number },
  ): Promise<void>;
}

/** Subset of the WorkflowRunDO RPC surface used for queue dedup claims. */
export interface InflightClaimStub {
  claimInflight(params: { messageId: string; staleMs: number }): Promise<{ claimed: boolean }>;
  releaseInflight(messageId: string): Promise<void>;
}

export interface InflightClaimNamespace {
  idFromName(name: string): { toString(): string };
  get(id: { toString(): string }): InflightClaimStub;
}

/**
 * Wire format for messages on the Cloudflare Queue (and the HTTP push from a
 * queue consumer Worker to the workflow endpoint). Serialized with the shared
 * tagged-JSON codec so binary payloads (`runInput.input` at spec >= 3 is a
 * Uint8Array) survive the round-trip; plain JSON.stringify would mangle them.
 */
interface QueueEnvelope {
  messageId: string;
  queueName: ValidQueueName;
  message: QueuePayload;
  idempotencyKey?: string;
  timestamp: number;
  notBefore?: number;
  /**
   * Number of *failed* deliveries accumulated across suspension re-sends.
   *
   * A suspension re-send produces a brand new Cloudflare message whose
   * `CF-Queue-Retry-Count` restarts at 0, so the running total of real
   * failures lives in the envelope. The handler reports
   * `deliveryFailures + retryCount + 1` as the 1-based `attempt`, which core
   * caps at MAX_QUEUE_DELIVERIES (48).
   */
  deliveryFailures?: number;
  /**
   * Number of `{ timeoutSeconds }` suspension re-sends performed so far.
   *
   * These are core's *control-flow* re-invocations, not failed deliveries:
   * step retry backoff, `TooEarlyError`, and `{ timeoutSeconds: 0 }`
   * ("re-invoke me with a fresh replay"). They are tracked separately from
   * {@link QueueEnvelope.deliveryFailures} and bounded only by
   * {@link MAX_SOFT_RESENDS}.
   */
  deliveryOffset?: number;
  suspensionCount?: number;
}

interface PumpEnvelope {
  deliveryCount: number;
  createdAt: number;
  messageId: string;
  queueName: ValidQueueName;
  attempt: number;
  message: QueuePayload;
  idempotencyKey?: string;
}

/** v5 retired the step queue kind: everything travels on the flow topic. */
type Pathname = 'flow';

function resolveBaseUrl(config: CloudflareQueueConfig): string {
  if (config.baseUrl) return config.baseUrl;
  if (process.env.WORKFLOW_BASE_URL) return process.env.WORKFLOW_BASE_URL;
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

/**
 * In-process test pump. Replaces the previous `@workflow/world-local` fallback.
 * Holds an in-memory FIFO and HTTP-dispatches envelopes to the user's server
 * at `${baseUrl}/.well-known/workflow/v1/flow`.
 *
 * Mirrors world-local's idempotency semantics: messages are deduplicated on
 * `idempotencyKey` while a message with the same key is in flight, and the
 * key is released only when the message is fully handled (success or drop).
 */
function createTestPump(config: CloudflareQueueConfig) {
  const httpTimeoutMs = config.httpTimeoutMs ?? 300_000;
  const maxAttempts = config.maxAttempts ?? 5;
  const baseBackoffMs = config.backoffDelayMs ?? 1000;

  const queues: Record<Pathname, PumpEnvelope[]> = { flow: [] };
  const wakers: Record<Pathname, Array<() => void>> = { flow: [] };
  /** Inflight messageIds by idempotencyKey (world-local queue.js semantics). */
  const inflightMessages = new Map<string, MessageId>();
  let running = false;

  function release(envelope: PumpEnvelope) {
    if (envelope.idempotencyKey) {
      inflightMessages.delete(envelope.idempotencyKey);
    }
  }

  function enqueue(pathname: Pathname, envelope: PumpEnvelope) {
    queues[pathname].push(envelope);
    wakers[pathname].shift()?.();
  }

  async function take(pathname: Pathname): Promise<PumpEnvelope | null> {
    const existing = queues[pathname].shift();
    if (existing) return existing;
    return new Promise((resolve) => {
      wakers[pathname].push(() => resolve(queues[pathname].shift() ?? null));
    });
  }

  async function dispatch(envelope: PumpEnvelope, pathname: Pathname): Promise<void> {
    const url = createWorkflowUrl(resolveBaseUrl(config), { type: pathname });
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vqs-queue-name': envelope.queueName,
        'x-vqs-message-id': envelope.messageId,
        'x-vqs-message-attempt': String(envelope.attempt),
        [QUEUE_AUTH_HEADER]: getQueueAuthKey(),
        'x-vqs-created-at': String(envelope.createdAt),
        'x-vqs-delivery-count': String(envelope.deliveryCount),
      },
      body: stringify(envelope.message),
      signal: AbortSignal.timeout(httpTimeoutMs),
    });

    if (response.ok) {
      release(envelope);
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
      const timeoutSeconds = (parsed as { timeoutSeconds?: number } | null)?.timeoutSeconds;
      if (typeof timeoutSeconds === 'number') {
        // Same message re-delivered later: the idempotency key stays claimed.
        void delay(timeoutSeconds * 1000).then(() =>
          enqueue(pathname, {
            ...envelope,
            deliveryCount: envelope.deliveryCount + 1,
            attempt:
              envelope.attempt +
              Number(timeoutSeconds > 0 && isSingleOrchestratorMessage(envelope.message)),
          }),
        );
        return;
      }
    }

    if (envelope.attempt < maxAttempts) {
      const next: PumpEnvelope = {
        ...envelope,
        attempt: envelope.attempt + 1,
        deliveryCount: envelope.deliveryCount + 1,
      };
      const backoff = baseBackoffMs * 2 ** (next.attempt - 1);
      void delay(backoff).then(() => enqueue(pathname, next));
    } else {
      release(envelope);
      console.error(
        `[world-cloudflare test pump] dropping ${envelope.messageId} after ${envelope.attempt} attempts: HTTP ${response.status}: ${text}`,
      );
    }
  }

  async function loop(pathname: Pathname) {
    while (running) {
      const envelope = await take(pathname);
      if (!envelope) continue;
      try {
        await dispatch(envelope, pathname);
      } catch (err) {
        release(envelope);
        console.error(`[world-cloudflare test pump] dispatch error on ${pathname}:`, err);
      }
    }
  }

  return {
    /** Returns the inflight messageId when the key is already claimed. */
    inflight(idempotencyKey: string | undefined): MessageId | undefined {
      return idempotencyKey ? inflightMessages.get(idempotencyKey) : undefined;
    },
    push(pathname: Pathname, envelope: PumpEnvelope, delaySeconds?: number) {
      if (envelope.idempotencyKey) {
        inflightMessages.set(envelope.idempotencyKey, MessageId.parse(envelope.messageId));
      }
      if (delaySeconds && delaySeconds > 0) {
        void delay(delaySeconds * 1000).then(() => enqueue(pathname, envelope));
      } else {
        enqueue(pathname, envelope);
      }
    },
    async start() {
      if (running) return;
      running = true;
      void loop('flow');
    },
    stop() {
      running = false;
      for (const list of Object.values(wakers)) for (const w of list) w();
    },
  };
}

export function createQueue(config: CloudflareQueueConfig): Queue & { start(): Promise<void> } {
  const { env, deploymentId } = config;

  const generateMessageId = monotonicFactory();
  const testPump = createTestPump(config);

  async function sendEnvelope(
    envelope: {
      notBefore?: number;
      message?: unknown;
      messageId?: string;
      queueName?: string;
      deliveryFailures?: number;
      deliveryOffset?: number;
      suspensionCount?: number;
    },
    delaySeconds?: number,
  ) {
    const maxDelay = 86400;
    const seconds = Math.ceil(delaySeconds ?? 0);
    if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Invalid queue delay');
    const body = stringify({
      ...envelope,
      notBefore:
        seconds > maxDelay ? (envelope.notBefore ?? Date.now() + seconds * 1000) : undefined,
    });
    if (new TextEncoder().encode(body).length > 128 * 1024) {
      throw new RangeError('Cloudflare queue envelope exceeds 128 KiB');
    }
    await env.WORKFLOW_QUEUE.send(body, {
      contentType: 'text',
      delaySeconds: Math.min(seconds, maxDelay),
    });
  }

  function isTestMode(): boolean {
    return process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  }

  const getClaimStub = (queueName: string, idempotencyKey: string): InflightClaimStub => {
    const id = env.WORKFLOW_DB.idFromName(`claim:${queueName}:${idempotencyKey}`);
    return env.WORKFLOW_DB.get(id);
  };

  const queue: Queue['queue'] = async (queueName, message, opts) => {
    if (isTestMode()) {
      // Dedup on idempotencyKey while a message with the same key is in
      // flight; core re-enqueues every still-pending step on every replay
      // with idempotencyKey = stepId and relies on queue-level dedup.
      const existing = testPump.inflight(opts?.idempotencyKey);
      if (existing) {
        return { messageId: existing };
      }
      const messageId = MessageId.parse(`msg_${generateMessageId()}`);
      testPump.push(
        'flow',
        {
          messageId,
          queueName,
          attempt: 1,
          deliveryCount: 1,
          createdAt: Date.now(),
          message,
          idempotencyKey: opts?.idempotencyKey,
        },
        opts?.delaySeconds,
      );
      return { messageId };
    }

    // Production: Cloudflare Queue. Cloudflare Queues does no content
    // dedup, so the idempotencyKey travels in the envelope and is claimed
    // consumer-side before the handler runs (see createQueueHandler).
    const messageId = MessageId.parse(`msg_${generateMessageId()}`);
    const envelope: QueueEnvelope = {
      messageId,
      queueName,
      message,
      idempotencyKey: opts?.idempotencyKey,
      timestamp: Date.now(),
    };

    await sendEnvelope(envelope, opts?.delaySeconds);

    return { messageId };
  };

  return {
    queue,
    async queueBatch(name, messages) {
      return Promise.all(
        messages.map(async ({ message, opts }) => {
          try {
            return await queue(name, message, opts);
          } catch (error) {
            return {
              messageId: null,
              error: String(error),
              retryable: !(error instanceof RangeError),
            };
          }
        }),
      );
    },
    createQueueHandler(queueNamePrefix, handler) {
      if (isTestMode()) {
        // Test mode: x-vqs-* dialect, matches the in-process pump and
        // @workflow/world-testing's mounted routes.
        return async (req: Request) => {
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
          try {
            // Tagged-JSON codec: revives Uint8Array payloads (runInput.input).
            const body = parse<unknown>(await req.text());
            const result = await handler(body, {
              attempt,
              deliveryCount: Number(req.headers.get('x-vqs-delivery-count') ?? attempt),
              createdAt: req.headers.has('x-vqs-created-at')
                ? new Date(Number(req.headers.get('x-vqs-created-at')))
                : undefined,
              invocationStartedAt: Date.now(),
              queueName: reqQueueName,
              messageId: reqMessageId,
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
            return Response.json({ error: String(error) }, { status: 500 });
          }
        };
      }

      // Production: Cloudflare Queues delivery wire format. The consumer
      // Worker forwards each queue message body (the tagged-JSON envelope) to
      // this handler and maps the response onto message.ack() / .retry():
      // - 2xx  -> ack
      // - non-2xx -> retry (with Retry-After backoff when present)
      //
      // Suspensions deliberately do NOT use retry(). Cloudflare Queues has no
      // way to redeliver without consuming an attempt, and `max_retries`
      // (3 by default) would dead-letter a run that merely slept a few times.
      // Instead the handler re-sends a delayed copy and acks, so only genuine
      // failures advance the counter core reads as `attempt`.
      return async (req: Request) => {
        const retryCount = Number.parseInt(req.headers.get('CF-Queue-Retry-Count') || '0', 10);

        let claimIdentity: string | undefined;
        let claimStub: InflightClaimStub | undefined;
        try {
          const body = parse<unknown>(await req.text());

          if (
            typeof body !== 'object' ||
            body === null ||
            !('queueName' in body) ||
            !('message' in body)
          ) {
            return new Response('Invalid message format', { status: 400 });
          }

          const envelope = body as Partial<QueueEnvelope> & {
            queueName: string;
            message: unknown;
          };
          const { queueName, message, idempotencyKey } = envelope;

          if (!queueName?.startsWith(queueNamePrefix)) {
            return new Response('Invalid queue', { status: 400 });
          }

          if (envelope.notBefore !== undefined && envelope.notBefore > Date.now()) {
            await sendEnvelope(envelope, (envelope.notBefore - Date.now()) / 1000);
            return new Response('Scheduled');
          }

          // Only failed deliveries count. `deliveryFailures` carries the total
          // across suspension re-sends, each of which resets Cloudflare's own
          // retry count to 0.
          const deliveryFailures = envelope.deliveryFailures ?? 0;
          const attempt = deliveryFailures + retryCount + 1;

          const deliveryCount =
            retryCount +
            (envelope.deliveryOffset ?? deliveryFailures + (envelope.suspensionCount ?? 0)) +
            1;
          const messageIdStr =
            envelope.messageId ||
            req.headers.get('CF-Queue-Message-Id') ||
            `msg_${idempotencyKey || Date.now()}`;

          // The claim has to survive a suspension re-send, which mints a new
          // Cloudflare message (and so a new CF-Queue-Message-Id) for what is
          // logically the same delivery. The envelope's own id is stable across
          // both re-sends and Cloudflare retries, so it keys the claim.
          claimIdentity = envelope.messageId || messageIdStr;

          // Consumer-side dedup: claim the idempotencyKey before invoking the
          // handler. A redelivery of the SAME message re-enters its own
          // claim; a DIFFERENT message with the same key (replay re-enqueue
          // racing an inflight step) is acked without executing.
          if (idempotencyKey) {
            claimStub = getClaimStub(queueName, idempotencyKey);
            const { claimed } = await claimStub.claimInflight({
              messageId: claimIdentity,
              staleMs: DEDUP_CLAIM_STALE_MS,
            });
            if (!claimed) {
              debug('[Cloudflare Queue Handler] Duplicate message, acking without execution:', {
                queueName,
                idempotencyKey,
                messageId: messageIdStr,
              });
              return new Response(JSON.stringify({ ok: true, duplicate: true }), { status: 200 });
            }
          }

          const result = await handler(message, {
            attempt,
            deliveryCount,
            createdAt: envelope.timestamp === undefined ? undefined : new Date(envelope.timestamp),
            invocationStartedAt: Date.now(),
            queueName: queueName as ValidQueueName,
            messageId: MessageId.parse(messageIdStr),
          });

          // { timeoutSeconds } means "re-invoke me after N seconds": sleep(),
          // step retry backoff, TooEarlyError, or a fresh replay. Re-send a
          // delayed copy carrying the SAME messageId and the accumulated
          // failure total, then ack. The claim stays held (the copy re-enters
          // it via claimIdentity) so duplicates are still fenced during the
          // wait, and Cloudflare's retry budget is left untouched.
          if (
            typeof result === 'object' &&
            result !== null &&
            'timeoutSeconds' in result &&
            typeof result.timeoutSeconds === 'number'
          ) {
            const suspensions = (envelope.suspensionCount ?? 0) + 1;
            if (suspensions > MAX_SOFT_RESENDS) {
              // Refuse to keep the soft loop going. Returning 500 makes the
              // consumer retry this as a real failure, so the attempt climbs
              // and core ends the run with a recorded error instead of the
              // message re-sending itself forever.
              debug('[Cloudflare Queue Handler] Suspension ceiling exceeded:', {
                messageId: messageIdStr,
                suspensions,
              });
              return new Response(
                JSON.stringify({
                  error: `message ${messageIdStr} exceeded ${MAX_SOFT_RESENDS} timeoutSeconds re-sends`,
                }),
                { status: 500, headers: { 'Retry-After': String(computeBackoff(retryCount)) } },
              );
            }

            debug('[Cloudflare Queue Handler] Handler requested redelivery:', {
              timeoutSeconds: result.timeoutSeconds,
            });
            await sendEnvelope(
              {
                ...envelope,
                deliveryFailures:
                  deliveryFailures +
                  retryCount +
                  Number(isSingleOrchestratorMessage(message) && result.timeoutSeconds > 0),
                deliveryOffset: deliveryCount,
                suspensionCount: suspensions,
                notBefore: undefined,
              },
              Math.max(0, result.timeoutSeconds),
            );
            return new Response(JSON.stringify({ ok: true, suspended: true }), { status: 200 });
          }

          // Release the claim ONLY on successful completion.
          if (claimStub && claimIdentity) {
            await claimStub.releaseInflight(claimIdentity);
          }

          return new Response('OK', { status: 200 });
        } catch (error) {
          // Permanent vs transient distinction. Permanent errors ack to skip
          // retries; the message is finished, so its claim is released too.
          if (isPermanentError(error)) {
            const status = (error as WorkflowWorldError).status;
            debug('[Cloudflare Queue Handler] Permanent error, acking message:', {
              status,
              error: String(error),
            });
            if (claimStub && claimIdentity) {
              await claimStub.releaseInflight(claimIdentity);
            }
            return new Response(JSON.stringify({ error: String(error), permanent: true }), {
              status: 200,
            });
          }

          // Transient: keep the claim (the same message redelivers and
          // re-enters it) and signal a retry.
          const backoffSeconds = computeBackoff(retryCount);
          debug('[Cloudflare Queue Handler] Transient error, will retry:', {
            error: String(error),
            backoffSeconds,
          });
          return new Response(
            JSON.stringify({
              error: String(error),
              retryAfter: backoffSeconds,
            }),
            {
              status: 500,
              headers: { 'Retry-After': String(backoffSeconds) },
            },
          );
        }
      };
    },

    async getDeploymentId() {
      return deploymentId;
    },

    async start() {
      if (isTestMode()) {
        await testPump.start();
      }
      // Production: Cloudflare Queues is push-based, nothing to start.
    },
  };
}
