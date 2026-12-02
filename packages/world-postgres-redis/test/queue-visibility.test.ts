import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import postgres from 'postgres';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { PostgresWorldConfig } from '../src/config.js';
import { createClient } from '../src/drizzle/index.js';

vi.mock('../src/outbox.js', () => ({
  createOutboxRelay: () => ({ start: () => () => {} }),
}));
vi.mock('../src/storage.js', () => ({ createEventsStorage: () => ({}) }));

const { createQueue } = await import('../src/queue.js');

const NOW = 1_000_000;
const drizzle = createClient(postgres('postgres://localhost/test'));
const baseConfig = {
  connectionString: 'postgres://localhost/test',
  redis: 'redis://localhost:6379',
  baseUrl: 'http://localhost:3000',
  queueConcurrency: 1,
} satisfies PostgresWorldConfig;

function createRedis() {
  const item = JSON.stringify({
    messageId: 'msg_1',
    queueName: '__wkf_workflow_x',
    attempt: 1,
    message: { runId: 'wrun_1' },
  });
  let delivered = false;
  // Lazy clients allow typed Redis command spies without opening sockets.
  const worker = new Redis({ lazyConnect: true });
  vi.spyOn(worker, 'brpoplpush').mockImplementation(async (source) => {
    if (!delivered && source.toString().endsWith('flows')) {
      delivered = true;
      return item;
    }
    await delay(5);
    return null;
  });
  const evaluate = vi.spyOn(worker, 'eval').mockImplementation(async (_script, numKeys) => {
    // The claim reports zero reclaims. Delivery-count and settle return one.
    return numKeys === 3 ? 0 : 1;
  });
  vi.spyOn(worker, 'quit').mockResolvedValue('OK');

  const redis = new Redis({ lazyConnect: true });
  vi.spyOn(redis, 'duplicate').mockReturnValue(worker);
  vi.spyOn(redis, 'sendCommand').mockImplementation((command) => {
    if (command.name === 'rpoplpush') return Promise.resolve(null);
    throw new Error(`Unexpected Redis command: ${command.name}`);
  });
  vi.spyOn(redis, 'eval').mockResolvedValue([0, 0]);
  return { redis, evaluate };
}

describe('createQueue visibility timeout', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test.each([
    { config: {}, expected: 360_000 },
    { config: { httpTimeoutMs: 10_000 }, expected: 70_000 },
    { config: { visibilityTimeoutMs: 900_000 }, expected: 900_000 },
    { config: { httpTimeoutMs: 10_000, visibilityTimeoutMs: 10_000 }, expected: 10_000 },
    // Only an explicit visibilityTimeoutMs has to be an integer.
    { config: { httpTimeoutMs: 1_500.5 }, expected: 61_500.5 },
  ])('claims in-flight items for $expected ms with $config', async ({ config, expected }) => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true })),
    );
    const { redis, evaluate } = createRedis();
    const queue = createQueue(redis, drizzle, { ...baseConfig, ...config });
    await queue.start();
    await vi.waitFor(() => expect(evaluate).toHaveBeenCalledTimes(3));
    expect(fetch).toHaveBeenCalledTimes(1);
    await queue.close();

    // CLAIM_SCRIPT: script, numkeys, processing, inflight, reclaims, item, deadline, claim.
    const [claim] = evaluate.mock.calls;
    expect(claim?.[3]).toMatch(/:inflight$/);
    expect(claim?.[6]).toBe(String(NOW + expected));
  });

  test.each([
    { visibilityTimeoutMs: 0 },
    { visibilityTimeoutMs: -1 },
    { visibilityTimeoutMs: Number.NaN },
    { visibilityTimeoutMs: Number.POSITIVE_INFINITY },
    { visibilityTimeoutMs: 299_999 },
    { visibilityTimeoutMs: 400_000.5 },
  ])('rejects visibilityTimeoutMs $visibilityTimeoutMs', ({ visibilityTimeoutMs }) => {
    const { redis } = createRedis();
    expect(() => createQueue(redis, drizzle, { ...baseConfig, visibilityTimeoutMs })).toThrow(
      RangeError,
    );
  });
});
