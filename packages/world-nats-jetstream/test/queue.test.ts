import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { getQueueAuthKey, isQueueAuthKey, QUEUE_AUTH_HEADER } from '@workflow/utils';
import type { Queue } from '@workflow/world';
import { ValidQueueName } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it, test, vi } from 'vitest';
import { createWorld } from '../src/index.js';

// `Queue['queue']` takes the discriminated union of real task payloads. This
// suite exercises JetStream delivery headers rather than any payload shape, so
// the body is deliberately arbitrary.
const asQueueMessage = (message: unknown) => message as Parameters<Queue['queue']>[1];

describe('Queue (NATS JetStream integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedTestContainer;
  let world: ReturnType<typeof createWorld>;
  let server: Server;

  const received: {
    attempt: number;
    queueName: string;
    authenticated: boolean;
    deliveryCount: number;
  }[] = [];

  beforeAll(async () => {
    container = await new GenericContainer('nats:2.15-alpine')
      .withExposedPorts(4222)
      .withCommand(['-js'])
      .start();

    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        received.push({
          authenticated: isQueueAuthKey(
            String(req.headers[QUEUE_AUTH_HEADER]),
            process.env.WORKFLOW_NATS_QUEUE_AUTH_KEY ?? getQueueAuthKey(),
          ),
          deliveryCount: Number(req.headers['x-vqs-delivery-count']),
          attempt: Number(req.headers['x-vqs-message-attempt']),
          queueName: String(req.headers['x-vqs-queue-name']),
        });
        // Fail the first delivery so JetStream redelivers; succeed after.
        if (received.length === 1) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'transient failure' }));
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;

    const host = container.getHost();
    const natsPort = container.getMappedPort(4222);
    world = createWorld({
      nats: `${host}:${natsPort}`,
      keyPrefix: 'qtest_',
      jobPrefix: 'qtest_',
      baseUrl: `http://localhost:${port}`,
    });
    await world.start();
  }, 120_000);

  afterAll(async () => {
    await world?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await container?.stop();
  });

  it('derives the attempt header from JetStream delivery count and redelivers after nak backoff', async () => {
    const queueName = ValidQueueName.parse('__wkf_workflow_attempt-demo');
    await world.queue(queueName, asQueueMessage({ hello: 'world' }));

    // First delivery fails (500) -> nak with 5s backoff -> redelivery.
    await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2), {
      timeout: 30_000,
      interval: 250,
    });

    expect(received[0]).toEqual({ attempt: 1, queueName, authenticated: true, deliveryCount: 1 });
    expect(received[1]).toEqual({ attempt: 2, queueName, authenticated: true, deliveryCount: 2 });
  }, 60_000);
  it('reports every batch entry in input order after a partial failure', async () => {
    const message = asQueueMessage({ runId: 'batch' });
    const results = await world.queueBatch!(ValidQueueName.parse('__wkf_workflow_batch'), [
      { message },
      { message, opts: { delaySeconds: -1 } },
      { message },
    ]);
    expect(results).toEqual([
      { messageId: expect.any(String) },
      { messageId: null, error: expect.stringContaining('Invalid queue delay'), retryable: false },
      { messageId: expect.any(String) },
    ]);
  });
});
