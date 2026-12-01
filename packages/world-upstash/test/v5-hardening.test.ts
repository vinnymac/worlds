/**
 * Regression suite for the v5-migration audit findings (originally
 * audit-v5.test.ts). Each test pins the FIXED behavior of a defect the audit
 * demonstrated:
 *  1. attr_set claim/apply/append are fused in one EVAL, deduped by the log
 *     itself (no TTL, no orphanable claim key).
 *  2. streams.get re-reads after observing the closed flag, so a final chunk
 *     landing in the LRANGE -> closed-GET window is delivered, not lost.
 *  3. A queue body without `payload` (the v4 `message` wire shape) is refused
 *     with a named non-2xx error instead of being ACKed and dropped.
 */
import type { MessageId, QueuePayload, QueuePrefix, ValidQueueName } from '@workflow/world';
import { SPEC_VERSION_MAX_SUPPORTED } from '@workflow/world';
import { Client } from '@upstash/qstash';
import { RedisContainer } from '@testcontainers/redis';
import { Redis } from '@upstash/redis';
import { EntityConflictError, RunNotSupportedError } from '@workflow/errors';
import {
  GenericContainer,
  Network,
  type StartedNetwork,
  type StartedTestContainer,
} from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { createEventsStorage, createRunsStorage } from '../src/storage.js';
import { createStreamer } from '../src/streamer.js';
import { createQueue } from '../src/queue.js';
import { parse, stringify } from '../src/util.js';

