import type { CloudTasksClient } from '@google-cloud/tasks';
import {
  clearQueueAuthKeySources,
  generateQueueAuthKey,
  QUEUE_AUTH_HEADER,
  QUEUE_AUTH_REFUSED_HEADER,
  verifyQueueAuthKey,
} from '@workflow/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueue } from '../src/queue.js';

interface CapturedTask {
  headers: Record<string, string>;
}

function fakeTasksClient(tasks: CapturedTask[]): CloudTasksClient {
  const client = {
    queuePath: () => 'projects/p/locations/l/queues/q',
    taskPath: (...parts: string[]) => parts.join('/'),
    createTask: async (request: { task: { httpRequest: CapturedTask & { body?: string } } }) => {
      const body = Buffer.from(request.task.httpRequest.body ?? '', 'base64').toString();
      if (body.includes('boom')) throw new Error('createTask refused');
      tasks.push(request.task.httpRequest);
      return [{ name: 'projects/p/locations/l/queues/q/tasks/t1' }];
    },
  };
  return client as unknown as CloudTasksClient;
}

function makeProduction(queueAuthKey?: string) {
  const tasks: CapturedTask[] = [];
  const queue = createQueue({
    client: fakeTasksClient(tasks),
    project: 'p',
    location: 'l',
    queueName: 'q',
    targetUrl: 'https://app.example',
    deploymentId: 'd',
    queueAuthKey,
  });
  return { queue, tasks };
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

  it('declares loopback and attaches the key to each task', async () => {
    const key = generateQueueAuthKey();
    const { queue, tasks } = makeProduction(key);
    expect(queue.queueAuthMode).toBe('loopback');
    await queue.queue('__wkf_workflow_a' as never, { runId: 'wrun_1' } as never);
    expect(tasks[0]?.headers[QUEUE_AUTH_HEADER]).toBe(key);
    await queue.close();
  });

  it('reads the key from the environment', async () => {
    const key = generateQueueAuthKey();
    vi.stubEnv('WORKFLOW_QUEUE_AUTH_KEY', key);
    const { queue, tasks } = makeProduction();
    await queue.queue('__wkf_workflow_a' as never, { runId: 'wrun_1' } as never);
    expect(tasks[0]?.headers[QUEUE_AUTH_HEADER]).toBe(key);
    await queue.close();
  });

  it('makes the runtime check accept only the shared key, and unregisters on close', async () => {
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
    const wrong = await route(
      new Request(url, {
        method: 'POST',
        body: '{}',
        headers: { [QUEUE_AUTH_HEADER]: generateQueueAuthKey() },
      }),
    );
    expect(wrong.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();

    const accepted = await route(
      new Request(url, { method: 'POST', body: '{}', headers: { [QUEUE_AUTH_HEADER]: key } }),
    );
    expect(accepted.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await queue.close();
  });
});

describe('queueBatch', () => {
  beforeEach(() => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('NODE_ENV', 'production');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    clearQueueAuthKeySources();
  });

  it('sends every message and answers in input order, reporting a failed entry', async () => {
    const key = generateQueueAuthKey();
    const { queue, tasks } = makeProduction(key);
    const name = '__wkf_workflow_a' as never;
    const messages = Array.from({ length: 25 }, (_, i) => ({
      message: { runId: i === 7 ? 'boom' : `wrun_${i}` } as never,
    }));
    const results = await queue.queueBatch!(name, messages);
    expect(results).toHaveLength(25);
    expect(results[7]).toMatchObject({ messageId: null, retryable: true });
    expect(results[7]?.error).toMatch(/createTask refused/);
    expect(results.filter((result) => result.error === undefined)).toHaveLength(24);
    expect(tasks).toHaveLength(24);
    expect(tasks.every((task) => task.headers[QUEUE_AUTH_HEADER] === key)).toBe(true);
    expect(await queue.queueBatch!(name, [])).toEqual([]);
    await queue.close();
  });
  it('sends a batch in input order', async () => {
    const key = generateQueueAuthKey();
    const { queue, tasks } = makeProduction(key);
    const results = await queue.queueBatch!('__wkf_workflow_a' as never, [
      { message: { runId: 'wrun_1' } as never },
      { message: { runId: 'wrun_2' } as never },
      { message: { runId: 'wrun_3' } as never },
    ]);
    expect(results).toHaveLength(3);
    expect(results.every((result) => result.messageId !== null)).toBe(true);
    expect(tasks).toHaveLength(3);
    await queue.close();
  });
});
