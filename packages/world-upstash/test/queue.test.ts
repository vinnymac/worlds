import type {
  MessageId,
  QueueOptions,
  QueuePayload,
  QueuePrefix,
  ValidQueueName,
} from '@workflow/world';
import { Client } from '@upstash/qstash';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse, stringify } from '../src/util.js';
import { QUEUE_AUTH_HEADER, QUEUE_AUTH_REFUSED_HEADER } from '@workflow/utils';
import { createQueue } from '../src/queue.js';
import type { QueueAuthKeyStore } from '../src/queue-auth.js';

const QUEUE_NAME = '__wkf_workflow_test' as ValidQueueName;
const QUEUE_PREFIX = '__wkf_workflow_' as QueuePrefix;
const TARGET_URL = 'https://example.com/api/workflow';

interface PublishedBody {
  queueName: ValidQueueName;
  payload: unknown;
  messageId: MessageId;
  deliveryCount?: number;
  republishCount?: number;
}

interface HandlerMeta {
  attempt: number;
  deliveryCount?: number;
  createdAt?: Date;
  queueName: ValidQueueName;
  messageId: MessageId;
  requestId?: string;
  invocationStartedAt?: number;
}

function makeQueue() {
  const client = new Client({ token: 'test-token' });
  const publishSpy = vi
    .spyOn(client, 'publish')
    .mockResolvedValue({ messageId: 'qstash-msg-1', url: TARGET_URL });
  const queue = createQueue({
    client,
    token: 'test-token',
    targetUrl: TARGET_URL,
    dangerouslyAcceptUnsignedDeliveries: true,
  });
  return { queue, publishSpy };
}

/** An in-memory key store whose key a test can rotate. */
function keyStore(initial: string) {
  const state = { key: initial, stored: initial };
  const store: QueueAuthKeyStore = {
    current: () => state.key,
    get: async () => state.key,
    reload: async () => {
      state.key = state.stored;
      return state.key;
    },
  };
  return { store, state };
}

function loopbackQueue(store = keyStore('key-1').store) {
  return createQueue({ queueMode: 'loopback', targetUrl: TARGET_URL, queueAuthKeys: store });
}

function publishedRequest(publishSpy: ReturnType<typeof makeQueue>['publishSpy'], call = 0) {
  const request = publishSpy.mock.calls[call][0];
  return {
    request,
    body: parse<PublishedBody>(String(request.body)),
  };
}

