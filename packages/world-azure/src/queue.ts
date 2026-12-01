import { setTimeout as delay } from 'node:timers/promises';
import type { ServiceBusClient, ServiceBusSender } from '@azure/service-bus';
import { ServiceBusAdministrationClient } from '@azure/service-bus';
import { createWorkflowUrl, getQueueAuthKey, QUEUE_AUTH_HEADER } from '@workflow/utils';
import type { Queue, QueueBatchResult, QueueOptions } from '@workflow/world';
import { MessageId, type QueuePayload, type ValidQueueName } from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { parse, stringify } from '@fantasticfour/shared';
import { refuseUnauthenticated, registerQueueAuthKey, resolveQueueAuthKey } from './queue-auth.js';

interface ServiceBusConfig {
  client?: ServiceBusClient;
  queueName?: string;
  deploymentId: string;
  /**
   * Service Bus connection string, used by start() to provision/verify the
   * queue via ServiceBusAdministrationClient. When only a client is injected
   * the queue configuration cannot be introspected.
   */
  connectionString?: string;
  /**
   * Base URL the in-process test pump uses to dispatch jobs back to the user's
   * HTTP server in test mode. Has no effect in production (Service Bus is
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
   * Shared delivery key sent as a message application property and checked on
   * receipt. Required in production; defaults to `WORKFLOW_QUEUE_AUTH_KEY`.
   */
  queueAuthKey?: string;
}

interface PumpEnvelope {
  messageId: string;
  idempotencyKey?: string;
  queueName: ValidQueueName;
  attempt: number;
  message: QueuePayload;
  /** First enqueue time, preserved across redeliveries. */
  createdAt: Date;
}

/** Dedup window for Service Bus duplicate detection (ISO 8601 duration). */
const DUPLICATE_DETECTION_WINDOW = 'PT15M';

function resolveBaseUrl(config: ServiceBusConfig): string {
  if (config.baseUrl) return config.baseUrl;
  if (process.env.WORKFLOW_BASE_URL) return process.env.WORKFLOW_BASE_URL;
  const port = process.env.PORT ?? '3000';
  return `http://localhost:${port}`;
}

/** `{ timeoutSeconds }` from a handler result, or undefined for any other result. */
function timeoutSecondsOf(result: unknown): number | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const { timeoutSeconds } = result as { timeoutSeconds?: unknown };
  return typeof timeoutSeconds === 'number' ? timeoutSeconds : undefined;
}

/**
 * Extract the run id from a queue payload for session-based ordering.
 * Workflow messages carry `runId`, step messages carry `workflowRunId`.
 * https://learn.microsoft.com/en-us/azure/service-bus-messaging/message-sessions
 */
function extractRunId(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const { runId, workflowRunId } = message as Record<string, unknown>;
  if (typeof runId === 'string') return runId;
  if (typeof workflowRunId === 'string') return workflowRunId;
  return undefined;
}

/**
 * In-process test pump used when no Service Bus client is configured. Replaces
 * the previous `@workflow/world-local` fallback. One in-memory FIFO feeds an
 * HTTP dispatcher targeting `${baseUrl}/.well-known/workflow/v1/flow`; v5
 * retired the step queue kind, so step executions ride the flow topic.
 *
 * Message bodies round-trip through the shared tagged-JSON codec so binary
 * payloads (e.g. the CBOR-transport `runInput.input` on workflow messages)
 * survive the queue intact.
 */
