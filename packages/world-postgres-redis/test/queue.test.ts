import { execSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import { Redis } from 'ioredis';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, test } from 'vitest';
import { createClient } from '../src/drizzle/index.js';
import { createQueue } from '../src/queue.js';

interface Delivery {
  kind: string;
  attempt: string;
  messageId: string;
  body: string;
}

describe('Adversarial audit (Redis queue integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let pgContainer: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let redisContainer: Awaited<ReturnType<InstanceType<typeof RedisContainer>['start']>>;
  let sql: ReturnType<typeof postgres>;
  let redis: Redis;
  let inspectRedis: Redis;
  let queue: ReturnType<typeof createQueue>;
  let server: http.Server;
  const deliveries: Delivery[] = [];

  beforeAll(async () => {
    pgContainer = await new PostgreSqlContainer('postgres:19-alpine').start();
    const dbUrl = pgContainer.getConnectionUri();
    execSync('pnpm db:push', {
      stdio: 'inherit',
      cwd: process.cwd(),
      env: { ...process.env, WORKFLOW_POSTGRES_URL: dbUrl, DATABASE_URL: dbUrl },
    });
    redisContainer = await new RedisContainer('redis:8-alpine').start();
    const redisUrl = `redis://${redisContainer.getHost()}:${redisContainer.getFirstMappedPort()}`;

    // Scripted endpoint: suspend-kind messages get one 503 {timeoutSeconds},
    // fail-kind messages one 500, then both succeed.
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const message: unknown = JSON.parse(body);
        const kind =
          message && typeof message === 'object' && 'runId' in message ? String(message.runId) : '';
        const attempt = String(req.headers['x-vqs-message-attempt'] ?? '');
        const messageId = String(req.headers['x-vqs-message-id'] ?? '');
        const priorForKind = deliveries.filter((d) => d.kind === kind).length;
        deliveries.push({ kind, attempt, messageId, body });
        res.setHeader('content-type', 'application/json');
        if (priorForKind === 0 && kind === 'suspend') {
          res.statusCode = 503;
          res.end(JSON.stringify({ timeoutSeconds: 1 }));
        } else if (priorForKind === 0 && kind === 'fail') {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'boom' }));
        } else {
          res.statusCode = 200;
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    sql = postgres(dbUrl);
    redis = new Redis(redisUrl);
    inspectRedis = new Redis(redisUrl);
    queue = createQueue(redis, createClient(sql), {
      connectionString: dbUrl,
      redis: redisUrl,
      baseUrl: `http://127.0.0.1:${port}`,
      jobPrefix: 'audit_',
      queueConcurrency: 2,
      backoffDelayMs: 100,
      backoffType: 'fixed',
    });
    await queue.start();
  }, 180_000);

  afterAll(async () => {
    await queue?.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    redis?.disconnect();
    inspectRedis?.disconnect();
    await sql?.end({ timeout: 5 });
    await redisContainer?.stop();
    await pgContainer?.stop();
  }, 60_000);

  it('suspension requeues the identical envelope via the delayed zset; failures increment the attempt', async () => {
    await queue.queue(
      '__wkf_workflow_audit',
      { runId: 'suspend' },
      {
        idempotencyKey: 'audit-suspend-1',
      },
    );
    await queue.queue(
      '__wkf_workflow_audit',
      { runId: 'fail' },
      {
        idempotencyKey: 'audit-fail-1',
      },
    );

    // Catch the suspended message parked in the delayed sorted set: the
    // member must be the original envelope verbatim, attempt untouched.
    interface ParkedEnvelope {
      attempt: number;
      queueName: string;
      message: { runId: string };
    }
    const findParkedSuspend = async (): Promise<ParkedEnvelope | null> => {
      for (let i = 0; i < 60; i++) {
        const members = await inspectRedis.zrange('audit_flows:delayed', '0', '-1');
        for (const member of members) {
          const parsed = JSON.parse(member) as ParkedEnvelope;
          if (parsed.message.runId === 'suspend') return parsed;
        }
        await delay(100);
      }
      return null;
    };
    const suspendedEnvelope = await findParkedSuspend();
    if (!suspendedEnvelope) throw new Error('suspended message never parked in the delayed zset');
    expect(suspendedEnvelope.attempt).toBe(1);
    expect(suspendedEnvelope.queueName).toBe('__wkf_workflow_audit');

    // Wait for both redeliveries.
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const suspendCount = deliveries.filter((d) => d.kind === 'suspend').length;
      const failCount = deliveries.filter((d) => d.kind === 'fail').length;
      if (suspendCount >= 2 && failCount >= 2) break;
      await delay(200);
    }

    const suspend = deliveries.filter((d) => d.kind === 'suspend');
    const fail = deliveries.filter((d) => d.kind === 'fail');
    expect(suspend.length).toBe(2);
    expect(fail.length).toBe(2);

    // Suspension is not a failure: same attempt, same message id, same body.
    expect(suspend.map((d) => d.attempt)).toEqual(['1', '1']);
    expect(suspend[1].messageId).toBe(suspend[0].messageId);
    expect(suspend[1].body).toBe(suspend[0].body);

    // A real failure is counted: attempt increments, message id stays.
    expect(fail.map((d) => d.attempt)).toEqual(['1', '2']);
    expect(fail[1].messageId).toBe(fail[0].messageId);
  }, 60_000);
});