function deliveryRequest(body: string, headers: Record<string, string> = {}): Request {
  return new Request(TARGET_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
}

describe('QStash queue', () => {
  describe('queue()', () => {
    it('passes opts.idempotencyKey through as the QStash deduplicationId', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload, {
        idempotencyKey: 'step-abc',
      });

      const { request } = publishedRequest(publishSpy);
      expect(request.deduplicationId).toBe('step-abc');
    });

    it('does not set a deduplicationId when no idempotencyKey is provided', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);

      const { request } = publishedRequest(publishSpy);
      expect(request.deduplicationId).toBeUndefined();
    });

    it('round-trips Uint8Array message payloads through the queue body', async () => {
      const { queue, publishSpy } = makeQueue();
      const binary = new Uint8Array([1, 2, 3, 250]);
      await queue.queue(QUEUE_NAME, {
        runId: 'wrun_1',
        runInput: {
          input: [binary],
          deploymentId: 'dpl_1',
          workflowName: 'wf',
          specVersion: 4,
        },
      } as QueuePayload);

      const { body } = publishedRequest(publishSpy);
      const message = body.payload as { runInput: { input: unknown[] } };
      expect(message.runInput.input[0]).toBeInstanceOf(Uint8Array);
      expect(Array.from(message.runInput.input[0] as Uint8Array)).toEqual([1, 2, 3, 250]);
    });

    it('passes delaySeconds through as QStash delay', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload, { delaySeconds: 30 });

      const { request } = publishedRequest(publishSpy);
      expect(request.delay).toBe(30);
    });

    it('defaults the QStash retry budget to 47 (48 total deliveries)', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);

      const { request } = publishedRequest(publishSpy);
      // 47 retries + 1 initial delivery = 48 = core's MAX_QUEUE_DELIVERIES.
      expect(request.retries).toBe(47);
    });

    it('honors a custom retries config on publish', async () => {
      const client = new Client({ token: 'test-token' });
      const publishSpy = vi
        .spyOn(client, 'publish')
        .mockResolvedValue({ messageId: 'qstash-msg-1', url: TARGET_URL });
      const queue = createQueue({
        client,
        token: 'test-token',
        targetUrl: TARGET_URL,
        dangerouslyAcceptUnsignedDeliveries: true,
        retries: 10,
      });

      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);

      const { request } = publishedRequest(publishSpy);
      expect(request.retries).toBe(10);
    });
  });

  describe('queueBatch()', () => {
    it('publishes in chunks of 100 in input order and reports a bad entry', async () => {
      const client = new Client({ token: 'test-token' });
      const batchSpy = vi
        .spyOn(client, 'batch')
        .mockImplementation(async (requests) =>
          requests.map((_, i) => ({ messageId: `qstash-${i}`, url: TARGET_URL })),
        );
      const queue = createQueue({
        client,
        token: 'test-token',
        targetUrl: TARGET_URL,
        dangerouslyAcceptUnsignedDeliveries: true,
      });
      const messages: { message: QueuePayload; opts: QueueOptions }[] = Array.from(
        { length: 150 },
        (_, i) => ({
          message: { runId: `wrun_${i}` } as QueuePayload,
          opts: { idempotencyKey: `key-${i}` },
        }),
      );
      messages[3] = { message: { nope: true } as unknown as QueuePayload, opts: {} };

      const results = await queue.queueBatch!(QUEUE_NAME, messages);

      expect(results).toHaveLength(150);
      expect(results[3]).toEqual({
        messageId: null,
        error: 'Invalid queue payload',
        retryable: false,
      });
      expect(batchSpy).toHaveBeenCalledTimes(2);
      const sent = batchSpy.mock.calls.flatMap(([requests]) => requests);
      expect(sent).toHaveLength(149);
      expect(sent.map((request) => request.deduplicationId)).toEqual(
        messages.flatMap((_, i) => (i === 3 ? [] : [`key-${i}`])),
      );
      sent.forEach((request, i) => {
        const index = i < 3 ? i : i + 1;
        const body = parse<PublishedBody>(String(request.body));
        expect(body.messageId).toBe(results[index].messageId);
        expect(body.payload).toEqual({ runId: `wrun_${index}` });
      });
    });

    it('rejects when the batch request fails, since no outcome is known', async () => {
      const client = new Client({ token: 'test-token' });
      vi.spyOn(client, 'batch').mockRejectedValue(new Error('network down'));
      const queue = createQueue({
        client,
        token: 'test-token',
        targetUrl: TARGET_URL,
        dangerouslyAcceptUnsignedDeliveries: true,
      });
      await expect(
        queue.queueBatch!(QUEUE_NAME, [{ message: { runId: 'wrun_1' } as QueuePayload }]),
      ).rejects.toThrow('network down');
    });

    it('reports an entry QStash did not accept as retryable', async () => {
      const client = new Client({ token: 'test-token' });
      vi.spyOn(client, 'batch').mockResolvedValue([
        { messageId: 'qstash-0', url: TARGET_URL },
        { error: 'quota exceeded' } as unknown as { messageId: string; url: string },
      ]);
      const queue = createQueue({
        client,
        token: 'test-token',
        targetUrl: TARGET_URL,
        dangerouslyAcceptUnsignedDeliveries: true,
      });
      const results = await queue.queueBatch!(QUEUE_NAME, [
        { message: { runId: 'wrun_1' } as QueuePayload },
        { message: { runId: 'wrun_2' } as QueuePayload },
      ]);
      expect(results[0].error).toBeUndefined();
      expect(results[1]).toEqual({ messageId: null, error: 'quota exceeded', retryable: true });
    });
  });

  describe('createQueueHandler()', () => {
    it('reports a 1-based attempt derived from upstash-retried', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
      const { request } = publishedRequest(publishSpy);

      const calls: { message: unknown; meta: HandlerMeta }[] = [];
      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async (message, meta) => {
        calls.push({ message, meta });
      });

      let response = await httpHandler(deliveryRequest(String(request.body)));
      expect(response.status).toBe(200);
      expect(calls[0].message).toEqual({ runId: 'wrun_1' });
      expect(calls[0].meta.attempt).toBe(1);
      expect(calls[0].meta.queueName).toBe(QUEUE_NAME);

      response = await httpHandler(
        deliveryRequest(String(request.body), { 'upstash-retried': '2' }),
      );
      expect(response.status).toBe(200);
      expect(calls[1].meta.attempt).toBe(3);
    });

    it('republishes the message with the requested delay when the handler returns { timeoutSeconds }', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
      const { request, body } = publishedRequest(publishSpy);

      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async () => ({
        timeoutSeconds: 42,
      }));
      const response = await httpHandler(deliveryRequest(String(request.body)));

      expect(response.status).toBe(200);
      expect(publishSpy).toHaveBeenCalledTimes(2);
      const { request: republished, body: republishedBody } = publishedRequest(publishSpy, 1);
      expect(republished.delay).toBe(42);
      // The self-republish gets the same hard-failure retry budget.
      expect(republished.retries).toBe(47);
      // The redelivery must not be swallowed by QStash dedup
      expect(republished.deduplicationId).toBeUndefined();
      // Same logical message. No delivery *failed*, so the attempt counter
      // core sees stays put; only the soft-republish counter moves.
      expect(republishedBody.messageId).toBe(body.messageId);
      expect(republishedBody.payload).toEqual({ runId: 'wrun_1' });
      expect(republishedBody.deliveryCount).toBe(0);
      expect(republishedBody.republishCount).toBe(1);
    });

    it('does not let timeoutSeconds republishes inflate attempt toward MAX_QUEUE_DELIVERIES', async () => {
      // Regression: core returns { timeoutSeconds: 0 } to mean "re-invoke me
      // with a fresh replay". Counting those
      // as deliveries drove `attempt` past core's MAX_QUEUE_DELIVERIES (48),
      // which failed the run with "exceeded max deliveries (49/48)" even
      // though nothing had actually failed.
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);

      const attempts: number[] = [];
      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async (_message, meta) => {
        attempts.push(meta.attempt);
        return { timeoutSeconds: 0 };
      });

      // Drive far more soft republishes than core's 48-delivery budget.
      let body = String(publishedRequest(publishSpy).request.body);
      for (let i = 0; i < 60; i++) {
        const response = await httpHandler(deliveryRequest(body));
        expect(response.status).toBe(200);
        body = String(publishedRequest(publishSpy, i + 1).request.body);
      }

      // Every delivery is the first real one; none of them failed.
      expect(attempts).toEqual(Array.from({ length: 60 }, () => 1));
      expect(parse<PublishedBody>(body).deliveryCount).toBe(0);
      expect(parse<PublishedBody>(body).republishCount).toBe(60);
    });

    it('still carries genuine failed deliveries across a timeoutSeconds republish', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
      const first = publishedRequest(publishSpy);

      const attempts: number[] = [];
      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async (_message, meta) => {
        attempts.push(meta.attempt);
        return { timeoutSeconds: 0 };
      });

      // QStash redelivered this message twice before it succeeded.
      await httpHandler(deliveryRequest(String(first.request.body), { 'upstash-retried': '2' }));
      const second = publishedRequest(publishSpy, 1);
      expect(attempts).toEqual([3]);
      // The two hard failures persist; the soft republish adds nothing.
      expect(second.body.deliveryCount).toBe(2);

      await httpHandler(deliveryRequest(String(second.request.body)));
      expect(attempts).toEqual([3, 3]);
      expect(publishedRequest(publishSpy, 2).body.deliveryCount).toBe(2);
    });

    it('counts a spec 9 message delayed republish as an attempt, not a handoff', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, {
        runId: 'wrun_1',
        runSpecVersion: 9,
      } as unknown as QueuePayload);
      const seen: { attempt: number; deliveryCount: number }[] = [];
      const answers = [{ timeoutSeconds: 0 }, { timeoutSeconds: 3 }, undefined];
      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async (_message, meta) => {
        seen.push({ attempt: meta.attempt, deliveryCount: meta.deliveryCount });
        return answers[seen.length - 1];
      });
      for (let i = 0; i < 3; i++) {
        await httpHandler(deliveryRequest(String(publishedRequest(publishSpy, i).request.body)));
      }
      expect(seen).toEqual([
        { attempt: 1, deliveryCount: 1 },
        { attempt: 1, deliveryCount: 2 },
        { attempt: 2, deliveryCount: 3 },
      ]);
    });

    it('counts every delivery and keeps createdAt and caller headers across republishes', async () => {
      const { queue, publishSpy } = makeQueue();
      const before = Date.now();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload, {
        headers: { 'x-trace': 't1' },
      });
      const metas: HandlerMeta[] = [];
      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async (_message, meta) => {
        metas.push(meta);
        return { timeoutSeconds: 0 };
      });

      await httpHandler(
        deliveryRequest(String(publishedRequest(publishSpy).request.body), {
          'upstash-retried': '1',
        }),
      );
      await httpHandler(deliveryRequest(String(publishedRequest(publishSpy, 1).request.body)));

      // Two deliveries of the first publish, then one of the republish.
      expect(metas.map((m) => [m.attempt, m.deliveryCount])).toEqual([
        [2, 2],
        [2, 3],
      ]);
      const createdAt = metas[0]!.createdAt!.getTime();
      expect(createdAt).toBeGreaterThanOrEqual(before);
      expect(metas[1]!.createdAt!.getTime()).toBe(createdAt);
      expect(metas[0]!.invocationStartedAt).toBeGreaterThanOrEqual(createdAt);
      expect(publishedRequest(publishSpy, 1).request.headers).toMatchObject({ 'x-trace': 't1' });
    });

    it('fails the delivery once a message exceeds the soft-republish safety limit', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
      const { request, body } = publishedRequest(publishSpy);

      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async () => ({
        timeoutSeconds: 0,
      }));

      // A message already at the ceiling must not be republished again.
      const atLimit = stringify({ ...body, republishCount: 256 });
      const response = await httpHandler(deliveryRequest(atLimit));

      expect(response.status).toBe(500);
      // Only the original queue() publish; no further soft republish.
      expect(publishSpy).toHaveBeenCalledTimes(1);
      expect(String(request.body)).toBeTruthy();
    });

    it('does not republish when the handler returns void', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
      const { request } = publishedRequest(publishSpy);

      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async () => undefined);
      const response = await httpHandler(deliveryRequest(String(request.body)));

      expect(response.status).toBe(200);
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });

    it('returns 500 when the handler throws so QStash retries the delivery', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
      const { request } = publishedRequest(publishSpy);

      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async () => {
        throw new Error('storage unavailable');
      });
      const response = await httpHandler(deliveryRequest(String(request.body)));

      expect(response.status).toBe(500);
      expect(publishSpy).toHaveBeenCalledTimes(1);
    });

    it('returns 500 when the republish fails so the delivery is retried', async () => {
      const { queue, publishSpy } = makeQueue();
      await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
      const { request } = publishedRequest(publishSpy);

      publishSpy.mockRejectedValueOnce(new Error('qstash unavailable'));
      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async () => ({
        timeoutSeconds: 5,
      }));
      const response = await httpHandler(deliveryRequest(String(request.body)));

      expect(response.status).toBe(500);
    });

    it('round-trips Uint8Array payloads to the handler', async () => {
      const { queue, publishSpy } = makeQueue();
      const binary = new Uint8Array([9, 8, 7]);
      await queue.queue(QUEUE_NAME, {
        runId: 'wrun_1',
        runInput: {
          input: [binary],
          deploymentId: 'dpl_1',
          workflowName: 'wf',
          specVersion: 4,
        },
      } as QueuePayload);
      const { request } = publishedRequest(publishSpy);

      let received: unknown;
      const httpHandler = queue.createQueueHandler(QUEUE_PREFIX, async (message) => {
        received = message;
      });
      await httpHandler(deliveryRequest(String(request.body)));

      const payload = received as { runInput: { input: unknown[] } };
      expect(payload.runInput.input[0]).toBeInstanceOf(Uint8Array);
      expect(Array.from(payload.runInput.input[0] as Uint8Array)).toEqual([9, 8, 7]);
    });
  });
});

