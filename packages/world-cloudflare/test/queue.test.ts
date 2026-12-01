import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parse, stringify } from '@fantasticfour/shared';
import { EntityConflictError, RunExpiredError } from '@workflow/errors';
import { ValidQueueName } from '@workflow/world';
import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudflareQueueConfig, InflightClaimStub } from '../src/queue.js';
import { createQueue } from '../src/queue.js';

interface SentMessage {
  body: string;
  options?: { contentType?: string; delaySeconds?: number };
}

type QueueEnv = CloudflareQueueConfig['env'];

/**
 * The queue API's message parameter is the discriminated union of real task
 * payloads. These tests exercise the transport and codec rather than any one
 * payload shape, so arbitrary objects go through this one cast instead of an
 * `as` at every call site.
 */
type QueueMessage = Parameters<ReturnType<typeof createQueue>['queue']>[1];
const asMessage = (value: unknown): QueueMessage => value as QueueMessage;

// Typed against the real stub surface so the namespace stays assignable to
// InflightClaimNamespace while keeping the vi.fn assertion helpers.
interface MockClaimStub extends InflightClaimStub {
  claimInflight: Mock<InflightClaimStub['claimInflight']>;
  releaseInflight: Mock<InflightClaimStub['releaseInflight']>;
}

function createMockClaimNamespace() {
  const claims = new Map<string, { messageId: string; claimedAt: number }>();
  const stubs = new Map<string, MockClaimStub>();

  const getStub = (name: string): MockClaimStub => {
    let stub = stubs.get(name);
    if (!stub) {
      stub = {
        claimInflight: vi.fn(async (params: { messageId: string; staleMs: number }) => {
          const existing = claims.get(name);
          const now = Date.now();
          if (
            existing &&
            existing.messageId !== params.messageId &&
            now - existing.claimedAt < params.staleMs
          ) {
            return { claimed: false };
          }
          claims.set(name, { messageId: params.messageId, claimedAt: now });
          return { claimed: true };
        }),
        releaseInflight: vi.fn(async () => {
          claims.delete(name);
        }),
      };
      stubs.set(name, stub);
    }
    return stub;
  };

  return {
    claims,
    stubs,
    namespace: {
      idFromName: (name: string) => ({ toString: () => name }),
      get: (id: { toString(): string }) => getStub(id.toString()),
    },
  };
}