describe('v5 hardening regressions', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on docker containers', () => {});
    return;
  }

  let network: StartedNetwork;
  let redisContainer: StartedTestContainer;
  let srhContainer: StartedTestContainer;
  let redis: Redis;
  let rawRedis: Redis;
  let events: ReturnType<typeof createEventsStorage>;
  let runs: ReturnType<typeof createRunsStorage>;
  let streamer: ReturnType<typeof createStreamer>;

  const keyPrefix = 'workflow:audit:';
  const SRH_TOKEN = 'test-token';

  async function flushTestKeys() {
    const keys: string[] = [];
    let cursor = '0';
    do {
      const result = await redis.scan(cursor, { match: `${keyPrefix}*`, count: 100 });
      cursor = result[0];
      if (result[1].length > 0) keys.push(...result[1]);
    } while (cursor !== '0');
    if (keys.length > 0) await redis.del(...keys);
  }

  async function createRun() {
    const result = await events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'deployment-audit',
        workflowName: 'audit-workflow',
        input: [],
      },
    });
    return result.run!;
  }

  beforeAll(async () => {
    network = await new Network().start();
    redisContainer = await new RedisContainer('redis:7-alpine')
      .withNetwork(network)
      .withNetworkAliases('redis')
      .start();
    srhContainer = await new GenericContainer('ghcr.io/vinnymac/serverless-redis-http:latest')
      .withNetwork(network)
      .withEnvironment({
        SRH_MODE: 'env',
        SRH_TOKEN,
        SRH_CONNECTION_STRING: 'redis://redis:6379',
      })
      .withExposedPorts(80)
      .start();

    const srhUrl = `http://${srhContainer.getHost()}:${srhContainer.getMappedPort(80)}`;
    redis = new Redis({ url: srhUrl, token: SRH_TOKEN });
    // Raw client for byte-exact reads/writes of stored tagged-JSON entities.
    rawRedis = new Redis({ url: srhUrl, token: SRH_TOKEN, automaticDeserialization: false });
    events = createEventsStorage({ redis, keyPrefix });
    runs = createRunsStorage({ redis, keyPrefix });
    streamer = createStreamer({ redis, keyPrefix, pollIntervalMs: 25 });
  }, 120_000);

  beforeEach(async () => {
    await flushTestKeys();
  });

  afterAll(async () => {
    await srhContainer?.stop();
    await redisContainer?.stop();
    await network?.stop();
  });

  describe('attr_set fused claim + CAS + event', () => {
    const attrSet = (correlationId: string, key: string, value: string) => ({
      eventType: 'attr_set' as const,
      correlationId,
      eventData: {
        changes: [{ key, value }],
        writer: { type: 'workflow' as const },
      },
    });

    it('applies once, returns the committed event, and dedups a replay via the log with no TTL', async () => {
      const run = await createRun();
      const first = await events.create(run.runId, attrSet('corr-1', 'color', 'red'));
      expect(first.event?.eventType).toBe('attr_set');
      expect(first.run?.attributes).toMatchObject({ color: 'red' });

      // Immediate replay dedups.
      await expect(
        events.create(run.runId, attrSet('corr-1', 'color', 'red')),
      ).rejects.toBeInstanceOf(EntityConflictError);

      // The dedup lives in the log, not a TTL key: it cannot expire, and no
      // attr_claim key exists to orphan or to bill for.
      await new Promise((r) => setTimeout(r, 1500));
      await expect(
        events.create(run.runId, attrSet('corr-1', 'color', 'red')),
      ).rejects.toBeInstanceOf(EntityConflictError);
      const claimKeys = await redis.scan('0', { match: `${keyPrefix}attr_claim:*`, count: 100 });
      expect(claimKeys[1]).toEqual([]);

      // Exactly one attr_set event committed.
      const list = await events.list({ runId: run.runId, pagination: { sortOrder: 'asc' } });
      expect(list.data.filter((e) => e.eventType === 'attr_set')).toHaveLength(1);
    });

    it('a failed attempt leaves nothing behind, so a retry of the same correlationId succeeds', async () => {
      const run = await createRun();
      // Reserved keys are rejected in validation, before anything commits.
      await expect(
        events.create(run.runId, attrSet('corr-retry', '$reserved', 'nope')),
      ).rejects.toThrow();

      // The retry with the SAME correlationId must not be a false duplicate
      // (pre-fusion, a claim taken before a failed/crashed apply made the
      // retry an EntityConflictError and lost the change forever).
      const retried = await events.create(run.runId, attrSet('corr-retry', 'ok', 'yes'));
      expect(retried.run?.attributes).toMatchObject({ ok: 'yes' });
      const list = await events.list({ runId: run.runId, pagination: { sortOrder: 'asc' } });
      expect(list.data.filter((e) => e.eventType === 'attr_set')).toHaveLength(1);
    });
  });

  describe('experimentalSetAttributes spec version guard', () => {
    it('refuses to mutate a run stamped with a newer spec version', async () => {
      const run = await createRun();
      // Re-stamp the stored run as coming from a future spec, byte-exact via
      // the raw client so the tagged-JSON codec round-trips.
      const runKey = `${keyPrefix}run:${run.runId}`;
      const stored = parse<Record<string, unknown>>(String(await rawRedis.get(runKey)));
      stored.specVersion = SPEC_VERSION_MAX_SUPPORTED + 1;
      await rawRedis.set(runKey, stringify(stored));

      await expect(
        runs.experimentalSetAttributes!(run.runId, [{ key: 'color', value: 'red' }]),
      ).rejects.toBeInstanceOf(RunNotSupportedError);
    });
  });

  describe('reportSkippedSlots with eventCount 0', () => {
    it('reports the skipped span for an empty-log snapshot instead of suppressing it', async () => {
      const run = await createRun(); // run_created occupies slot 1
      // Writer claims it held 0 events, so it expects slot 1; the commit
      // lands at slot 2 and the span (slot 1) must come back in `events`.
      const result = await events.create(
        run.runId,
        {
          eventType: 'step_created',
          correlationId: 'step-skip',
          eventData: { stepName: 'audit-step', input: [] },
        },
        { eventCount: 0 },
      );
      expect(result.events).toBeDefined();
      expect(result.events!.map((e) => e.eventType)).toEqual(['run_created']);
      expect(result.cursor).toBe(result.events![0]!.eventId);
      expect(result.hasMore).toBe(false);
    });
  });

  describe('streams.get close race', () => {
    it('delivers a final chunk that lands between the reader LRANGE and the closed-flag GET', async () => {
      const runId = 'wrun_audit_race';
      const chunksKey = `${keyPrefix}stream:${runId}:out:chunks`;
      let injected = false;

      // Wrap the client so the writer's final RPUSH + close land exactly in
      // the reader's LRANGE -> GET(closed) window (a real window of one REST
      // round trip in src/streamer.ts get()).
      const wrapped = new Proxy(redis, {
        get(target, prop) {
          if (prop === 'get') {
            return async (key: string) => {
              if (!injected && typeof key === 'string' && key.endsWith(':closed')) {
                injected = true;
                await target.rpush(chunksKey, Buffer.from('final', 'utf-8').toString('base64'));
                await target.set(key, '1');
              }
              return target.get(key);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }) as Redis;

      const racingStreamer = createStreamer({ redis: wrapped, keyPrefix, pollIntervalMs: 25 });
      const stream = await racingStreamer.streams.get(runId, 'out');
      const received: string[] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received.push(new TextDecoder().decode(value));
      }

      // The chunk is durable and the live reader delivered it before closing.
      const persisted = await streamer.streams.getChunks(runId, 'out');
      expect(persisted.data).toHaveLength(1);
      expect(received).toEqual(['final']);
    });
  });

  describe('queue wire-format guard (message -> payload rename)', () => {
    it('refuses a v4 envelope with a named non-2xx error instead of ACKing it', async () => {
      const client = new Client({ token: 'test-token' });
      vi.spyOn(client, 'publish').mockResolvedValue({
        messageId: 'qstash-msg-1',
        url: 'https://example.com/api/workflow',
      } as never);
      const queue = createQueue({
        client,
        token: 'test-token',
        targetUrl: 'https://example.com/api/workflow',
        dangerouslyAcceptUnsignedDeliveries: true,
      });

      const calls: unknown[] = [];
      const httpHandler = queue.createQueueHandler('__wkf_workflow_' as QueuePrefix, async (m) => {
        calls.push(m);
      });

      // v4 wire shape: the workflow payload traveled under `message`.
      const oldEnvelope = stringify({
        queueName: '__wkf_workflow_test' as ValidQueueName,
        message: { runId: 'wrun_old' } as QueuePayload,
        messageId: 'wmsg_old' as MessageId,
      });
      const res = await httpHandler(
        new Request('https://example.com/api/workflow', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: oldEnvelope,
        }),
      );

      // Named error, non-2xx (QStash redelivers then dead-letters), handler
      // never sees an undefined payload.
      expect(res.status).toBe(500);
      expect(await res.text()).toContain('InvalidQueueEnvelopeError');
      expect(calls).toHaveLength(0);
    });
  });

  describe('wait_completed terminal fence', () => {
    it('refuses a pre-validated wait completion that lost a race to run_completed', async () => {
      const run = await createRun();
      await events.create(run.runId, { eventType: 'run_started' });
      const waitId = 'wait-terminal-race';
      await events.create(run.runId, {
        eventType: 'wait_created',
        correlationId: waitId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });

      // Terminate the run inside the window between the wait's digest read and
      // its committing EVAL, which is the only window the Lua fence exists for.
      const waitDigestKey = `${keyPrefix}wait:${run.runId}:${waitId}`;
      let raced = false;
      const wrapped = new Proxy(redis, {
        get(target, prop) {
          if (prop === 'eval') {
            return async (script: string, keys: string[], args: unknown[]) => {
              const result = await target.eval(script, keys, args);
              if (!raced && Array.isArray(keys) && keys[0] === waitDigestKey) {
                raced = true;
                await events.create(run.runId, {
                  eventType: 'run_completed',
                  eventData: { output: 'done' },
                });
              }
              return result;
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      }) as Redis;

      const racingEvents = createEventsStorage({ redis: wrapped, keyPrefix });
      await expect(
        racingEvents.create(run.runId, { eventType: 'wait_completed', correlationId: waitId }),
        // EntityConflictError, not RunExpiredError: core's wakeUpRun folds any
        // other refusal into an AggregateError for the caller.
      ).rejects.toBeInstanceOf(EntityConflictError);

      expect(raced).toBe(true);
      const log = await events.list({ runId: run.runId });
      expect(log.data.at(-1)?.eventType).toBe('run_completed');
      expect(log.data.some((e) => e.eventType === 'wait_completed')).toBe(false);
      expect((await runs.get(run.runId)).status).toBe('completed');
    });
  });
});
