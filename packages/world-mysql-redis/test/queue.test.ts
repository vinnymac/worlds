import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { stringify } from '@fantasticfour/shared';
import { createQueue } from '../src/queue.js';

const NOW = 1_000_000;

const item = stringify({
  messageId: 'msg_01',
  queueName: '__wkf_workflow_test',
  attempt: 1,
  message: { runId: 'wrun_1' },
});

/** One popped item per worker, then idle; records every claim deadline. */
function mockRedis() {
  const leases: number[] = [];
  const redis = new Redis({ lazyConnect: true });
  const worker = new Redis({ lazyConnect: true });
  let popped = false;
  vi.spyOn(redis, 'eval').mockResolvedValue(0);
  vi.spyOn(redis, 'duplicate').mockReturnValue(worker);
  vi.spyOn(worker, 'brpoplpush').mockImplementation(async () => {
    if (popped) return delay(10, null);
    popped = true;
    return item;
  });
  vi.spyOn(worker, 'eval').mockImplementation(async (_script, numKeys, ...args) => {
    if (numKeys === 4) leases.push(Number(args[6]));
    return 1;
  });
  vi.spyOn(worker, 'quit').mockResolvedValue('OK');
  return { redis, leases };
}

describe('createQueue lease', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test.each([
    { config: {}, expected: 330_000 },
    { config: { httpTimeoutMs: 10_000 }, expected: 40_000 },
    { config: { visibilityTimeoutMs: 900_000 }, expected: 900_000 },
    { config: { httpTimeoutMs: 10_000, visibilityTimeoutMs: 10_000 }, expected: 10_000 },
  ])('leases popped items for $expected ms', async ({ config, expected }) => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true })),
    );
    const { redis, leases } = mockRedis();
    const queue = createQueue(redis, {
      databaseUrl: 'mysql://localhost',
      redis: 'redis://localhost',
      queueConcurrency: 1,
      ...config,
    });
    await queue.start();
    try {
      await vi.waitFor(() => expect(leases).toHaveLength(1));
      expect(leases).toEqual([NOW + expected]);
    } finally {
      await queue.close();
    }
  });

  test.each([
    { visibilityTimeoutMs: Number.NaN },
    { visibilityTimeoutMs: Number.POSITIVE_INFINITY },
    { visibilityTimeoutMs: 0 },
    { visibilityTimeoutMs: -1 },
    { visibilityTimeoutMs: 1.5 },
    // Above httpTimeoutMs, so only the integer check rejects these.
    { visibilityTimeoutMs: 300_000.5 },
    { httpTimeoutMs: 10_000, visibilityTimeoutMs: 10_000.5 },
    { visibilityTimeoutMs: 299_999 },
    { httpTimeoutMs: 60_000, visibilityTimeoutMs: 59_999 },
  ])('rejects %o', (config) => {
    const { redis } = mockRedis();
    expect(() =>
      createQueue(redis, {
        databaseUrl: 'mysql://localhost',
        redis: 'redis://localhost',
        ...config,
      }),
    ).toThrow(RangeError);
  });
});
