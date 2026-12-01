/**
 * Spec 10 rate limits on the real Cosmos DB emulator. The key's time lives in
 * its own partition and the run's event in another, so these tests crash and
 * pause the writer between the two and check the key never over-admits.
 */
import { CosmosClient } from '@azure/cosmos';
import type { Container } from '@azure/cosmos';
import type { Event } from '@workflow/world';
import {
  eventIdToSlot,
  MAX_RATE_WAIT_MS,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
} from '@workflow/world';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStorage } from '../src/storage.js';

const IS_WINDOWS = process.platform === 'win32';
const DEPLOYMENT = 'rate-deployment';
const LEASE_MS = 1_500;

type Operation = { operationType: string; resourceBody?: Record<string, unknown> };
type Events = ReturnType<typeof createStorage>['events'];

const writesMarker = (ops: Operation[]) =>
  ops.some((op) => op.operationType === 'Create' && op.resourceBody?.type === 'ratemark');

/**
 * A writer that dies when `trigger` first fires: that call rejects and every
 * later call on this container rejects too, so no cleanup runs.
 */
function dieOn(
  container: Container,
  trigger: { batch?: (ops: Operation[]) => boolean; replace?: true },
): Container {
  let dead = false;
  const crash = () => {
    dead = true;
    return Promise.reject(new Error('simulated crash'));
  };
  const dying = <T extends object>(target: T, fires: (name: string, args: unknown[]) => boolean) =>
    new Proxy(target, {
      get(inner, prop, receiver) {
        const value = Reflect.get(inner, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (dead) return Promise.reject(new Error('simulated crash'));
          if (fires(String(prop), args)) return crash();
          return value.apply(inner, args);
        };
      },
    });
  const items = dying(
    container.items,
    (name, args) =>
      name === 'batch' && trigger.batch !== undefined && trigger.batch(args[0] as Operation[]),
  );
  return new Proxy(container, {
    get(target, prop, receiver) {
      if (prop === 'items') return items;
      if (prop !== 'item') return Reflect.get(target, prop, receiver);
      return (...args: Parameters<typeof target.item>) =>
        dying(target.item(...args), (name) => name === 'replace' && trigger.replace === true);
    },
  });
}

