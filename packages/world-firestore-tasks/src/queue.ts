import { setTimeout as delay } from 'node:timers/promises';
import { parse, stringify } from '@fantasticfour/shared';
import type { Firestore } from '@google-cloud/firestore';
import type { CloudTasksClient } from '@google-cloud/tasks';
import { createWorkflowUrl, getQueueAuthKey, QUEUE_AUTH_HEADER } from '@workflow/utils';
import type { Queue, QueueBatchResult } from '@workflow/world';
import { MessageId, type QueuePayload, type ValidQueueName } from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { refuseUnauthenticated, registerQueueAuthKey, resolveQueueAuthKey } from './queue-auth.js';
import { debug } from './util.js';

interface CloudTasksConfig {
  client?: CloudTasksClient;
  firestore?: Firestore;
  project: string;
  location: string;
  queueName: string;
  targetUrl: string;
  deploymentId: string;
  /**
   * Base URL the in-process test pump uses to dispatch jobs back to the user's
   * HTTP server in test mode. Has no effect in production (Cloud Tasks is
   * push-based).
   * Default: process.env.WORKFLOW_BASE_URL || `http://localhost:${process.env.PORT ?? 3000}`
   */
  baseUrl?: string;
  /** Per-job HTTP request timeout (ms) for the test pump. Default: 300_000 */
  httpTimeoutMs?: number;
  /** Maximum retry attempts in the test pump before dropping a job. Default: 5 */
  maxAttempts?: number;
  /** Base backoff delay (ms) for test pump retries. Default: 1000 */
  backoffDelayMs?: number;
  /**
   * Shared delivery key attached to every Cloud Tasks task and checked on
   * receipt. Required in production; defaults to `WORKFLOW_QUEUE_AUTH_KEY`.
   */
  queueAuthKey?: string;
  /** Cloud Tasks `dispatchDeadline` (ms) for created tasks. Default: Cloud Tasks' own, 10 minutes */
  dispatchDeadlineMs?: number;
}

interface PumpEnvelope {
  messageId: string;
  queueName: ValidQueueName;
  attempt: number;
  message: QueuePayload;
  /** First enqueue time, preserved across redeliveries. */
  createdAt: Date;
  /** Dedup key held while the message is inflight (queued, dispatching, or backing off). */
  idempotencyKey?: string;
}

/**
 * How long processed-task dedup markers stay relevant. Cloud Tasks only
 * deduplicates task names for ~1h after completion, so 24h of marker
 * retention is comfortably conservative. Configure a Firestore TTL policy
 * on `processed_tasks.expiresAt` to garbage-collect markers.
 */
const PROCESSED_TASK_TTL_MS = 24 * 60 * 60 * 1000;

/** Cloud Tasks' accepted `dispatchDeadline` range for HTTP targets. */
const MIN_DISPATCH_DEADLINE_MS = 15_000;
const MAX_DISPATCH_DEADLINE_MS = 1_800_000;

function toDispatchDeadline(ms: number | undefined) {
  if (ms === undefined) return undefined;
  if (!Number.isInteger(ms) || ms < MIN_DISPATCH_DEADLINE_MS || ms > MAX_DISPATCH_DEADLINE_MS) {
    throw new RangeError(
      `dispatchDeadlineMs must be an integer in [${MIN_DISPATCH_DEADLINE_MS}, ${MAX_DISPATCH_DEADLINE_MS}], got ${ms}`,
    );
  }
  return { seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1_000_000 };
}

/**
 * Sanitize a string for use as a Cloud Tasks task name.
 * Cloud Tasks names allow [a-zA-Z0-9_-] up to 500 chars.
 */
function sanitizeTaskName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 500);
}

/**
 * gRPC status code 6 (ALREADY_EXISTS); Cloud Tasks rejects a duplicate task
 * name within ~1h of completion, which is our dedup signal.
 */
function isAlreadyExistsError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const error = err as { code?: number; message?: string };
    return error.code === 6 || (error.message?.includes('ALREADY_EXISTS') ?? false);
  }
  return false;
}

/** `{ timeoutSeconds }` from a handler result, or undefined for any other result. */
function timeoutSecondsOf(result: unknown): number | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const { timeoutSeconds } = result as { timeoutSeconds?: unknown };
  return typeof timeoutSeconds === 'number' ? timeoutSeconds : undefined;
}