function createTestPump(config: ServiceBusConfig) {
  const httpTimeoutMs = config.httpTimeoutMs ?? 300_000;
  const maxAttempts = config.maxAttempts ?? 5;
  const baseBackoffMs = config.backoffDelayMs ?? 1000;

  const queue: PumpEnvelope[] = [];
  const wakers: Array<() => void> = [];
  /**
   * In-flight messages by idempotency key: enqueueing the same key while a
   * prior message is still being processed returns the original messageId
   * instead of queueing a duplicate (matching world-local semantics).
   */
  const inflightKeys = new Map<string, string>();
  let running = false;

  function settle(envelope: PumpEnvelope) {
    if (envelope.idempotencyKey) {
      inflightKeys.delete(envelope.idempotencyKey);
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

  async function dispatch(envelope: PumpEnvelope): Promise<void> {
    const url = createWorkflowUrl(resolveBaseUrl(config), { type: 'flow' });
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vqs-queue-name': envelope.queueName,
        'x-vqs-message-id': envelope.messageId,
        'x-vqs-message-attempt': String(envelope.attempt),
        'x-vqs-message-created-at': envelope.createdAt.toISOString(),
        [QUEUE_AUTH_HEADER]: getQueueAuthKey(),
      },
      body: stringify(envelope.message),
      signal: AbortSignal.timeout(httpTimeoutMs),
    });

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

    if (envelope.attempt < maxAttempts) {
      const next: PumpEnvelope = { ...envelope, attempt: envelope.attempt + 1 };
      const backoff = baseBackoffMs * 2 ** (next.attempt - 1);
      void delay(backoff).then(() => enqueue(next));
    } else {
      settle(envelope);
      console.error(
        `[world-azure test pump] dropping ${envelope.messageId} after ${envelope.attempt} attempts: HTTP ${response.status}: ${text}`,
      );
    }
  }

  async function loop() {
    while (running) {
      const envelope = await take();
      if (!envelope) continue;
      try {
        await dispatch(envelope);
      } catch (err) {
        settle(envelope);
        console.error('[world-azure test pump] dispatch error:', err);
      }
    }
  }

  return {
    /**
     * Register + enqueue a message. Returns the previously registered
     * messageId when the idempotency key is already in flight.
     */
    push(envelope: PumpEnvelope, delaySeconds?: number): string {
      if (envelope.idempotencyKey) {
        const existing = inflightKeys.get(envelope.idempotencyKey);
        if (existing) return existing;
        inflightKeys.set(envelope.idempotencyKey, envelope.messageId);
      }
      if (delaySeconds && delaySeconds > 0) {
        void delay(delaySeconds * 1000).then(() => enqueue(envelope));
      } else {
        enqueue(envelope);
      }
      return envelope.messageId;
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

export function createQueue(config: ServiceBusConfig): Queue & {
  start(): Promise<void>;
  close(): Promise<void>;
} {
  const { client, queueName = 'workflow-queue', deploymentId } = config;

  const generateMessageId = monotonicFactory();
  const testPump = createTestPump(config);

  // Test mode is decided once at construction so that queue(), the handler
  // factory, and start() can never disagree about which transport is active.
  const isTest = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test' || !client;

  // Service Bus delivers from outside the process, so production shares one
  // key through the environment instead of the per-process random key.
  const productionAuthKey = isTest ? undefined : resolveQueueAuthKey(config.queueAuthKey);
  const unregisterAuthKey = productionAuthKey ? registerQueueAuthKey(productionAuthKey) : undefined;

  let sender: ServiceBusSender | undefined;
  if (client && !isTest) {
    sender = client.createSender(queueName);
  }

  /**
   * Send a message to Service Bus. `idempotencyKey` maps to the Service Bus
   * messageId, which deduplicates only when the queue has duplicate detection
   * enabled; start() provisions/verifies that. The fallback id is a ULID so
   * distinct messages can never collide (Date.now() ties within a millisecond
   * would be silently dropped by duplicate detection).
   */
  async function sendToServiceBus(
    name: ValidQueueName,
    message: QueuePayload,
    opts?: Pick<QueueOptions, 'idempotencyKey' | 'delaySeconds'>,
  ): Promise<MessageId> {
    if (!sender) {
      throw new Error('Service Bus sender not initialized');
    }

    const messageIdValue = opts?.idempotencyKey || `msg_${generateMessageId()}`;
    const messageRunId = extractRunId(message);

    await sender.sendMessages({
      // Tagged-JSON body so Uint8Array payloads (CBOR queue transport)
      // round-trip through the queue intact.
      body: stringify(message),
      messageId: messageIdValue,
      sessionId: messageRunId,
      subject: name,
      ...(opts?.delaySeconds && opts.delaySeconds > 0
        ? { scheduledEnqueueTimeUtc: new Date(Date.now() + opts.delaySeconds * 1000) }
        : {}),
      applicationProperties: {
        queueName: name,
        deploymentId,
        // The trigger glue forwards this property as the request header of
        // the same name.
        ...(productionAuthKey && { [QUEUE_AUTH_HEADER]: productionAuthKey }),
      },
    });

    return MessageId.parse(
      messageIdValue.startsWith('msg_') ? messageIdValue : `msg_${messageIdValue}`,
    );
  }

  const createQueueHandler: Queue['createQueueHandler'] = (queueNamePrefix, handler) => {
    if (isTest) {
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

    // Production: Service Bus delivery wire format.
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
        const message = parse<QueuePayload>(await req.text());

        const deliveryCount = req.headers.get('X-ServiceBus-DeliveryCount') || '0';
        const attempt = Number.parseInt(deliveryCount, 10) + 1;
        const messageId = req.headers.get('X-ServiceBus-MessageId') || generateMessageId();

        const enqueuedAt = req.headers.get('X-ServiceBus-EnqueuedTimeUtc');
        const createdAt = enqueuedAt ? new Date(enqueuedAt) : undefined;
        const result = await handler(message, {
          attempt,
          deliveryCount: attempt,
          ...(createdAt && !Number.isNaN(createdAt.getTime()) ? { createdAt } : {}),
          queueName: receivedQueueName,
          messageId: MessageId.parse(`msg_${messageId}`),
          invocationStartedAt,
        });

        // { timeoutSeconds } is the runtime's suspension/deferral signal
        // (sleep(), TooEarlyError). Re-enqueue the payload with a scheduled
        // delivery time before acking, otherwise the run would never resume.
        // The re-enqueue uses a fresh messageId so duplicate detection does
        // not swallow the deliberate redelivery.
        const timeoutSeconds = timeoutSecondsOf(result);
        if (timeoutSeconds !== undefined) {
          await sendToServiceBus(receivedQueueName, message, { delaySeconds: timeoutSeconds });
        }

        return new Response('OK', { status: 200 });
      } catch (error) {
        return new Response(JSON.stringify({ error: String(error) }), { status: 500 });
      }
    };
  };

  const enqueue: Queue['queue'] = async (name, message, opts) => {
    if (isTest) {
      const messageId = MessageId.parse(`msg_${generateMessageId()}`);
      const effectiveId = testPump.push(
        {
          messageId,
          idempotencyKey: opts?.idempotencyKey,
          queueName: name,
          attempt: 1,
          message,
          createdAt: new Date(),
        },
        opts?.delaySeconds,
      );
      return { messageId: MessageId.parse(effectiveId) };
    }

    const messageId = await sendToServiceBus(name, message, opts);
    return { messageId };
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
    // every message carries the shared WORKFLOW_QUEUE_AUTH_KEY, which the
    // runtime checks through the key source registered above.
    queueAuthMode: 'loopback',

    queue: enqueue,

    queueBatch,

    createQueueHandler,

    async getDeploymentId() {
      return deploymentId;
    },

    async start() {
      if (isTest) {
        await testPump.start();
        return;
      }

      // Production: Service Bus is push-based via receivers / Azure Functions
      // triggers. Idempotency keys only deduplicate when the queue was created
      // with duplicate detection, so provision/verify it here.
      if (config.connectionString) {
        const admin = new ServiceBusAdministrationClient(config.connectionString);
        if (await admin.queueExists(queueName)) {
          const info = await admin.getQueue(queueName);
          if (!info.requiresDuplicateDetection) {
            throw new Error(
              `[world-azure] Service Bus queue "${queueName}" does not have duplicate detection enabled. ` +
                'Idempotency keys cannot deduplicate messages on this queue; recreate it with ' +
                'requiresDuplicateDetection=true (duplicate detection cannot be enabled after creation).',
            );
          }
        } else {
          await admin.createQueue(queueName, {
            requiresDuplicateDetection: true,
            duplicateDetectionHistoryTimeWindow: DUPLICATE_DETECTION_WINDOW,
          });
        }
      } else {
        console.warn(
          `[world-azure] Cannot verify duplicate detection on Service Bus queue "${queueName}" ` +
            '(no connection string available for the administration client). Ensure the queue was ' +
            'created with requiresDuplicateDetection=true, or idempotency keys will not deduplicate.',
        );
      }
    },

    async close() {
      testPump.stop();
      unregisterAuthKey?.();
      if (sender) {
        await sender.close();
      }
    },
  };
}