describe('queueAuthMode', () => {
  it("declares 'skip' only when the handler verifies QStash signatures", () => {
    const signed = createQueue({
      client: new Client({ token: 'test-token' }),
      token: 'test-token',
      targetUrl: TARGET_URL,
      currentSigningKey: 'current',
      nextSigningKey: 'next',
    });
    expect(signed.queueAuthMode).toBe('skip');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { queue: unsigned } = makeQueue();
    expect(unsigned.queueAuthMode).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('accepts unsigned deliveries'));
    warn.mockRestore();
  });

  it('refuses to start the QStash transport without signing keys unless opted out', () => {
    expect(() =>
      createQueue({
        client: new Client({ token: 'test-token' }),
        token: 'test-token',
        targetUrl: TARGET_URL,
      }),
    ).toThrow(/dangerouslyAcceptUnsignedDeliveries/);
  });

  it("declares 'loopback' and refuses to start loopback without a key store", () => {
    expect(loopbackQueue().queueAuthMode).toBe('loopback');
    expect(() => createQueue({ queueMode: 'loopback', targetUrl: TARGET_URL })).toThrow(
      /queue auth key store/,
    );
  });

  it('refuses an unsigned delivery when signing keys are set', async () => {
    const queue = createQueue({
      client: new Client({ token: 'test-token' }),
      token: 'test-token',
      targetUrl: TARGET_URL,
      currentSigningKey: 'current',
      nextSigningKey: 'next',
    });
    const handler = vi.fn(async () => undefined);
    const response = await queue.createQueueHandler(
      QUEUE_PREFIX,
      handler,
    )(deliveryRequest(stringify({ queueName: QUEUE_NAME, payload: {}, messageId: 'wmsg_1' })));
    expect(response.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('loopback queue', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('releases the dedup reservation when delivery permanently fails', async () => {
    // The pump mirrors QStash dedup with an in-process Set. If it gives up on a
    // message without releasing the key, core's next re-enqueue of that same
    // step is silently swallowed and the run wedges forever. world-redis
    // releases its reservation on final drop for exactly this reason.
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new Error('connection refused'));
    vi.stubGlobal('fetch', fetchMock);
    // Keep the expected permanent-failure log out of the test output.
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const queue = loopbackQueue();

    await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload, {
      idempotencyKey: 'step-abc',
    });
    // Drain the pump's 5 attempts and their 1s linear backoffs.
    await vi.advanceTimersByTimeAsync(10_000);
    const afterFirst = fetchMock.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);

    // Core re-enqueues the same step on the next replay. It must not be dropped.
    await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload, {
      idempotencyKey: 'step-abc',
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fetchMock.mock.calls.length).toBeGreaterThan(afterFirst);
  });

  it('delivers a batch through the pump and collapses a duplicate key', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response('OK', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const results = await loopbackQueue().queueBatch!(QUEUE_NAME, [
      { message: { runId: 'wrun_1' } as QueuePayload, opts: { idempotencyKey: 'same' } },
      { message: { runId: 'wrun_2' } as QueuePayload, opts: { idempotencyKey: 'same' } },
      { message: { runId: 'wrun_3' } as QueuePayload },
    ]);
    await vi.advanceTimersByTimeAsync(100);

    expect(results.map((result) => result.error)).toEqual([undefined, undefined, undefined]);
    const delivered = fetchMock.mock.calls.map(([, init]) => parse<{ runId: string }>(init.body));
    expect(delivered.map((body) => body.runId).sort()).toEqual(['wrun_1', 'wrun_3']);
  });

  it('still collapses a duplicate enqueue while the delivery is in flight', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response('OK', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const queue = loopbackQueue();

    await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload, {
      idempotencyKey: 'step-abc',
    });
    await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload, {
      idempotencyKey: 'step-abc',
    });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('attaches the queue auth key to every loopback delivery', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response('OK', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await loopbackQueue().queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
    await vi.advanceTimersByTimeAsync(10);

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get(QUEUE_AUTH_HEADER)).toBe('key-1');
  });

  it('retries a refused delivery once with a key another process wrote', async () => {
    vi.useFakeTimers();
    const { store, state } = keyStore('stale');
    state.stored = 'fresh';
    const refusal = () =>
      new Response('refused', { status: 401, headers: { [QUEUE_AUTH_REFUSED_HEADER]: '1' } });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(refusal())
      .mockResolvedValueOnce(new Response('OK', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await loopbackQueue(store).queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload);
    await vi.advanceTimersByTimeAsync(10);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const sent = fetchMock.mock.calls.map(([, init]) =>
      new Headers((init as RequestInit).headers).get(QUEUE_AUTH_HEADER),
    );
    expect(sent).toEqual(['stale', 'fresh']);
  });

  it('delivers in the world-local wire format and keeps counters across a republish', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response('OK', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const queue = loopbackQueue();

    await queue.queue(QUEUE_NAME, { runId: 'wrun_1' } as QueuePayload, {
      headers: { 'x-caller': 'kept' },
    });
    await vi.advanceTimersByTimeAsync(10);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sent = new Headers(init.headers);
    expect(parse(String(init.body))).toEqual({ runId: 'wrun_1' });
    expect(sent.get('x-vqs-queue-name')).toBe(QUEUE_NAME);
    expect(sent.get('x-vqs-message-attempt')).toBe('1');
    expect(sent.get('x-caller')).toBe('kept');

    // The handler answers with a soft retry: the redelivery is not a failure.
    const metas: HandlerMeta[] = [];
    const handle = queue.createQueueHandler(QUEUE_PREFIX, async (_message, meta) => {
      metas.push(meta);
      return { timeoutSeconds: 0 };
    });
    const response = await handle(new Request(url, init));
    expect(response.status).toBe(200);
    expect(metas[0]).toMatchObject({ attempt: 1, deliveryCount: 1, queueName: QUEUE_NAME });

    await vi.advanceTimersByTimeAsync(10);
    const redelivered = new Headers((fetchMock.mock.calls[1][1] as RequestInit).headers);
    expect(redelivered.get('x-vqs-message-attempt')).toBe('1');
    expect(redelivered.get('x-vqs-message-delivery-count')).toBe('2');
    expect(redelivered.get('x-caller')).toBe('kept');
  });

  it('fails a loopback delivery with malformed counters instead of guessing', async () => {
    const handler = vi.fn(async () => undefined);
    const response = await loopbackQueue().createQueueHandler(
      QUEUE_PREFIX,
      handler,
    )(
      deliveryRequest('{}', {
        'x-vqs-queue-name': QUEUE_NAME,
        'x-vqs-message-id': 'msg_1',
        'x-vqs-message-attempt': 'zero',
        'x-vqs-message-delivery-count': '1',
      }),
    );
    expect(response.status).toBe(500);
    expect(handler).not.toHaveBeenCalled();
  });
});