function resolveBaseUrl(config: CloudTasksConfig): string {
  if (config.baseUrl) return config.baseUrl;
  if (process.env.WORKFLOW_BASE_URL) return process.env.WORKFLOW_BASE_URL;
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

/**
 * In-process test pump used when no Cloud Tasks client is configured. Replaces
 * the previous `@workflow/world-local` fallback. An in-memory FIFO feeds an
 * HTTP dispatcher that targets `${baseUrl}/.well-known/workflow/v1/flow`
 * (steps travel on the workflow topic and execute in the flow handler).
 */
function createTestPump(config: CloudTasksConfig) {
  const httpTimeoutMs = config.httpTimeoutMs ?? 300_000;
  const maxAttempts = config.maxAttempts ?? 5;
  const baseBackoffMs = config.backoffDelayMs ?? 1000;

  const queue: PumpEnvelope[] = [];
  const wakers: Array<() => void> = [];
  let running = false;

  /**
   * Inflight messages by idempotency key. The runtime re-enqueues pending
   * steps on every workflow replay with `idempotencyKey: stepId` and relies
   * on the queue to dedupe; without this, a step gets delivered (and
   * executed) concurrently multiple times, appending duplicate step events
   * that corrupt the event log on replay.
   */
  const inflightMessages = new Map<string, string>();

  function settle(envelope: PumpEnvelope) {
    if (envelope.idempotencyKey) {
      inflightMessages.delete(envelope.idempotencyKey);
    }
  }

  function enqueue(envelope: PumpEnvelope) {
    queue.push(envelope);
    wakers.shift()?.();
  }

  async function take(): Promise<PumpEnvelope | null> {
    const existing = queue.shift();
    if (existing) return existing;
    return new Promise((resolve) => {
      wakers.push(() => resolve(queue.shift() ?? null));
    });
  }

  /**
   * Retry a failed delivery with exponential backoff, or drop it once
   * maxAttempts is exhausted. Fetch-level exceptions (connection refused,
   * timeouts) take this path too; a transient network error must not
   * permanently swallow the message.
   */
  function retryOrDrop(envelope: PumpEnvelope, reason: string) {
    if (envelope.attempt < maxAttempts) {
      const next: PumpEnvelope = { ...envelope, attempt: envelope.attempt + 1 };
      const backoff = baseBackoffMs * 2 ** (next.attempt - 1);
      void delay(backoff).then(() => enqueue(next));
    } else {
      settle(envelope);
      console.error(
        `[world-firestore-tasks test pump] dropping ${envelope.messageId} after ${envelope.attempt} attempts: ${reason}`,
      );
    }
  }

  async function dispatch(envelope: PumpEnvelope): Promise<void> {
    const url = createWorkflowUrl(resolveBaseUrl(config), { type: 'flow' });
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-vqs-queue-name': envelope.queueName,
          'x-vqs-message-id': envelope.messageId,
          'x-vqs-message-attempt': String(envelope.attempt),
          'x-vqs-message-created-at': envelope.createdAt.toISOString(),
          [QUEUE_AUTH_HEADER]: getQueueAuthKey(),
        },
        // Tagged-JSON transport: preserves Uint8Array payloads (runInput)
        // across the queue boundary, required for SPEC_VERSION_CURRENT.
        body: stringify(envelope.message),
        signal: AbortSignal.timeout(httpTimeoutMs),
      });
    } catch (err) {
      retryOrDrop(envelope, `fetch error: ${String(err)}`);
      return;
    }

    if (response.ok) {
      settle(envelope);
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
        void delay(timeoutSeconds * 1000).then(() => enqueue(envelope));
        return;
      }
    }

    retryOrDrop(envelope, `HTTP ${response.status}: ${text}`);
  }

  async function loop() {
    while (running) {
      const envelope = await take();
      if (!envelope) continue;
      try {
        await dispatch(envelope);
      } catch (err) {
        // dispatch handles fetch errors itself; anything reaching here is a
        // bug in the pump. Re-queue rather than silently dropping.
        console.error('[world-firestore-tasks test pump] dispatch error:', err);
        retryOrDrop(envelope, `pump error: ${String(err)}`);
      }
    }
  }

  return {
    getInflight(idempotencyKey: string): string | undefined {
      return inflightMessages.get(idempotencyKey);
    },
    push(envelope: PumpEnvelope, delaySeconds?: number) {
      if (envelope.idempotencyKey) {
        inflightMessages.set(envelope.idempotencyKey, envelope.messageId);
      }
      if (delaySeconds && delaySeconds > 0) {
        void delay(delaySeconds * 1000).then(() => enqueue(envelope));
      } else {
        enqueue(envelope);
      }
    },
    async start() {
      if (running) return;
      running = true;
      void loop();
    },
    stop() {
      running = false;
      for (const w of wakers) w();
    },
  };
}

/** Sends in flight at once during a batched fan-out. */
const QUEUE_BATCH_CONCURRENCY = 10;