/** Holds the first batch matching `matches` until `release` is called. */
function pauseOn(container: Container, matches: (ops: Operation[]) => boolean) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let armed = true;
  const items = new Proxy(container.items, {
    get(target, prop, receiver) {
      if (prop !== 'batch') return Reflect.get(target, prop, receiver);
      return async (...args: Parameters<typeof target.batch>) => {
        if (armed && matches(args[0] as unknown as Operation[])) {
          armed = false;
          reached();
          await gate;
        }
        return target.batch(...args);
      };
    },
  });
  const paused = new Proxy(container, {
    get(target, prop, receiver) {
      return prop === 'items' ? items : Reflect.get(target, prop, receiver);
    },
  });
  return { container: paused, release, arrived };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(IS_WINDOWS)('rateLimits (real Cosmos DB emulator)', () => {
  let emulator: import('@testcontainers/azure-cosmosdb-emulator').StartedAzureCosmosDbEmulatorContainer;
  let client: CosmosClient;
  let runsContainer: Container;
  let hooksContainer: Container;
  let keySeq = 0;

  function newStorage(options: { runs?: Container; scope?: string; leaseMs?: number } = {}) {
    return createStorage({
      container: options.runs ?? runsContainer,
      hooksByTokenContainer: hooksContainer,
      deploymentId: DEPLOYMENT,
      rateLeaseMs: options.leaseMs ?? LEASE_MS,
      ...(options.scope !== undefined ? { rateLimitScope: options.scope } : {}),
    });
  }
  let events: Events;

  beforeAll(async () => {
    const { AzureCosmosDbEmulatorContainer } =
      await import('@testcontainers/azure-cosmosdb-emulator');
    emulator = await new AzureCosmosDbEmulatorContainer(
      'mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview',
    ).start();
    client = new CosmosClient({
      endpoint: emulator.getEndpoint(),
      key: emulator.getKey(),
      connectionPolicy: { requestTimeout: 30000 },
      ...(emulator.getEndpoint().startsWith('http://') && { allowInsecureConnection: true }),
    });
    const { database } = await client.databases.createIfNotExists({ id: 'rate-limits-db' });
    await Promise.all([
      database.containers.createIfNotExists({
        id: 'workflow_runs',
        partitionKey: { paths: ['/runId'] },
      }),
      database.containers.createIfNotExists({
        id: 'hooks_by_token',
        partitionKey: { paths: ['/token'] },
      }),
    ]);
    runsContainer = database.container('workflow_runs');
    hooksContainer = database.container('hooks_by_token');
    events = newStorage().events;
  }, 420_000);

  afterAll(async () => {
    client?.dispose();
    if (emulator) await emulator.stop();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const newKey = () => `key-${(keySeq += 1)}`;

  async function createRun(specVersion = SPEC_VERSION_RATE_LIMITS, target = events) {
    const result = await target.create(null, {
      eventType: 'run_created',
      specVersion,
      eventData: { deploymentId: DEPLOYMENT, workflowName: 'rate', input: ['x'] },
    });
    if (!result.run) throw new Error('Expected a run');
    return result.run.runId;
  }

  async function seqInBand(runId: string, target = events): Promise<number> {
    const seq = (await target.list({ runId })).snapshot?.seqInBand;
    if (seq === undefined) throw new Error('Expected a fenced run');
    return seq;
  }

  function rateCreated(
    correlationId: string,
    key: string,
    options: { limit?: number; periodMs?: number; expiresAt?: Date; burst?: number } = {},
  ) {
    const {
      limit = 1,
      periodMs = 20_000,
      expiresAt = new Date(Date.now() + 60_000),
      burst,
    } = options;
    return {
      eventType: 'rate_created' as const,
      correlationId,
      eventData: { key, limit, periodMs, expiresAt, ...(burst !== undefined ? { burst } : {}) },
    };
  }

  async function take(
    runId: string,
    request: ReturnType<typeof rateCreated>,
    target = events,
  ): Promise<Event> {
    const result = await target.create(runId, request, {
      inBand: true,
      expectedSeqInBand: await seqInBand(runId, target),
    });
    if (!result.event) throw new Error('Expected an event');
    return result.event;
  }

  function wakeFor(deferred: Event) {
    if (deferred.eventType !== 'rate_created' || deferred.correlationId === undefined) {
      throw new Error('Expected a deferred reservation');
    }
    const slot = eventIdToSlot(deferred.eventId);
    if (slot === null) throw new Error('Expected a slot event id');
    return {
      eventType: 'rate_acquired' as const,
      correlationId: deferred.correlationId,
      eventData: { createdSlot: slot },
    };
  }

  const acquireAtOf = (event: Event): number => {
    if (event.eventType !== 'rate_created' || !event.eventData.acquireAt) {
      throw new Error('Expected a deferred reservation');
    }
    return event.eventData.acquireAt.getTime();
  };

  async function rateEventsOf(runId: string, target = events): Promise<Event[]> {
    const page = await target.list({ runId });
    return page.data.filter((event) => event.eventType.startsWith('rate_'));
  }

  describe('semantics', () => {
    it('admits one call per interval, defers the next, and wakes it at its slot', async () => {
      const runId = await createRun();
      const key = newKey();
      const first = await take(runId, rateCreated('a', key, { periodMs: 2_000 }));
      expect(first.eventType).toBe('rate_acquired');
      const second = await take(runId, rateCreated('b', key, { periodMs: 2_000 }));
      const wake = wakeFor(second);

      await expect(
        events.create(runId, wake, { inBand: true, expectedSeqInBand: await seqInBand(runId) }),
      ).rejects.toMatchObject({ name: 'TooEarlyError', retryAfter: expect.any(Number) });

      await sleep(Math.max(0, acquireAtOf(second) - Date.now()) + 50);
      const settled = await events.create(runId, wake, {
        inBand: true,
        expectedSeqInBand: await seqInBand(runId),
      });
      expect(settled.event?.eventType).toBe('rate_acquired');

      await expect(
        events.create(runId, wake, { inBand: true, expectedSeqInBand: await seqInBand(runId) }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });

    it('never over-admits a key under concurrent callers', async () => {
      const key = newKey();
      const runs = await Promise.all(Array.from({ length: 8 }, () => createRun()));
      const taken = await Promise.all(
        runs.map((runId, index) =>
          take(
            runId,
            rateCreated(`c${index}`, key, { expiresAt: new Date(Date.now() + 3_600_000) }),
          ),
        ),
      );
      expect(taken.filter((event) => event.eventType === 'rate_acquired')).toHaveLength(1);
      const slots = taken.flatMap((event) =>
        event.eventType === 'rate_created' ? [acquireAtOf(event)] : [],
      );
      expect(new Set(slots).size).toBe(7);
      const sorted = [...slots].sort((a, b) => a - b);
      for (let i = 1; i < sorted.length; i++) {
        expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(19_999);
      }
    }, 120_000);

    it('honors burst on an idle key', async () => {
      const runId = await createRun();
      const key = newKey();
      const kinds: string[] = [];
      for (let i = 0; i < 3; i++) {
        kinds.push((await take(runId, rateCreated(`burst${i}`, key, { burst: 2 }))).eventType);
      }
      expect(kinds).toEqual(['rate_acquired', 'rate_acquired', 'rate_created']);
    });

    it('fails a call that cannot be served before its deadline and reserves nothing', async () => {
      const runId = await createRun();
      const key = newKey();
      await take(runId, rateCreated('a', key));
      const failed = await take(
        runId,
        rateCreated('b', key, { expiresAt: new Date(Date.now() + 1000) }),
      );
      expect(failed).toMatchObject({
        eventType: 'rate_failed',
        eventData: { reason: 'max_wait', key },
      });
      const next = await take(runId, rateCreated('c', key));
      expect(acquireAtOf(next) - Date.now()).toBeLessThanOrEqual(20_000);
    });

    it('caps a far deadline at the maximum wait and records the capped one', async () => {
      const runId = await createRun();
      const event = await take(
        runId,
        rateCreated('a', newKey(), { expiresAt: new Date(Date.now() + 10 * MAX_RATE_WAIT_MS) }),
      );
      if (event.eventType !== 'rate_acquired' || !event.eventData.expiresAt) {
        throw new Error('Expected an acquisition');
      }
      expect(event.eventData.expiresAt.getTime()).toBeLessThanOrEqual(
        Date.now() + MAX_RATE_WAIT_MS,
      );
    });

    it('reserves a late wake again and counts it', async () => {
      const runId = await createRun();
      const key = newKey();
      const patient = { periodMs: 1000, expiresAt: new Date(Date.now() + 3_600_000) };
      await take(runId, rateCreated('a', key, patient));
      const waiting = await take(runId, rateCreated('b', key, patient));
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(acquireAtOf(waiting) + 10 * 60_000);
      // Another call takes the idle key first, so the late call queues behind it.
      expect((await take(runId, rateCreated('c', key, patient))).eventType).toBe('rate_acquired');
      const again = await events.create(runId, wakeFor(waiting), {
        inBand: true,
        expectedSeqInBand: await seqInBand(runId),
      });
      expect(again.event).toMatchObject({
        eventType: 'rate_created',
        correlationId: 'b',
        eventData: { lateWakes: 1 },
      });
    });

    it('refuses invalid and out-of-contract writes without reserving anything', async () => {
      const runId = await createRun();
      const key = newKey();
      const fence = async () => ({ inBand: true, expectedSeqInBand: await seqInBand(runId) });

      await expect(events.create(runId, rateCreated('a', key), undefined)).rejects.toMatchObject({
        status: 400,
      });
      await expect(
        events.create(runId, rateCreated('a', '$reserved'), await fence()),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        events.create(runId, rateCreated('a', key, { limit: 0 }), await fence()),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        events.create(
          runId,
          { eventType: 'rate_failed', correlationId: 'a', eventData: {} } as never,
          await fence(),
        ),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        events.create(
          runId,
          { eventType: 'rate_acquired', correlationId: 'zz', eventData: { createdSlot: 2 } },
          await fence(),
        ),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
      await expect(
        events.create(
          runId,
          { eventType: 'rate_acquired', correlationId: 'zz', eventData: {} as never },
          await fence(),
        ),
      ).rejects.toMatchObject({ status: 400 });

      expect((await take(runId, rateCreated('a', key))).eventType).toBe('rate_acquired');
      await expect(
        events.create(runId, rateCreated('a', key), await fence()),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });

    it('refuses rate events on a spec 9 run', async () => {
      const runId = await createRun(SPEC_VERSION_SINGLE_ORCHESTRATOR);
      await expect(
        events.create(runId, rateCreated('a', newKey()), {
          inBand: true,
          expectedSeqInBand: await seqInBand(runId),
        }),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('refuses a stale fence and a terminal run, and a refused write takes no slot', async () => {
      const key = newKey();
      const live = await createRun();
      await expect(
        events.create(live, rateCreated('a', key), { inBand: true, expectedSeqInBand: 0 }),
      ).rejects.toMatchObject({ name: 'InBandSupersededError' });

      const done = await createRun();
      await events.create(done, { eventType: 'run_cancelled' });
      await expect(
        events.create(done, rateCreated('a', key), {
          inBand: true,
          expectedSeqInBand: await seqInBand(done),
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      expect((await take(live, rateCreated('a', key))).eventType).toBe('rate_acquired');
    });

    it('keeps limits apart per scope', async () => {
      const key = newKey();
      const other = newStorage({ scope: 'other' }).events;
      const mine = await createRun();
      const theirs = await createRun(SPEC_VERSION_RATE_LIMITS, other);
      expect((await take(mine, rateCreated('a', key))).eventType).toBe('rate_acquired');
      expect((await take(theirs, rateCreated('a', key), other)).eventType).toBe('rate_acquired');
    });
  });

  describe('a reservation leaked by a crash', () => {
    it('holds the time until the lease ends, so the key never over-admits', async () => {
      const key = newKey();
      const doomed = newStorage({ runs: dieOn(runsContainer, { batch: writesMarker }) }).events;
      const crashedRun = await createRun(SPEC_VERSION_RATE_LIMITS, doomed);
      await expect(take(crashedRun, rateCreated('a', key), doomed)).rejects.toThrow(
        'simulated crash',
      );
      expect(await rateEventsOf(crashedRun)).toHaveLength(0);

      // The crashed call may still land, so the next caller is deferred.
      const waiting = await take(await createRun(), rateCreated('b', key));
      expect(waiting.eventType).toBe('rate_created');
    });

    it('is reclaimed once its lease ends, and the key admits again', async () => {
      const key = newKey();
      const doomed = newStorage({ runs: dieOn(runsContainer, { batch: writesMarker }) }).events;
      const crashedRun = await createRun(SPEC_VERSION_RATE_LIMITS, doomed);
      await expect(take(crashedRun, rateCreated('a', key), doomed)).rejects.toThrow(
        'simulated crash',
      );

      await sleep(LEASE_MS + 200);
      const next = await take(await createRun(), rateCreated('b', key));
      expect(next.eventType).toBe('rate_acquired');
    });

    it('keeps its time when the event had committed and only the settle was lost', async () => {
      const key = newKey();
      const doomed = newStorage({ runs: dieOn(runsContainer, { replace: true }) }).events;
      const run = await createRun(SPEC_VERSION_RATE_LIMITS, doomed);
      // A fresh key is created, not replaced; the settle is the first replace.
      expect((await take(run, rateCreated('a', key), doomed)).eventType).toBe('rate_acquired');

      await sleep(LEASE_MS + 200);
      const next = await take(await createRun(), rateCreated('b', key));
      expect(next.eventType).toBe('rate_created');
    });

    it('is reused by the redelivered call instead of reserving twice', async () => {
      const key = newKey();
      const doomed = newStorage({ runs: dieOn(runsContainer, { batch: writesMarker }) }).events;
      const run = await createRun(SPEC_VERSION_RATE_LIMITS, doomed);
      await expect(take(run, rateCreated('a', key), doomed)).rejects.toThrow('simulated crash');

      expect((await take(run, rateCreated('a', key))).eventType).toBe('rate_acquired');
      const other = await take(await createRun(), rateCreated('b', key));
      const wait = acquireAtOf(other) - Date.now();
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(20_000);
    });

    it('is voided under a slow writer, which then reserves again', async () => {
      const key = newKey();
      const slowStore = pauseOn(runsContainer, writesMarker);
      const slow = newStorage({ runs: slowStore.container }).events;
      const slowRun = await createRun(SPEC_VERSION_RATE_LIMITS, slow);
      const slowTake = take(slowRun, rateCreated('a', key), slow);
      await slowStore.arrived;

      await sleep(LEASE_MS + 200);
      const winner = await take(await createRun(), rateCreated('b', key));
      expect(winner.eventType).toBe('rate_acquired');

      slowStore.release();
      const late = await slowTake;
      // The void marker failed the slow batch; its retry queued behind the winner.
      expect(late.eventType).toBe('rate_created');
      expect(acquireAtOf(late)).toBeGreaterThan(Date.now());
      expect(await rateEventsOf(slowRun)).toHaveLength(1);
    });
  });
});
