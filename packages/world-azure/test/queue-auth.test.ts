import type { ServiceBusClient } from '@azure/service-bus';
import {
  clearQueueAuthKeySources,
  generateQueueAuthKey,
  QUEUE_AUTH_HEADER,
  QUEUE_AUTH_REFUSED_HEADER,
  verifyQueueAuthKey,
} from '@workflow/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueue } from '../src/queue.js';

interface SentMessage {
  applicationProperties?: Record<string, unknown>;
}

function fakeServiceBus(sent: SentMessage[]): ServiceBusClient {
  const client = {
    createSender: () => ({
      sendMessages: async (message: SentMessage) => {
        sent.push(message);
      },
      close: async () => {},
    }),
  };
  return client as unknown as ServiceBusClient;
}

function makeProduction(queueAuthKey?: string) {
  const sent: SentMessage[] = [];
  const queue = createQueue({
    client: fakeServiceBus(sent),
    queueName: 'q',
    deploymentId: 'd',
    queueAuthKey,
  });
  return { queue, sent };
}

describe('production queue delivery authentication', () => {
  beforeEach(() => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('WORKFLOW_QUEUE_AUTH_KEY', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    clearQueueAuthKeySources();
  });

  it('refuses to start without a shared key', () => {
    expect(() => makeProduction()).toThrow(/WORKFLOW_QUEUE_AUTH_KEY/);
  });

  it('refuses a malformed key', () => {
    expect(() => makeProduction('short')).toThrow(/32-byte key/);
  });

  it('declares loopback and sends the key as an application property', async () => {
    const key = generateQueueAuthKey();
    const { queue, sent } = makeProduction(key);
    expect(queue.queueAuthMode).toBe('loopback');
    await queue.queue('__wkf_workflow_a' as never, { runId: 'wrun_1' } as never);
    expect(sent[0]?.applicationProperties?.[QUEUE_AUTH_HEADER]).toBe(key);
    await queue.close();
  });

  it('reads the key from the environment', async () => {
    const key = generateQueueAuthKey();
    vi.stubEnv('WORKFLOW_QUEUE_AUTH_KEY', key);
    const { queue, sent } = makeProduction();
    await queue.queue('__wkf_workflow_a' as never, { runId: 'wrun_1' } as never);
    expect(sent[0]?.applicationProperties?.[QUEUE_AUTH_HEADER]).toBe(key);
    await queue.close();
  });

  it('makes the runtime check accept only the shared key', async () => {
    const key = generateQueueAuthKey();
    const { queue } = makeProduction(key);
    expect(await verifyQueueAuthKey(key)).toBe(true);
    expect(await verifyQueueAuthKey(generateQueueAuthKey())).toBe(false);
    expect(await verifyQueueAuthKey(null)).toBe(false);
    await queue.close();
  });

  it('refuses a delivery without the key and runs the handler with it', async () => {
    const key = generateQueueAuthKey();
    const { queue } = makeProduction(key);
    const handler = vi.fn(async () => undefined);
    const route = queue.createQueueHandler('__wkf_workflow_', handler);
    const url = 'https://app.example/queue/__wkf_workflow_a';

    const refused = await route(new Request(url, { method: 'POST', body: '{}' }));
    expect(refused.status).toBe(401);
    expect(refused.headers.get(QUEUE_AUTH_REFUSED_HEADER)).toBe('1');
    expect(handler).not.toHaveBeenCalled();

    const accepted = await route(
      new Request(url, { method: 'POST', body: '{}', headers: { [QUEUE_AUTH_HEADER]: key } }),
    );
    expect(accepted.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await queue.close();
  });
});
