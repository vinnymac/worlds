import { createServer, type Server } from 'node:http';
import { type AddressInfo, connect, createServer as createNetServer, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { RedisContainer } from '@testcontainers/redis';
import type { QueuePayload, ValidQueueName } from '@workflow/world';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it, test, vi } from 'vitest';
import { createQueue } from '../src/queue.js';
import { stringifyWithUint8Array } from '../src/util.js';

interface ReceivedMessage {
  body: QueuePayload;
  attempt: number;
  deliveryCount?: number;
  messageId: string;
  start: number;
  end: number;
}

describe('Queue (Redis integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<RedisContainer['start']>>;
  let redis: Redis;
  let server: Server;
  let baseUrl: string;

  const received: ReceivedMessage[] = [];
  /** Per-test response override: return a status to short-circuit. */
  let respond: (
    attempt: number,
  ) =>
    | { status: number; body?: string }
    | undefined
    | Promise<{ status: number; body?: string } | undefined> = () => undefined;
  /** How long the handler takes per delivery. */
  let holdMs = 0;

  const queues: ReturnType<typeof createQueue>[] = [];
  let prefixCounter = 0;

  function makeQueue(overrides?: { queueConcurrency?: number }) {
    prefixCounter += 1;
    const q = createQueue(redis, {
      redis: '',
      jobPrefix: `qtest${prefixCounter}_${Date.now()}_`,
      queueConcurrency: overrides?.queueConcurrency ?? 2,
      baseUrl,
      backoffType: 'fixed',
      backoffDelayMs: 200,
      maxAttempts: 5,
    });
    queues.push(q);
    return q;
  }

  /** Reuse the same job prefix as another queue (simulates a restarted process). */
  function makeQueueSharingPrefix(other: { jobPrefix: string }) {
    const q = createQueue(redis, {
      redis: '',
      jobPrefix: other.jobPrefix,
      queueConcurrency: 2,
      baseUrl,
      backoffType: 'fixed',
      backoffDelayMs: 200,
      maxAttempts: 5,
    });
    queues.push(q);
    return q;
  }

  beforeAll(async () => {
    container = await new RedisContainer('redis:8-alpine').start();
    redis = new Redis(container.getConnectionUrl());

    // The HTTP server routes requests through a real createQueueHandler so
    // both transport directions (worker serialize -> handler revive) are
    // exercised end to end.
    server = createServer((req, res) => {
      let data = '';
      req.on('data', (chunk: Buffer) => {
        data += chunk.toString();
      });
      req.on('end', () => {
        void (async () => {
          const attempt = Number.parseInt(String(req.headers['x-vqs-message-attempt']), 10);
          const override = await respond(attempt);
          if (override) {
            res.statusCode = override.status;
            res.setHeader('content-type', 'application/json');
            res.end(override.body ?? '{}');
            return;
          }

          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (typeof value === 'string') headers.set(key, value);
          }
          const handlerQueue = queues.at(-1);
          if (!handlerQueue) {
            res.statusCode = 500;
            res.end('{}');
            return;
          }
          const handler = handlerQueue.createQueueHandler('__wkf_workflow_', async (body, meta) => {
            const start = Date.now();
            if (holdMs > 0) await sleep(holdMs);
            received.push({
              body: body as QueuePayload,
              attempt: meta.attempt,
              deliveryCount: meta.deliveryCount,
              messageId: meta.messageId,
              start,
              end: Date.now(),
            });
          });
          const response = await handler(
            new Request(`http://127.0.0.1${req.url}`, { method: 'POST', headers, body: data }),
          );
          res.statusCode = response.status;
          res.setHeader('content-type', 'application/json');
          res.end(await response.text());
        })();
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterEach(async () => {
    await Promise.all(queues.map((q) => q.stop()));
    queues.length = 0;
    received.length = 0;
    respond = () => undefined;
    holdMs = 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await redis.quit();
    await container.stop();
  });

  const queueName = '__wkf_workflow_test' as ValidQueueName;
  const payload: QueuePayload = { runId: 'wrun_queue_test' };

  it('delivers an immediate message and round-trips Uint8Array payloads', async () => {
    const q = makeQueue();
    await q.start();

    const input = new Uint8Array([1, 2, 3, 250]);
    await q.queue(queueName, {
      runId: 'wrun_binary',
      runInput: {
        input,
        deploymentId: 'redis',
        workflowName: 'wf',
        specVersion: 3,
      },
    });

    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000 });
    const message = received[0].body;
    if (!('runInput' in message) || !message.runInput) {
      throw new Error('expected a workflow payload with runInput');
    }
    expect(message.runInput.input).toBeInstanceOf(Uint8Array);
    expect(Array.from(message.runInput.input as Uint8Array)).toEqual([1, 2, 3, 250]);
  }, 30_000);

  it('parks delaySeconds messages durably and delivers them after a restart', async () => {
    const jobPrefix = `qtestdurable_${Date.now()}_`;
    const producer = createQueue(redis, {
      redis: '',
      jobPrefix,
      baseUrl,
    });
    queues.push(producer);

    // Enqueue with a delay but NEVER start this instance; the message must
    // be durable in Redis, not held by an in-process timer.
    await producer.queue(queueName, payload, { delaySeconds: 1 });
    const delayed = await redis.zcard(`${jobPrefix}flows:delayed`);
    expect(delayed).toBe(1);
    expect(received).toHaveLength(0);

    // A fresh instance (a "restarted process") picks it up.
    const consumer = makeQueueSharingPrefix({ jobPrefix });
    await consumer.start();

    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000 });
    expect(await redis.zcard(`${jobPrefix}flows:delayed`)).toBe(0);
  }, 30_000);

  it('defers 503 { timeoutSeconds } responses via the delayed set without consuming attempts', async () => {
    let calls = 0;
    respond = () => {
      calls += 1;
      if (calls === 1) {
        return { status: 503, body: JSON.stringify({ timeoutSeconds: 1 }) };
      }
      return undefined;
    };

    const q = makeQueue();
    await q.start();
    await q.queue(queueName, payload);

    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
    // Soft retry must not increment the attempt counter
    expect(received[0].attempt).toBe(1);
  }, 30_000);

  it('counts a spec 9 message delayed redelivery as an attempt, not a handoff', async () => {
    let calls = 0;
    respond = () => {
      calls += 1;
      if (calls <= 2) {
        return { status: 503, body: JSON.stringify({ timeoutSeconds: calls === 1 ? 0 : 0.2 }) };
      }
      return undefined;
    };
    const q = makeQueue();
    await q.start();
    await q.queue(queueName, {
      runId: 'wrun_counted',
      runSpecVersion: 9,
    } as QueuePayload);
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
    expect(received[0]).toMatchObject({ attempt: 2, deliveryCount: 3 });
  }, 30_000);

  it('maxConcurrency: one spec 9 run gets one orchestrator delivery at a time, steps never wait', async () => {
    holdMs = 300;
    const run = { runId: 'wrun_serial', runSpecVersion: 9 } as QueuePayload;
    const step = {
      runId: 'wrun_serial',
      stepId: 'step_1',
      runSpecVersion: 9,
    } as QueuePayload;
    const q = makeQueue({ queueConcurrency: 4 });
    await q.start();
    const orchestrator = await Promise.all([
      q.queue(queueName, run),
      q.queue(queueName, run),
      q.queue(queueName, run),
    ]);
    const stepMessage = await q.queue(queueName, step);
    await vi.waitFor(() => expect(received).toHaveLength(4), { timeout: 20_000 });
    // Time parked behind the lease is not a delivery.
    for (const delivery of received) expect(delivery.deliveryCount).toBe(1);
    const runSpans = received
      .filter((d) => orchestrator.some((o) => o.messageId === d.messageId))
      .sort((a, b) => a.start - b.start);
    expect(runSpans).toHaveLength(3);
    for (let i = 1; i < runSpans.length; i++) {
      expect(runSpans[i].start).toBeGreaterThanOrEqual(runSpans[i - 1].end);
    }
    // Woken by the release, not by the 5s backstop.
    expect(runSpans[2].start - runSpans[0].end).toBeLessThan(2_000);
    const stepSpan = received.find((d) => d.messageId === stepMessage.messageId);
    expect(stepSpan?.start).toBeLessThan(runSpans[0].end);
  }, 30_000);

  it('retries hard failures with backoff and increments attempts', async () => {
    respond = (attempt) => (attempt < 3 ? { status: 500, body: '{}' } : undefined);

    const q = makeQueue();
    await q.start();
    await q.queue(queueName, payload);

    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
    expect(received[0].attempt).toBe(3);
  }, 30_000);

  it('publishes a batch in input order and reports a bad entry without throwing', async () => {
    const q = makeQueue();
    await q.start();
    const evalSpy = vi.spyOn(redis, 'eval');
    try {
      const results = await q.queueBatch?.(queueName, [
        { message: { runId: 'wrun_batch_a' }, opts: { idempotencyKey: 'batch-a' } },
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a malformed entry on purpose
        { message: { nope: true } as unknown as QueuePayload },
        { message: { runId: 'wrun_batch_a' }, opts: { idempotencyKey: 'batch-a' } },
        { message: { runId: 'wrun_batch_b' } },
      ]);
      expect(evalSpy).not.toHaveBeenCalled();
      expect(results).toHaveLength(4);
      expect(results?.[0]?.error).toBeUndefined();
      expect(results?.[0]?.messageId).toMatch(/^msg_/);
      expect(results?.[1]).toEqual({
        messageId: null,
        error: 'Invalid queue payload',
        retryable: false,
      });
      expect(results?.[3]?.error).toBeUndefined();
    } finally {
      evalSpy.mockRestore();
    }
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 10_000 });
    await new Promise((resolve) => global.setTimeout(resolve, 500));
    expect(received.map((r) => r.body.runId).sort()).toEqual(['wrun_batch_a', 'wrun_batch_b']);
  }, 30_000);

  it('deduplicates by idempotency key and releases the key after success', async () => {
    const q = makeQueue();
    await q.start();

    await q.queue(queueName, payload, { idempotencyKey: 'step-abc' });
    await q.queue(queueName, payload, { idempotencyKey: 'step-abc' });

    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 10_000 });
    // Give the duplicate a moment to (incorrectly) arrive if dedup failed
    await new Promise((resolve) => global.setTimeout(resolve, 500));
    expect(received).toHaveLength(1);

    // After successful completion the reservation is released, so the same
    // key can be enqueued again.
    await vi.waitFor(
      async () => {
        await q.queue(queueName, payload, { idempotencyKey: 'step-abc' });
        expect(received.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 10_000 },
    );
  }, 30_000);

  it('reclaims messages stranded in a dead worker processing list', async () => {
    const jobPrefix = `qtestreclaim_${Date.now()}_`;

    // Simulate a worker that crashed between BLMOVE and dispatch: the
    // envelope sits in its processing list and its owner heartbeat is gone.
    const envelope = {
      messageId: 'msg_dead',
      queueName,
      attempt: 1,
      message: payload,
    };
    await redis.lpush(
      `${jobPrefix}flows:processing:dead-host-1-abc`,
      stringifyWithUint8Array(envelope),
    );

    const q = makeQueueSharingPrefix({ jobPrefix });
    await q.start();

    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
    expect(await redis.llen(`${jobPrefix}flows:processing:dead-host-1-abc`)).toBe(0);
  }, 30_000);

  it('stop() returns while its Redis connections are reconnecting', async () => {
    // ioredis leaves a command pending forever when disconnect() lands during
    // a reconnect, so stop() must not wait on the commands themselves.
    const target = new URL(container.getConnectionUrl());
    const sockets = new Set<Socket>();
    const proxy = createNetServer((client) => {
      const upstream = connect(Number(target.port), target.hostname);
      for (const [a, b] of [
        [client, upstream],
        [upstream, client],
      ] as const) {
        sockets.add(a);
        a.pipe(b);
        a.on('error', () => b.destroy());
        a.on('close', () => b.destroy());
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const viaProxy = new Redis((proxy.address() as AddressInfo).port, '127.0.0.1');
    viaProxy.on('error', () => {});
    const q = createQueue(viaProxy, {
      redis: '',
      jobPrefix: `qtestdown_${Date.now()}_`,
      queueConcurrency: 2,
      baseUrl,
    });
    try {
      await q.start();
      await vi.waitFor(() => expect(sockets.size).toBeGreaterThanOrEqual(6), { timeout: 10_000 });
      await new Promise<void>((resolve) => {
        proxy.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
      await sleep(300);
      const outcome = await Promise.race([
        q.stop().then(() => 'stopped'),
        sleep(3_000).then(() => 'still stopping'),
      ]);
      expect(outcome).toBe('stopped');
    } finally {
      viaProxy.disconnect();
    }
  }, 30_000);

  it('does not park a message a reclaim already settled elsewhere', async () => {
    const jobPrefix = `qtestparkfence_${Date.now()}_`;
    const listKey = `${jobPrefix}flows`;
    // Another delivery holds the run lease, so this message must park.
    await redis.set(`${listKey}:orchestrator:wrun_parkfence`, 'msg_other', 'PX', 60_000);
    let staleResult: unknown;
    const duplicate = redis.duplicate.bind(redis);
    const spy = vi.spyOn(redis, 'duplicate').mockImplementation((override) => {
      const client = duplicate(override);
      return new Proxy(client, {
        get(target, prop, receiver) {
          if (prop !== 'eval') return Reflect.get(target, prop, receiver);
          return async (script: string, numKeys: number, ...args: string[]) => {
            if (numKeys !== 4 || !script.includes('SADD') || staleResult !== undefined) {
              return target.eval(script, numKeys, ...args);
            }
            // The worker stalled after BLMOVE: a reclaim moved its entry on
            // and another worker delivered and acked it.
            await redis.lrem(args[2], 1, args[6]);
            staleResult = await target.eval(script, numKeys, ...args);
            return staleResult;
          };
        },
      });
    });
    try {
      const q = createQueue(redis, { redis: '', jobPrefix, queueConcurrency: 1, baseUrl });
      queues.push(q);
      await q.start();
      await q.queue(queueName, { runId: 'wrun_parkfence', runSpecVersion: 9 } as QueuePayload);
      await vi.waitFor(() => expect(staleResult).toBe(0), { timeout: 10_000 });
    } finally {
      spy.mockRestore();
    }
    expect(await redis.zcard(`${listKey}:delayed`)).toBe(0);
    expect(await redis.scard(`${listKey}:orchestrator:wrun_parkfence:parked`)).toBe(0);
    expect(received).toHaveLength(0);
  }, 30_000);

  /**
   * Stalls worker A mid-dispatch, expires its owner key, and lets worker B
   * reclaim and hold the redelivery, then settles A with `staleResult`.
   */
  async function reclaimWhileStalled(staleResult: { status: number; body?: string }) {
    const jobPrefix = `qtestfence_${Date.now()}_`;
    const settlers: ((result: { status: number; body?: string }) => void)[] = [];
    respond = () => new Promise((resolve) => settlers.push(resolve));
    const config = { redis: '', jobPrefix, queueConcurrency: 1, baseUrl };
    // A huge TTL means A only writes its owner key at the top of each loop.
    const a = createQueue(redis, { ...config, heartbeatTtlMs: 3_000_000 });
    queues.push(a);
    await a.start();
    await a.queue(queueName, payload, { idempotencyKey: 'fenced' });
    await vi.waitFor(() => expect(settlers).toHaveLength(1), { timeout: 10_000 });

    const owners = await redis.keys(`${jobPrefix}flows:processing:*:owner`);
    expect(owners).toHaveLength(1);
    const ownerKey = owners[0];
    await redis.del(ownerKey);

    const b = createQueue(redis, config);
    queues.push(b);
    await b.start();
    await vi.waitFor(() => expect(settlers).toHaveLength(2), { timeout: 10_000 });

    settlers[0](staleResult);
    // A rewrites its owner key only after the settle call returns.
    await vi.waitFor(async () => expect(await redis.exists(ownerKey)).toBe(1), { timeout: 10_000 });
    return { jobPrefix, settlers, settleRedelivery: settlers[1] };
  }

  it('ignores a stale ack after its message was reclaimed', async () => {
    const { jobPrefix, settlers, settleRedelivery } = await reclaimWhileStalled({
      status: 200,
      body: '{}',
    });
    const reservation = `${jobPrefix}flows:idempotent:fenced`;
    // The redelivery still runs, so the key stays reserved and dedups.
    expect(await redis.exists(reservation)).toBe(1);
    await queues[0].queue(queueName, payload, { idempotencyKey: 'fenced' });
    await new Promise((resolve) => global.setTimeout(resolve, 500));
    expect(settlers).toHaveLength(2);

    settleRedelivery({ status: 200, body: '{}' });
    await vi.waitFor(async () => expect(await redis.exists(reservation)).toBe(0), {
      timeout: 10_000,
    });
  }, 30_000);

  it('ignores a stale defer after its message was reclaimed', async () => {
    const { jobPrefix, settlers, settleRedelivery } = await reclaimWhileStalled({
      status: 503,
      body: JSON.stringify({ timeoutSeconds: 60 }),
    });
    const delayed = `${jobPrefix}flows:delayed`;
    expect(await redis.zcard(delayed)).toBe(0);
    await new Promise((resolve) => global.setTimeout(resolve, 500));
    expect(settlers).toHaveLength(2);

    settleRedelivery({ status: 503, body: JSON.stringify({ timeoutSeconds: 60 }) });
    await vi.waitFor(async () => expect(await redis.zcard(delayed)).toBe(1), { timeout: 10_000 });
  }, 30_000);
});