describe('Queue (Cloudflare Queues integration)', () => {
  let sent: SentMessage[];
  let mockQueue: { send: ReturnType<typeof vi.fn> };
  let claimNamespace: ReturnType<typeof createMockClaimNamespace>;
  let mockEnv: QueueEnv;
  let queue: ReturnType<typeof createQueue>;

  // Save original env vars
  const originalVitest = process.env.VITEST;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    sent = [];
    mockQueue = {
      send: vi.fn(async (body: string, options?: SentMessage['options']) => {
        sent.push({ body, options });
      }),
    };
    claimNamespace = createMockClaimNamespace();

    mockEnv = {
      // `mockQueue.send` is a vi.fn, whose Mock signature is wider than the
      // CloudflareQueue binding it stands in for.
      WORKFLOW_QUEUE: mockQueue as unknown as QueueEnv['WORKFLOW_QUEUE'],
      WORKFLOW_DB: claimNamespace.namespace,
    };
  });

  afterEach(() => {
    // Restore env vars
    process.env.VITEST = originalVitest;
    process.env.NODE_ENV = originalNodeEnv;
    vi.clearAllMocks();
  });

  describe('queue() - Production Mode', () => {
    beforeEach(() => {
      // Ensure production mode
      delete process.env.VITEST;
      process.env.NODE_ENV = 'production';

      queue = createQueue({
        env: mockEnv,
        deploymentId: 'test-deployment',
      });
    });

    it('reports every batch entry in input order after a partial failure', async () => {
      const message = asMessage({ runId: 'batch' });
      const results = await queue.queueBatch!(ValidQueueName.parse('__wkf_workflow_batch'), [
        { message },
        { message, opts: { delaySeconds: -1 } },
        { message },
      ]);
      expect(results).toEqual([
        { messageId: expect.any(String) },
        {
          messageId: null,
          error: expect.stringContaining('Invalid queue delay'),
          retryable: false,
        },
        { messageId: expect.any(String) },
      ]);
    });
    it('should send a tagged-JSON text envelope', async () => {
      const queueName = 'test-queue' as ValidQueueName;
      const message = asMessage({ data: 'test-message' });

      const result = await queue.queue(queueName, message);

      expect(mockQueue.send).toHaveBeenCalledOnce();
      const [body, options] = mockQueue.send.mock.calls[0];
      expect(typeof body).toBe('string');
      expect(options).toMatchObject({ contentType: 'text' });

      const envelope = parse<{
        messageId: string;
        queueName: string;
        message: unknown;
        timestamp: number;
      }>(body);
      expect(envelope.queueName).toBe(queueName);
      expect(envelope.message).toEqual(message);
      expect(envelope.messageId).toMatch(/^msg_/);
      expect(envelope.timestamp).toBeTypeOf('number');

      expect(result.messageId).toBe(envelope.messageId);
    });

    it('should include the idempotency key in the envelope', async () => {
      const queueName = 'test-queue' as ValidQueueName;
      const idempotencyKey = 'unique-key-123';

      await queue.queue(queueName, asMessage({ data: 'test' }), { idempotencyKey });

      const envelope = parse<{ idempotencyKey?: string }>(sent[0].body);
      expect(envelope.idempotencyKey).toBe(idempotencyKey);
    });

    it('should pass delaySeconds through to Cloudflare Queues', async () => {
      await queue.queue('test-queue' as ValidQueueName, asMessage({}), { delaySeconds: 42 });

      expect(sent[0].options).toMatchObject({ delaySeconds: 42 });
    });

    it('checks the encoded size before sending', async () => {
      await expect(
        queue.queue('test' as ValidQueueName, asMessage({ text: 'é'.repeat(65536) })),
      ).rejects.toThrow('128 KiB');
      expect(sent).toHaveLength(0);
    });

    it('parks long delays across bounded queue sends', async () => {
      const handler = vi.fn();
      await queue.queue('workflow:test' as ValidQueueName, asMessage({}), { delaySeconds: 200000 });
      const first = parse<{ notBefore: number }>(sent[0].body);
      expect(sent[0].options?.delaySeconds).toBe(86400);
      const response = await queue.createQueueHandler(
        'workflow:',
        handler,
      )(new Request('http://local', { method: 'POST', body: sent[0].body }));
      expect(response.ok).toBe(true);
      expect(sent[1].options?.delaySeconds).toBe(86400);
      expect(parse<{ notBefore: number }>(sent[1].body).notBefore).toBe(first.notBefore);
      expect(handler).not.toHaveBeenCalled();
    });

    it('should generate unique monotonic message IDs', async () => {
      const first = await queue.queue('test-queue' as ValidQueueName, asMessage({}));
      const second = await queue.queue('test-queue' as ValidQueueName, asMessage({}));

      expect(first.messageId).toMatch(/^msg_/);
      expect(second.messageId).toMatch(/^msg_/);
      expect(first.messageId).not.toBe(second.messageId);
    });

    it('should round-trip Uint8Array payloads (binary-safe transport)', async () => {
      const input = new Uint8Array([0, 1, 2, 250, 251, 252]);
      await queue.queue('test-queue' as ValidQueueName, {
        runId: 'wrun_1',
        runInput: { input, deploymentId: 'd', workflowName: 'w', specVersion: 3 },
      });

      const envelope = parse<{
        message: { runInput: { input: Uint8Array } };
      }>(sent[0].body);
      expect(envelope.message.runInput.input).toBeInstanceOf(Uint8Array);
      expect(Array.from(envelope.message.runInput.input)).toEqual([0, 1, 2, 250, 251, 252]);
    });

    it('should handle complex message payloads', async () => {
      const message = asMessage({
        nested: {
          object: {
            with: ['arrays', 'and', 'strings'],
          },
        },
        number: 42,
        boolean: true,
      });

      await queue.queue('test-queue' as ValidQueueName, message);

      const envelope = parse<{ message: unknown }>(sent[0].body);
      expect(envelope.message).toEqual(message);
    });
  });

  describe('queue() - Test Mode', () => {
    beforeEach(() => {
      // Set test mode BEFORE creating queue
      process.env.VITEST = 'true';
    });

    it('should not call Cloudflare Queue in test mode', async () => {
      // Create queue in test mode
      queue = createQueue({
        env: mockEnv,
        deploymentId: 'test-deployment',
      });

      const result = await queue.queue(
        '__wkf_workflow_q' as ValidQueueName,
        asMessage({ data: 'test' }),
      );
      expect(result.messageId).toMatch(/^msg_/);

      // Main assertion: Cloudflare Queue should NOT be called
      expect(mockQueue.send).not.toHaveBeenCalled();
    });

    it('should detect test mode from NODE_ENV', async () => {
      // Reset VITEST and use NODE_ENV instead
      delete process.env.VITEST;
      process.env.NODE_ENV = 'test';

      queue = createQueue({
        env: mockEnv,
        deploymentId: 'test-deployment',
      });

      await queue.queue('__wkf_workflow_q' as ValidQueueName, asMessage({ data: 'test' }));

      // Main assertion: Cloudflare Queue should NOT be called
      expect(mockQueue.send).not.toHaveBeenCalled();
    });

    it('should dedup messages on idempotencyKey while inflight', async () => {
      queue = createQueue({
        env: mockEnv,
        deploymentId: 'test-deployment',
      });

      const first = await queue.queue(
        '__wkf_workflow_a' as ValidQueueName,
        asMessage({ data: 1 }),
        { idempotencyKey: 'step-abc' },
      );
      const second = await queue.queue(
        '__wkf_workflow_a' as ValidQueueName,
        asMessage({ data: 1 }),
        { idempotencyKey: 'step-abc' },
      );

      // Same inflight message: the duplicate enqueue returns the original id
      expect(second.messageId).toBe(first.messageId);

      const third = await queue.queue(
        '__wkf_workflow_a' as ValidQueueName,
        asMessage({ data: 2 }),
        { idempotencyKey: 'step-other' },
      );
      expect(third.messageId).not.toBe(first.messageId);
    });
  });

  describe('createQueueHandler() - Production Mode', () => {
    beforeEach(() => {
      delete process.env.VITEST;
      process.env.NODE_ENV = 'production';

      queue = createQueue({
        env: mockEnv,
        deploymentId: 'test-deployment',
      });
    });

    function envelopeRequest(
      envelope: Record<string, unknown>,
      headers?: Record<string, string>,
    ): Request {
      return new Request('http://localhost', {
        method: 'POST',
        headers,
        body: stringify(envelope),
      });
    }

    it('should create handler function', () => {
      const handler = vi.fn();
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      expect(typeof queueHandler).toBe('function');
    });

    it('should invoke handler with correct message', async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const response = await queueHandler(
        envelopeRequest({
          messageId: 'msg_test_1',
          queueName: 'workflow:test-queue',
          message: { data: 'test-data' },
        }),
      );

      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
      expect(handler).toHaveBeenCalledWith(
        { data: 'test-data' },
        expect.objectContaining({
          queueName: 'workflow:test-queue',
          attempt: 1,
          messageId: 'msg_test_1',
        }),
      );
    });

    it('should revive Uint8Array payloads before invoking the handler', async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const input = new Uint8Array([9, 8, 7]);
      const response = await queueHandler(
        envelopeRequest({
          messageId: 'msg_test_bin',
          queueName: 'workflow:test-queue',
          message: { runInput: { input } },
        }),
      );

      expect(response.status).toBe(200);
      const [message] = handler.mock.calls[0];
      expect(message.runInput.input).toBeInstanceOf(Uint8Array);
      expect(Array.from(message.runInput.input)).toEqual([9, 8, 7]);
    });

    it('should extract retry count from headers', async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      await queueHandler(
        envelopeRequest(
          {
            messageId: 'msg_test_2',
            queueName: 'workflow:test-queue',
            message: { data: 'test' },
          },
          { 'CF-Queue-Retry-Count': '2' },
        ),
      );

      expect(handler).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          attempt: 3, // Retry count 2 + 1 = attempt 3
        }),
      );
    });

    it('should preserve the logical message ID across Cloudflare deliveries', async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      await queueHandler(
        envelopeRequest(
          {
            messageId: 'msg_envelope',
            queueName: 'workflow:test-queue',
            message: { data: 'test' },
          },
          { 'CF-Queue-Message-Id': 'msg_cloudflare_123' },
        ),
      );

      expect(handler).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          messageId: 'msg_envelope',
        }),
      );
    });

    it('should ack status-less terminal errors (RunExpired / EntityConflict) as permanent', async () => {
      for (const error of [
        new RunExpiredError('run already terminal'),
        new EntityConflictError('duplicate lifecycle event'),
      ]) {
        const handler = vi.fn().mockRejectedValue(error);
        const queueHandler = queue.createQueueHandler('workflow:', handler);

        const response = await queueHandler(
          envelopeRequest({
            messageId: `msg_perm_${error.name}`,
            queueName: 'workflow:test-queue',
            message: { data: 'test' },
          }),
        );

        // These carry no HTTP status upstream; a 500 here would burn the
        // whole retry budget on a verdict that cannot change.
        expect(response.status).toBe(200);
        const body = (await response.json()) as { permanent?: boolean };
        expect(body.permanent).toBe(true);
      }
    });

    it('should re-send a delayed copy and ack when the handler returns timeoutSeconds', async () => {
      const handler = vi.fn().mockResolvedValue({ timeoutSeconds: 30 });
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const response = await queueHandler(
        envelopeRequest({
          messageId: 'msg_retrying',
          queueName: 'workflow:test-queue',
          message: { data: 'test' },
        }),
      );

      // A suspension must NOT map onto message.retry(): Cloudflare Queues has
      // no retry that skips an attempt, and max_retries (3 by default) would
      // dead-letter a run that merely slept a few times.
      expect(response.status).toBe(200);
      expect(mockQueue.send).toHaveBeenCalledOnce();
      const [payload, opts] = mockQueue.send.mock.calls[0];
      expect(opts).toMatchObject({ delaySeconds: 30 });
      const resent = JSON.parse(payload as string) as {
        messageId: string;
        deliveryFailures: number;
        suspensionCount: number;
      };
      // Same logical message, no failure recorded, suspension tallied.
      expect(resent.messageId).toBe('msg_retrying');
      expect(resent.deliveryFailures).toBe(0);
      expect(resent.suspensionCount).toBe(1);
    });

    it('should keep attempt flat across suspensions but count real failures', async () => {
      const handler = vi.fn().mockResolvedValue({ timeoutSeconds: 0 });
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      // 60 suspensions in a row, each re-sending the envelope it produced.
      let envelope: Record<string, unknown> = {
        messageId: 'msg_suspending',
        queueName: 'workflow:test-queue',
        message: { data: 'test' },
      };
      for (let i = 0; i < 60; i++) {
        mockQueue.send.mockClear();
        await queueHandler(envelopeRequest(envelope));
        envelope = JSON.parse(mockQueue.send.mock.calls[0][0] as string);
      }

      // Every delivery reported attempt 1: nothing actually failed, so core's
      // MAX_QUEUE_DELIVERIES budget is untouched. Before the fix this reached 61.
      for (const [, meta] of handler.mock.calls) {
        expect((meta as { attempt: number }).attempt).toBe(1);
      }

      // A Cloudflare retry on top of the accumulated suspensions still counts.
      handler.mockClear();
      await queueHandler(envelopeRequest(envelope, { 'CF-Queue-Retry-Count': '2' }));
      expect(handler).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ attempt: 3 }),
      );
    });

    it('should claim the idempotency key before invoking and release it after success', async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const response = await queueHandler(
        envelopeRequest({
          messageId: 'msg_claim_1',
          queueName: 'workflow:test-queue',
          message: { data: 'test' },
          idempotencyKey: 'step-1',
        }),
      );

      expect(response.status).toBe(200);
      const stub = claimNamespace.stubs.get('claim:workflow:test-queue:step-1');
      expect(stub).toBeDefined();
      expect(stub!.claimInflight).toHaveBeenCalledOnce();
      expect(stub!.releaseInflight).toHaveBeenCalledOnce();
      // Claim released -> map empty
      expect(claimNamespace.claims.size).toBe(0);
    });

    it('should ack a duplicate message without invoking the handler', async () => {
      const handler = vi.fn().mockResolvedValue({ timeoutSeconds: 60 });
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      // First delivery claims the key and suspends. It acks (the delayed copy
      // carries the work forward) but deliberately does NOT release the claim.
      const first = await queueHandler(
        envelopeRequest({
          messageId: 'msg_dup_a',
          queueName: 'workflow:test-queue',
          message: { data: 'test' },
          idempotencyKey: 'step-dup',
        }),
      );
      expect(first.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(1);

      // A DIFFERENT message with the same idempotencyKey is a duplicate.
      const second = await queueHandler(
        envelopeRequest({
          messageId: 'msg_dup_b',
          queueName: 'workflow:test-queue',
          message: { data: 'test' },
          idempotencyKey: 'step-dup',
        }),
      );
      expect(second.status).toBe(200);
      const body = (await second.json()) as { duplicate?: boolean };
      expect(body.duplicate).toBe(true);
      expect(handler).toHaveBeenCalledTimes(1);

      // The delayed copy of the SAME message re-enters its own claim. It is a
      // new Cloudflare message, so the claim has to key off the envelope id.
      const redelivery = await queueHandler(
        envelopeRequest(
          {
            messageId: 'msg_dup_a',
            queueName: 'workflow:test-queue',
            message: { data: 'test' },
            idempotencyKey: 'step-dup',
          },
          { 'CF-Queue-Message-Id': 'cf_a_second_delivery' },
        ),
      );
      expect(redelivery.status).toBe(200);
      expect(handler).toHaveBeenCalledTimes(2);
    });

    it('should keep the claim on transient errors so the redelivery can re-enter it', async () => {
      const handler = vi.fn().mockRejectedValue(new Error('transient'));
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const response = await queueHandler(
        envelopeRequest({
          messageId: 'msg_transient',
          queueName: 'workflow:test-queue',
          message: { data: 'test' },
          idempotencyKey: 'step-transient',
        }),
      );

      expect(response.status).toBe(500);
      const stub = claimNamespace.stubs.get('claim:workflow:test-queue:step-transient');
      expect(stub!.releaseInflight).not.toHaveBeenCalled();
      expect(claimNamespace.claims.size).toBe(1);
    });

    it('should reject messages with invalid queue name prefix', async () => {
      const handler = vi.fn();
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const response = await queueHandler(
        envelopeRequest({
          queueName: 'invalid:test-queue', // Wrong prefix
          message: { data: 'test' },
        }),
      );

      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Invalid queue');
      expect(handler).not.toHaveBeenCalled();
    });

    it('should reject malformed message body', async () => {
      const handler = vi.fn();
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const response = await queueHandler(
        envelopeRequest({
          // Missing queueName and message
          invalid: 'data',
        }),
      );

      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Invalid message format');
      expect(handler).not.toHaveBeenCalled();
    });

    it('should handle handler errors gracefully', async () => {
      const handler = vi.fn().mockRejectedValue(new Error('Handler error'));
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const response = await queueHandler(
        envelopeRequest({
          messageId: 'msg_err',
          queueName: 'workflow:test-queue',
          message: { data: 'test' },
        }),
      );

      expect(response.status).toBe(500);
      expect(response.headers.get('Retry-After')).toBeDefined();
      const errorBody = (await response.json()) as { error?: string };
      expect(errorBody.error).toContain('Handler error');
    });

    it('should accept queue names with exact prefix match', async () => {
      const handler = vi.fn().mockResolvedValue(undefined);
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const response = await queueHandler(
        envelopeRequest({
          messageId: 'msg_ok',
          queueName: 'workflow:my-queue',
          message: { data: 'test' },
        }),
      );

      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalled();
    });
  });

  describe('test pump suspension accounting', () => {
    let server: Server;

    afterEach(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('keeps the attempt header flat across timeoutSeconds suspensions and counts only real failures', async () => {
      process.env.VITEST = 'true';

      // A suspension re-enqueues the SAME envelope, so every suspended
      // delivery must report attempt 1; only the real 500 advances it.
      const attempts: number[] = [];
      let deliveries = 0;
      server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          attempts.push(Number(req.headers['x-vqs-message-attempt']));
          deliveries += 1;
          if (deliveries <= 3) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ timeoutSeconds: 0 }));
          } else if (deliveries === 4) {
            res.writeHead(500);
            res.end('transient failure');
          } else {
            res.writeHead(200);
            res.end('ok');
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(0, resolve));
      const port = (server.address() as AddressInfo).port;

      queue = createQueue({
        env: mockEnv,
        deploymentId: 'test-deployment',
        baseUrl: `http://localhost:${port}`,
        backoffDelayMs: 1,
      });
      await queue.start();
      await queue.queue('__wkf_workflow_pump' as ValidQueueName, asMessage({ data: 'x' }), {
        idempotencyKey: 'pump-suspend',
      });

      await vi.waitFor(() => expect(deliveries).toBe(5), { timeout: 5_000 });

      // Initial delivery + 3 suspensions stay at attempt 1; the single real
      // failure is the only thing that advances the counter.
      expect(attempts).toEqual([1, 1, 1, 1, 2]);
      // Suspensions never touch the production Cloudflare queue either.
      expect(mockQueue.send).not.toHaveBeenCalled();
    });
  });

  describe('createQueueHandler() - Test Mode', () => {
    beforeEach(() => {
      process.env.VITEST = 'true';

      queue = createQueue({
        env: mockEnv,
        deploymentId: 'test-deployment',
      });
    });

    it('should use embedded world handler in test mode', () => {
      const handler = vi.fn();
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      // In test mode, returns embedded world's handler
      expect(typeof queueHandler).toBe('function');
    });

    it('should parse tagged-JSON bodies and honor timeoutSeconds', async () => {
      const handler = vi.fn().mockResolvedValue({ timeoutSeconds: 5 });
      const queueHandler = queue.createQueueHandler('workflow:', handler);

      const input = new Uint8Array([1, 2, 3]);
      const response = await queueHandler(
        new Request('http://localhost', {
          method: 'POST',
          headers: {
            'x-vqs-queue-name': 'workflow:test-queue',
            'x-vqs-message-id': 'msg_test',
            'x-vqs-message-attempt': '1',
          },
          body: stringify({ runInput: { input } }),
        }),
      );

      expect(response.status).toBe(503);
      const body = (await response.json()) as { timeoutSeconds?: number };
      expect(body.timeoutSeconds).toBe(5);

      const [message] = handler.mock.calls[0];
      expect(message.runInput.input).toBeInstanceOf(Uint8Array);
    });
  });

  describe('getDeploymentId()', () => {
    beforeEach(() => {
      queue = createQueue({
        env: mockEnv,
        deploymentId: 'custom-deployment-123',
      });
    });

    it('should return configured deployment ID', async () => {
      const deploymentId = await queue.getDeploymentId();

      expect(deploymentId).toBe('custom-deployment-123');
    });
  });

  describe('start()', () => {
    beforeEach(() => {
      queue = createQueue({
        env: mockEnv,
        deploymentId: 'test-deployment',
      });
    });

    it('should exist and be callable', async () => {
      await expect(queue.start()).resolves.toBeUndefined();
    });

    it('should not throw errors', async () => {
      await queue.start();
      await queue.start(); // Multiple calls should be safe
    });
  });
});
