/**
 * Adversarial audit of the BullMQ queue/worker surface (v5 rewrite).
 * Attacks: suspension attempt accounting, messageId stability across
 * crash redelivery, delaySeconds fidelity, retired step queue residue,
 * blocking-connection hygiene.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { RedisContainer } from '@testcontainers/redis';
import type { QueuePayload, ValidQueueName } from '@workflow/world';
import { Queue as BullQueue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createQueue } from '../src/queue.js';

interface Delivery {
  queueName: string;
  messageId: string;
  attempt: number;
  at: number;
}

type Responder = (d: Delivery, res: http.ServerResponse) => void;

const FLOW_PATH = '/.well-known/workflow/v1/flow';

describe('BullMQ queue audit', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<RedisContainer['start']>>;
  let redisUrl: string;
  let server: http.Server;
  let baseUrl: string;
  const deliveries: Delivery[] = [];
  let responder: Responder = (_d, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  };
  const heldResponses: http.ServerResponse[] = [];

  beforeAll(async () => {
    container = await new RedisContainer('redis:7-alpine').start();
    redisUrl = container.getConnectionUrl();

    server = http.createServer((req, res) => {
      if (!req.url?.startsWith(FLOW_PATH)) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const d: Delivery = {
          queueName: String(req.headers['x-vqs-queue-name']),
          messageId: String(req.headers['x-vqs-message-id']),
          attempt: Number(req.headers['x-vqs-message-attempt']),
          at: Date.now(),
        };
        deliveries.push(d);
        responder(d, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    for (const res of heldResponses) res.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (container) await container.stop();
  });

  function makeWorld(jobPrefix: string, extra: Record<string, unknown> = {}) {
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const world = createQueue(redis, { redis: redisUrl, jobPrefix, baseUrl, ...extra });
    return { redis, world };
  }

  const payload = { runId: 'wrun_audit' } as unknown as QueuePayload;
  const wf = (s: string) => `__wkf_workflow_${s}` as ValidQueueName;
  const since = () => deliveries.length;
  const newSince = (n: number) => deliveries.slice(n);

  test('suspension via 503 keeps attempts flat and messageId stable', async () => {
    const mark = since();
    const seen = new Map<string, number>();
    responder = (d, res) => {
      const n = (seen.get(d.messageId) ?? 0) + 1;
      seen.set(d.messageId, n);
      if (n < 3) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ timeoutSeconds: 0.3 }));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }
    };
    const { redis, world } = makeWorld('aud_suspend_');
    try {
      await world.start();
      const { messageId } = await world.queue(wf('wrun_s1'), payload);
      const deadline = Date.now() + 15_000;
      while (newSince(mark).length < 3 && Date.now() < deadline) await sleep(100);
      const got = newSince(mark);
      expect(got.length).toBe(3);
      for (const d of got) {
        expect(d.messageId).toBe(messageId);
        expect(d.attempt).toBe(1); // flat across both suspensions
      }
      // deliveries 2 and 3 must be delayed by ~300ms each, not immediate retries
      expect(got[1].at - got[0].at).toBeGreaterThanOrEqual(250);
      expect(got[2].at - got[1].at).toBeGreaterThanOrEqual(250);
    } finally {
      await world.close();
      redis.disconnect();
    }
  }, 30_000);

  test('suspension batch: waits (delaySeconds) and steps dispatch as independent attempt-1 jobs', async () => {
    const mark = since();
    responder = (_d, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    };
    const { redis, world } = makeWorld('aud_batch_');
    try {
      await world.start();
      // simulate one suspension dispatching 2 steps + 2 waits in parallel
      const ids = await Promise.all([
        world.queue(wf('wrun_b1'), payload),
        world.queue(wf('wrun_b1'), payload),
        world.queue(wf('wrun_b1'), payload, { delaySeconds: 0.2 }),
        world.queue(wf('wrun_b1'), payload, { delaySeconds: 0.2 }),
      ]);
      const deadline = Date.now() + 15_000;
      while (newSince(mark).length < 4 && Date.now() < deadline) await sleep(100);
      const got = newSince(mark);
      expect(got.length).toBe(4);
      expect(new Set(got.map((d) => d.messageId)).size).toBe(4);
      expect(new Set(ids.map((i) => i.messageId)).size).toBe(4);
      for (const d of got) expect(d.attempt).toBe(1);
    } finally {
      await world.close();
      redis.disconnect();
    }
  }, 30_000);

  test('queueBatch adds valid messages in one transaction and reports a bad entry', async () => {
    const mark = since();
    responder = (_d, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    };
    const { redis, world } = makeWorld('aud_qbatch_');
    try {
      await world.start();
      const results = await world.queueBatch?.(wf('wrun_qb'), [
        { message: payload, opts: { idempotencyKey: 'qb-a' } },
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a malformed entry on purpose
        { message: { nope: true } as unknown as QueuePayload },
        { message: payload, opts: { idempotencyKey: 'qb-b' } },
      ]);
      expect(results).toHaveLength(3);
      expect(results?.[1]).toEqual({
        messageId: null,
        error: 'Invalid queue payload',
        retryable: false,
      });
      const ids = [results?.[0]?.messageId, results?.[2]?.messageId];
      const deadline = Date.now() + 15_000;
      while (newSince(mark).length < 2 && Date.now() < deadline) await sleep(100);
      await sleep(300);
      expect(
        newSince(mark)
          .map((d) => d.messageId)
          .sort(),
      ).toEqual([...ids].sort());
    } finally {
      await world.close();
      redis.disconnect();
    }
  }, 30_000);

  test('worker crash (lost lock) redelivers with the SAME messageId', async () => {
    const mark = since();
    let first: Delivery | undefined;
    responder = (d, res) => {
      if (!first) {
        first = d;
        heldResponses.push(res); // simulate crash: never respond
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }
    };
    const { redis, world } = makeWorld('aud_crash_', {
      stalledInterval: 500,
      maxStalledCount: 2,
    });
    const probe = new Redis(redisUrl, { maxRetriesPerRequest: null });
    try {
      await world.start();
      const { messageId } = await world.queue(wf('wrun_c1'), payload);
      const deadline1 = Date.now() + 10_000;
      while (!first && Date.now() < deadline1) await sleep(50);
      expect(first?.messageId).toBe(messageId);

      // "crash" the worker: drop its lock so the stalled checker reclaims the job
      const lockKey = `bull:aud_crash_flows:${messageId}:lock`;
      expect(await probe.del(lockKey)).toBe(1);

      const deadline2 = Date.now() + 15_000;
      while (newSince(mark).length < 2 && Date.now() < deadline2) await sleep(100);
      const got = newSince(mark);
      expect(got.length).toBeGreaterThanOrEqual(2);
      expect(got[1].messageId).toBe(messageId); // stable across redelivery
      // record actual attempt semantics on stalled redelivery
      console.log(
        'crash redelivery attempts:',
        got.map((d) => d.attempt),
      );
    } finally {
      for (const res of heldResponses.splice(0)) res.destroy();
      await world.close();
      redis.disconnect();
      probe.disconnect();
    }
  }, 40_000);

  test('delaySeconds: 0 wait is not starved behind a backlog', async () => {
    const mark = since();
    responder = (_d, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      }, 50);
    };
    const { redis, world } = makeWorld('aud_zero_', { queueConcurrency: 2 });
    try {
      // backlog of 20 BEFORE worker starts, then the 0-delay wait
      for (let i = 0; i < 20; i++) await world.queue(wf(`wrun_z${i}`), payload);
      const { messageId } = await world.queue(wf('wrun_zwait'), payload, { delaySeconds: 0 });
      await world.start();
      const deadline = Date.now() + 20_000;
      let done = false;
      while (!done && Date.now() < deadline) {
        done = newSince(mark).some((d) => d.messageId === messageId);
        if (!done) await sleep(100);
      }
      expect(done).toBe(true);
    } finally {
      await world.close();
      redis.disconnect();
    }
  }, 40_000);

  test('long delaySeconds survives a full world restart', async () => {
    const mark = since();
    responder = (_d, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    };
    const a = makeWorld('aud_restart_');
    const enqueuedAt = Date.now();
    const { messageId } = await a.world.queue(wf('wrun_r1'), payload, { delaySeconds: 3 });
    await a.world.close(); // restart: no worker ever ran in instance A
    a.redis.disconnect();

    const b = makeWorld('aud_restart_');
    try {
      const stats = await b.world.getQueueStats();
      expect(stats.delayed).toBe(1); // parked in redis, not lost
      await b.world.start();
      const deadline = Date.now() + 20_000;
      let hit: Delivery | undefined;
      while (!hit && Date.now() < deadline) {
        hit = newSince(mark).find((d) => d.messageId === messageId);
        if (!hit) await sleep(100);
      }
      expect(hit).toBeDefined();
      expect(hit!.at - enqueuedAt).toBeGreaterThanOrEqual(2900);
      expect(hit!.attempt).toBe(1);
    } finally {
      await b.world.close();
      b.redis.disconnect();
    }
  }, 40_000);

  test('retired step queue: no step topic provisioning; v4-era step job is orphaned (documented)', async () => {
    responder = (_d, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    };
    const mark = since();
    const { redis, world } = makeWorld('aud_v4_');
    // simulate a v4-era leftover: job parked on the retired `${prefix}steps` queue
    const v4Steps = new BullQueue('aud_v4_steps', {
      connection: { url: redisUrl, maxRetriesPerRequest: null },
    });
    try {
      await v4Steps.add(
        '__wkf_step_wrun_old',
        { queueName: '__wkf_step_wrun_old', message: '{"stepId":"old"}' },
        { jobId: 'msg_v4era' },
      );
      await world.start();
      await world.queue(wf('wrun_v4live'), payload);
      const deadline = Date.now() + 10_000;
      while (newSince(mark).length < 1 && Date.now() < deadline) await sleep(100);

      // v5 world provisions exactly one queue: `${prefix}flows`
      const probe = new Redis(redisUrl, { maxRetriesPerRequest: null });
      const stepKeys = (await probe.keys('bull:aud_v4_steps:*')).filter(
        (k) => !k.includes('msg_v4era') && !k.endsWith(':id') && !k.endsWith(':meta'),
      );
      probe.disconnect();

      await sleep(1500);
      const counts = await v4Steps.getJobCounts('waiting', 'active', 'completed', 'failed');
      // the v4 job is never consumed: no worker listens on the steps queue
      expect(counts.waiting).toBe(1);
      expect(counts.completed + counts.failed + counts.active).toBe(0);
      // and it never reached the flow endpoint
      expect(newSince(mark).some((d) => d.queueName.includes('__wkf_step'))).toBe(false);
      console.log('v4 steps queue residue keys (worker-side):', stepKeys);
    } finally {
      await v4Steps.obliterate({ force: true }).catch(() => {});
      await v4Steps.close();
      await world.close();
      redis.disconnect();
    }
  }, 30_000);

  test('handler rejects foreign-prefix topics; forwards __wkf_step_* names to core', async () => {
    const { redis, world } = makeWorld('aud_handler_');
    try {
      const seen: string[] = [];
      const handler = world.createQueueHandler('__wkf_workflow_', async (_body, meta) => {
        seen.push(meta.queueName);
        return undefined;
      });
      const mk = (name: string) =>
        new Request(`${baseUrl}${FLOW_PATH}`, {
          method: 'POST',
          headers: {
            'x-vqs-queue-name': name,
            'x-vqs-message-id': 'msg_x',
            'x-vqs-message-attempt': '1',
          },
          body: '{}',
        });
      // a v4-era step topic does NOT match the workflow prefix: rejected with 400
      const r1 = await handler(mk('__wkf_step_wrun_old'));
      expect(r1.status).toBe(400);
      const r2 = await handler(mk('__wkf_workflow_wrun_new'));
      expect(r2.status).toBe(200);
      expect(seen).toEqual(['__wkf_workflow_wrun_new']);
    } finally {
      await world.close();
      redis.disconnect();
    }
  }, 20_000);

  test('hygiene: autopipelining and keyPrefix are stripped from BullMQ connections', async () => {
    const mark = since();
    responder = (_d, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    };
    // storage-style client: autopipelining ON, keyPrefix set — both fatal for BullMQ
    const redis = new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      enableAutoPipelining: true,
      keyPrefix: 'app:',
    });
    const world = createQueue(redis, { redis: redisUrl, jobPrefix: 'aud_hyg_', baseUrl });
    try {
      await world.start();
      const { messageId } = await world.queue(wf('wrun_h1'), payload);
      const deadline = Date.now() + 10_000;
      let hit = false;
      while (!hit && Date.now() < deadline) {
        hit = newSince(mark).some((d) => d.messageId === messageId);
        if (!hit) await sleep(100);
      }
      expect(hit).toBe(true);
      // keys landed under bull:, not app:bull: (keyPrefix stripped)
      const probe = new Redis(redisUrl, { maxRetriesPerRequest: null });
      expect((await probe.keys('bull:aud_hyg_flows:*')).length).toBeGreaterThan(0);
      expect((await probe.keys('app:bull:*')).length).toBe(0);
      probe.disconnect();
    } finally {
      await world.close();
      redis.disconnect();
    }
  }, 30_000);
});