export function createQueue(config: CloudTasksConfig): Queue & {
  start(): Promise<void>;
  close(): Promise<void>;
  processAllQueuedTasks?: () => Promise<void>;
} {
  const { client, firestore, project, location, queueName, targetUrl, deploymentId } = config;

  const dispatchDeadline = toDispatchDeadline(config.dispatchDeadlineMs);
  const generateMessageId = monotonicFactory();
  const testPump = createTestPump(config);

  function isTestMode(): boolean {
    return process.env.VITEST === 'true' || process.env.NODE_ENV === 'test' || !client;
  }

  const isTestAtConstruct = isTestMode();
  const parent = client?.queuePath(project, location, queueName);

  // Cloud Tasks delivers from outside the process, so production shares one
  // key through the environment instead of the per-process random key.
  const productionAuthKey = isTestAtConstruct
    ? undefined
    : resolveQueueAuthKey(config.queueAuthKey);
  const unregisterAuthKey = productionAuthKey ? registerQueueAuthKey(productionAuthKey) : undefined;

  function taskHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(productionAuthKey && { [QUEUE_AUTH_HEADER]: productionAuthKey }),
    };
  }

  const createQueueHandler: Queue['createQueueHandler'] = (queueNamePrefix, handler) => {
    if (isTestAtConstruct) {
      return async (req: Request) => {
        const reqQueueName = req.headers.get('x-vqs-queue-name') as ValidQueueName | null;
        const reqMessageId = req.headers.get('x-vqs-message-id') as MessageId | null;
        const attemptStr = req.headers.get('x-vqs-message-attempt');
        const createdAtStr = req.headers.get('x-vqs-message-created-at');

        if (!reqQueueName || !reqMessageId || !attemptStr || !req.body) {
          return Response.json({ error: 'Missing required headers or body' }, { status: 400 });
        }
        if (!reqQueueName.startsWith(queueNamePrefix)) {
          return Response.json({ error: 'Unhandled queue' }, { status: 400 });
        }
        const attempt = Number.parseInt(attemptStr, 10);
        const createdAt = createdAtStr ? new Date(createdAtStr) : undefined;
        try {
          const invocationStartedAt = Date.now();
          const body = parse<unknown>(await req.text());
          const result = await handler(body, {
            attempt,
            deliveryCount: attempt,
            ...(createdAt && !Number.isNaN(createdAt.getTime()) ? { createdAt } : {}),
            queueName: reqQueueName,
            messageId: reqMessageId,
            invocationStartedAt,
          });
          const timeoutSeconds = timeoutSecondsOf(result);
          if (timeoutSeconds !== undefined) {
            return Response.json({ timeoutSeconds }, { status: 503 });
          }
          return Response.json({ ok: true });
        } catch (error) {
          return Response.json({ error: String(error) }, { status: 500 });
        }
      };
    }

    // Production: Cloud Tasks delivery wire format with Firestore-backed
    // idempotent-consumer guard (Cloud Tasks is at-least-once).
    return async (req: Request) => {
      if (productionAuthKey) {
        const refusal = refuseUnauthenticated(req, productionAuthKey);
        if (refusal) return refusal;
      }
      try {
        const url = new URL(req.url);
        const receivedQueueName = url.pathname.split('/').pop() as ValidQueueName;

        if (!receivedQueueName.startsWith(queueNamePrefix)) {
          return new Response('Invalid queue', { status: 400 });
        }

        const invocationStartedAt = Date.now();
        const message = parse<unknown>(await req.text());

        const taskName = req.headers.get('X-CloudTasks-TaskName') || '';
        const taskId = taskName.split('/').pop() || Date.now().toString();
        const attemptStr = req.headers.get('X-CloudTasks-TaskExecutionCount') || '0';
        const attempt = Number.parseInt(attemptStr, 10) + 1;

        // Dedup check only; the marker is written AFTER the handler
        // succeeds. Writing it up front would permanently swallow the
        // message when the handler fails: Cloud Tasks redelivers, the guard
        // sees the marker, and acks without running the handler.
        const processedRef =
          firestore && taskName
            ? firestore.collection('processed_tasks').doc(sanitizeTaskName(taskId))
            : undefined;
        if (processedRef) {
          const snap = await processedRef.get();
          if (snap.exists) {
            debug('duplicate task delivery, ignoring', { taskName, taskId });
            return new Response('OK', { status: 200 });
          }
        }

        const result = await handler(message, {
          attempt,
          deliveryCount: attempt,
          queueName: receivedQueueName,
          messageId: MessageId.parse(`msg_${taskId}`),
          invocationStartedAt,
        });

        // { timeoutSeconds } is core's retry/sleep signal: the message must
        // be redelivered after the delay (workflow suspension, step retry
        // backoff, TooEarlyError). Schedule a fresh task; an unnamed task
        // is not subject to name-based dedup, and the original delivery can
        // safely be acked below.
        const timeoutSeconds = timeoutSecondsOf(result);
        if (timeoutSeconds !== undefined) {
          if (!client) throw new Error('Cloud Tasks client not initialized');
          const delaySeconds = Math.max(0, Math.ceil(timeoutSeconds));
          await client.createTask({
            parent,
            task: {
              httpRequest: {
                url: req.url,
                httpMethod: 'POST' as const,
                headers: taskHeaders(),
                body: Buffer.from(stringify(message)).toString('base64'),
              },
              scheduleTime: {
                seconds: Math.floor(Date.now() / 1000) + delaySeconds,
              },
              dispatchDeadline,
            },
          });
        }

        // Mark this delivery processed only now that the handler (and any
        // redelivery scheduling) has succeeded, so failed deliveries retry.
        if (processedRef) {
          await processedRef.set({
            taskName,
            processedAt: new Date(),
            expiresAt: new Date(Date.now() + PROCESSED_TASK_TTL_MS),
          });
        }

        return new Response('OK', { status: 200 });
      } catch (error) {
        // Non-2xx -> Cloud Tasks redelivers with backoff. The processed_tasks
        // marker was not written, so the retry will run the handler again.
        return new Response(JSON.stringify({ error: String(error) }), { status: 500 });
      }
    };
  };

  const enqueue: Queue['queue'] = async (name, message, opts) => {
    if (isTestMode()) {
      if (opts?.idempotencyKey) {
        const existing = testPump.getInflight(opts.idempotencyKey);
        if (existing) {
          return { messageId: MessageId.parse(existing) };
        }
      }
      const messageId = MessageId.parse(`msg_${generateMessageId()}`);
      testPump.push(
        {
          messageId,
          queueName: name,
          attempt: 1,
          message,
          createdAt: new Date(),
          idempotencyKey: opts?.idempotencyKey,
        },
        opts?.delaySeconds,
      );
      return { messageId };
    }

    // Production: Cloud Tasks. Sanitized idempotency key doubles as task
    // name for dedup (ALREADY_EXISTS = dedup hit within ~1h of completion).
    if (!client) throw new Error('Cloud Tasks client not initialized');

    const sanitizedKey = opts?.idempotencyKey ? sanitizeTaskName(opts.idempotencyKey) : undefined;
    const task = {
      httpRequest: {
        url: `${targetUrl}/queue/${name}`,
        httpMethod: 'POST' as const,
        headers: taskHeaders(),
        // Tagged-JSON transport: preserves Uint8Array payloads (runInput)
        // across the queue boundary, required for SPEC_VERSION_CURRENT.
        body: Buffer.from(stringify(message)).toString('base64'),
      },
      name: sanitizedKey ? client.taskPath(project, location, queueName, sanitizedKey) : undefined,
      scheduleTime: opts?.delaySeconds
        ? { seconds: Math.floor(Date.now() / 1000) + opts.delaySeconds }
        : undefined,
      dispatchDeadline,
    };

    try {
      const [response] = await client.createTask({ parent, task });

      // projects/PROJECT/locations/LOCATION/queues/QUEUE/tasks/TASK_ID
      const taskId = (response.name || '').split('/').pop() || '';
      const messageId = MessageId.parse(`msg_${taskId}`);

      return { messageId };
    } catch (err) {
      if (isAlreadyExistsError(err)) {
        debug('duplicate task name (dedup hit)', { idempotencyKey: opts?.idempotencyKey });
        const messageId = MessageId.parse(`msg_${sanitizedKey || 'dedup'}`);
        return { messageId };
      }
      throw err;
    }
  };

  // Neither transport has a batch send, so the fan-out runs the single sends
  // with bounded concurrency and reports each outcome in input order.
  const queueBatch: NonNullable<Queue['queueBatch']> = async (name, messages) => {
    const results: (QueueBatchResult | undefined)[] = Array.from({ length: messages.length });
    let next = 0;
    const worker = async () => {
      for (let index = next++; index < messages.length; index = next++) {
        const { message, opts } = messages[index]!;
        try {
          const { messageId } = await enqueue(name, message, opts);
          results[index] = { messageId };
        } catch (error) {
          results[index] = {
            messageId: null,
            error: error instanceof Error ? error.message : String(error),
            retryable: true,
          };
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(QUEUE_BATCH_CONCURRENCY, messages.length) }, worker),
    );
    return results.map((result) => {
      if (!result) throw new Error('queueBatch left a message without a result');
      return result;
    });
  };

  return {
    // Test: the pump delivers over loopback with the process key. Production:
    // every task carries the shared WORKFLOW_QUEUE_AUTH_KEY, which the runtime
    // checks through the key source registered above.
    queueAuthMode: 'loopback',

    queue: enqueue,

    queueBatch,

    createQueueHandler,

    async getDeploymentId() {
      return deploymentId;
    },

    async start() {
      if (isTestAtConstruct) {
        await testPump.start();
      }
      // Production: Cloud Tasks is push-based, nothing to start.
    },

    async close() {
      testPump.stop();
      unregisterAuthKey?.();
    },
  };
}
