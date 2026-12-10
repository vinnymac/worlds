/**
 * Real-emulator force-claim tests. The token claim and the run logs sit in
 * different containers, so the takeover is a transfer record on the token
 * document. These tests crash it at each step and finish it from a fresh
 * storage instance.
 */
import { CosmosClient } from '@azure/cosmos';
import type { Container } from '@azure/cosmos';
import {
  EntityConflictError,
  HookForceClaimedError,
  WorkflowRunNotFoundError,
} from '@workflow/errors';
import { IN_BAND_SEQ_AT_RUN_CREATION, START_HOOK_CANDIDATE_MAX_AGE_MS } from '@workflow/world';
import type { Event, WorldCapabilities } from '@workflow/world';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import { atomicStartHookConformance } from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createStorage } from '../src/storage.js';

const IS_WINDOWS = process.platform === 'win32';
const DEPLOYMENT = 'force-claim-deployment';

type Operation = { operationType: string; resourceBody?: Record<string, unknown> };

/** Rejects the first batch matching `matches`, as a crash between steps would. */
function crashOnBatch(container: Container, matches: (ops: Operation[]) => boolean): Container {
  let armed = true;
  const items = new Proxy(container.items, {
    get(target, prop, receiver) {
      if (prop !== 'batch') return Reflect.get(target, prop, receiver);
      return (...args: Parameters<typeof target.batch>) => {
        if (armed && matches(args[0] as unknown as Operation[])) {
          armed = false;
          return Promise.reject(new Error('simulated crash'));
        }
        return target.batch(...args);
      };
    },
  });
  return new Proxy(container, {
    get(target, prop, receiver) {
      return prop === 'items' ? items : Reflect.get(target, prop, receiver);
    },
  });
}

/** Rejects the first token-document replace, the step that re-points the token. */
function crashOnTokenReplace(container: Container, skip: number): Container {
  let seen = 0;
  return new Proxy(container, {
    get(target, prop, receiver) {
      if (prop !== 'item') return Reflect.get(target, prop, receiver);
      return (...args: Parameters<typeof target.item>) => {
        const item = target.item(...args);
        return new Proxy(item, {
          get(inner, name, innerReceiver) {
            if (name !== 'replace') return Reflect.get(inner, name, innerReceiver);
            return (...replaceArgs: Parameters<typeof inner.replace>) =>
              ++seen > skip
                ? Promise.reject(new Error('simulated crash'))
                : inner.replace(...replaceArgs);
          },
        });
      };
    },
  });
}

const createsEvent = (type: string) => (ops: Operation[]) =>
  ops.some((op) => op.operationType === 'Create' && op.resourceBody?.eventType === type);
const createsHookDoc = (ops: Operation[]) =>
  ops.some((op) => op.operationType === 'Create' && op.resourceBody?.type === 'hook');

describe.skipIf(IS_WINDOWS)('hookForceClaim (real Cosmos DB emulator)', () => {
  let emulator: import('@testcontainers/azure-cosmosdb-emulator').StartedAzureCosmosDbEmulatorContainer;
  let client: CosmosClient;
  let runsContainer: Container;
  let hooksContainer: Container;
  let n = 0;

  function newStorage(runs: Container = runsContainer, hooks: Container = hooksContainer) {
    return createStorage({
      container: runs,
      hooksByTokenContainer: hooks,
      deploymentId: DEPLOYMENT,
    });
  }
  const storage = () => newStorage();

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
    const { database } = await client.databases.createIfNotExists({ id: 'force-claim-db' });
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
  }, 420_000);

  afterAll(async () => {
    client?.dispose();
    if (emulator) await emulator.stop();
  });

  async function startRun(): Promise<string> {
    const created = await storage().events.create(null, {
      eventType: 'run_created',
      eventData: { deploymentId: DEPLOYMENT, workflowName: `fc-${n++}`, input: [] },
    });
    const runId = created.run?.runId;
    if (!runId) throw new Error('run not created');
    await storage().events.create(runId, { eventType: 'run_started' });
    return runId;
  }

  const createHook = (
    s: ReturnType<typeof createStorage>,
    runId: string,
    hookId: string,
    token: string,
    force?: true,
  ) =>
    s.events.create(runId, {
      eventType: 'hook_created',
      correlationId: hookId,
      eventData: { token, ...(force && { force }) },
    });
  const receive = (runId: string, hookId: string, token: string) =>
    storage().events.create(runId, {
      eventType: 'hook_received',
      correlationId: hookId,
      eventData: { token, payload: new Uint8Array([1]) },
    });
  const logOf = async (runId: string): Promise<Event[]> =>
    (await storage().events.list({ runId, pagination: { limit: 500 } })).data;
  const countOf = async (runId: string, eventType: string) =>
    (await logOf(runId)).filter((e) => e.eventType === eventType).length;

  async function expectConverged(
    victim: string,
    claimer: string,
    token: string,
    hv: string,
    hc: string,
  ) {
    const owner = await storage().hooks.getByToken(token);
    expect(owner).toMatchObject({ runId: claimer, hookId: hc });
    expect(owner.claimedFrom).toMatchObject({ runId: victim, hookId: hv });
    expect(await countOf(victim, 'hook_disposed')).toBe(1);
    expect(await countOf(claimer, 'hook_created')).toBe(1);
    const stored = await hooksContainer.item(token, token).read<{ transfer?: unknown }>();
    expect(stored.resource?.transfer).toBeUndefined();
    await expect(storage().hooks.get(hv)).rejects.toThrow();
  }

  it('takes the token over, journals both runs and redirects the old hook', async () => {
    const [victim, claimer] = [await startRun(), await startRun()];
    const token = `fc-basic-${n++}`;
    await createHook(storage(), victim, 'hv', token);
    const taken = await createHook(storage(), claimer, 'hc', token, true);
    expect(taken.hook?.claimedFrom).toMatchObject({ runId: victim, hookId: 'hv' });
    await expectConverged(victim, claimer, token, 'hv', 'hc');

    const refusal: unknown = await receive(victim, 'hv', token).catch((err: unknown) => err);
    expect(HookForceClaimedError.is(refusal)).toBe(true);
    expect(refusal).toMatchObject({ claimedByRunId: claimer, claimedByHookId: 'hc' });
    expect((await receive(claimer, 'hc', token)).event?.eventType).toBe('hook_received');
  });

  it('declines a plain create and a replayed force create', async () => {
    const [a, b, c] = [await startRun(), await startRun(), await startRun()];
    const token = `fc-replay-${n++}`;
    await createHook(storage(), a, 'ha', token);
    expect((await createHook(storage(), b, 'hb', token)).event?.eventType).toBe('hook_conflict');
    await createHook(storage(), b, 'hb2', token, true);
    await createHook(storage(), c, 'hc', token, true);
    await expect(createHook(storage(), b, 'hb2', token, true)).rejects.toSatisfy((err) =>
      EntityConflictError.is(err),
    );
    expect((await storage().hooks.getByToken(token)).runId).toBe(c);
  });

  const crashPoints: [string, () => ReturnType<typeof newStorage>][] = [
    [
      'before the victim disposal commits',
      () => newStorage(crashOnBatch(runsContainer, createsEvent('hook_disposed'))),
    ],
    [
      "before the claimer's hook commits",
      () => newStorage(crashOnBatch(runsContainer, createsHookDoc)),
    ],
    [
      'before the token is re-pointed',
      () => newStorage(runsContainer, crashOnTokenReplace(hooksContainer, 1)),
    ],
  ];

  for (const [label, crashing] of crashPoints) {
    it(`converges from a fresh instance after a crash ${label}`, async () => {
      const [victim, claimer] = [await startRun(), await startRun()];
      const token = `fc-crash-${n++}`;
      await createHook(storage(), victim, 'hv', token);

      await expect(createHook(crashing(), claimer, 'hc', token, true)).rejects.toThrow(
        'simulated crash',
      );
      const midway = await hooksContainer.item(token, token).read<{ transfer?: unknown }>();
      expect(midway.resource?.transfer).toBeDefined();

      // Any touch of the token finishes it, here the lookup a resume does.
      await expectConverged(victim, claimer, token, 'hv', 'hc');
    });

    it(`converges when five fresh instances finish it at once, crash ${label}`, async () => {
      const [victim, claimer] = [await startRun(), await startRun()];
      const token = `fc-helpers-${n++}`;
      await createHook(storage(), victim, 'hv', token);
      await expect(createHook(crashing(), claimer, 'hc', token, true)).rejects.toThrow(
        'simulated crash',
      );
      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => storage().hooks.getByToken(token)),
      );
      expect(results.map((r) => r.status)).toEqual(Array(5).fill('fulfilled'));
      await expectConverged(victim, claimer, token, 'hv', 'hc');
    });
  }

  it('lets the victim finish a crashed takeover when it receives a delivery', async () => {
    const [victim, claimer] = [await startRun(), await startRun()];
    const token = `fc-victim-${n++}`;
    await createHook(storage(), victim, 'hv', token);
    await expect(
      createHook(
        newStorage(crashOnBatch(runsContainer, createsEvent('hook_disposed'))),
        claimer,
        'hc',
        token,
        true,
      ),
    ).rejects.toThrow('simulated crash');
    // The delivery lands before the disposal: still ordered ahead of it.
    expect((await receive(victim, 'hv', token)).event?.eventType).toBe('hook_received');
    await storage().hooks.getByToken(token);
    const log = await logOf(victim);
    const disposedAt = log.findIndex((e) => e.eventType === 'hook_disposed');
    expect(disposedAt).toBeGreaterThan(log.findIndex((e) => e.eventType === 'hook_received'));
    await expectConverged(victim, claimer, token, 'hv', 'hc');
  });

  it('orders every racing delivery before the disposal or redirects it', async () => {
    const [victim, claimer] = [await startRun(), await startRun()];
    const token = `fc-race-${n++}`;
    await createHook(storage(), victim, 'hv', token);
    const deliveries = Array.from({ length: 6 }, () =>
      receive(victim, 'hv', token).then(
        () => 'received' as const,
        (err: unknown) => {
          if (HookForceClaimedError.is(err)) return 'redirected' as const;
          // Deliveries contending on one run document may exhaust their retries and surface.
          return err instanceof Error && err.name === 'BatchOperationError' ? 'contended' : err;
        },
      ),
    );
    const takeover = createHook(storage(), claimer, 'hc', token, true).then(() => 'taken' as const);
    const outcomes = await Promise.all([...deliveries, takeover]);
    expect(
      outcomes.filter((o) => !['received', 'redirected', 'contended', 'taken'].includes(String(o))),
    ).toEqual([]);
    const log = await logOf(victim);
    const disposedAt = log.findIndex((e) => e.eventType === 'hook_disposed');
    expect(disposedAt).toBeGreaterThan(-1);
    expect(log.slice(disposedAt + 1).some((e) => e.eventType === 'hook_received')).toBe(false);
    expect(log.filter((e) => e.eventType === 'hook_received')).toHaveLength(
      outcomes.filter((o) => o === 'received').length,
    );
  });

  it('chains racing claimers, disposing each previous owner exactly once', async () => {
    const victim = await startRun();
    const claimers = await Promise.all([startRun(), startRun(), startRun()]);
    const token = `fc-claimers-${n++}`;
    await createHook(storage(), victim, 'hv', token);
    const results = await Promise.allSettled(
      claimers.map((run, i) => createHook(storage(), run, `hc${i}`, token, true)),
    );
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    const owner = await storage().hooks.getByToken(token);
    const runs = [victim, ...claimers];
    const disposals = await Promise.all(runs.map((run) => countOf(run, 'hook_disposed')));
    expect(disposals.reduce((a, b) => a + b, 0)).toBe(3);
    expect(disposals[runs.indexOf(owner.runId)]).toBe(0);
  });

  describe('runs.getMany and waitForTerminalStatus', () => {
    it('answers in input order with null for a missing run and honours resolveData', async () => {
      const a = await (async () => {
        const created = await storage().events.create(null, {
          eventType: 'run_created',
          eventData: { deploymentId: DEPLOYMENT, workflowName: `gm-${n++}`, input: ['payload'] },
        });
        if (!created.run) throw new Error('run not created');
        return created.run;
      })();
      const b = await (async () => {
        const created = await storage().events.create(null, {
          eventType: 'run_created',
          eventData: { deploymentId: DEPLOYMENT, workflowName: `gm-${n++}`, input: ['payload'] },
        });
        if (!created.run) throw new Error('run not created');
        return created.run;
      })();
      const missing = 'wrun_does_not_exist';
      const many = await storage().runs.getMany!([b.runId, missing, a.runId, b.runId]);
      expect(many.map((run) => run?.runId ?? null)).toEqual([b.runId, null, a.runId, b.runId]);
      const bare = await storage().runs.getMany!([a.runId], { resolveData: 'none' });
      expect(bare[0]).not.toHaveProperty('input');
      expect(await storage().runs.getMany!([])).toEqual([]);
    });

    it('returns a terminal run at once and a running one when the budget ends', async () => {
      const run = await (async () => {
        const created = await storage().events.create(null, {
          eventType: 'run_created',
          eventData: { deploymentId: DEPLOYMENT, workflowName: `gm-${n++}`, input: ['payload'] },
        });
        if (!created.run) throw new Error('run not created');
        return created.run;
      })();
      const started = Date.now();
      const snapshot = await storage().runs.waitForTerminalStatus!(run.runId, { timeoutMs: 400 });
      expect(snapshot.status).toBe('pending');
      expect(Date.now() - started).toBeGreaterThanOrEqual(350);
      await storage().events.create(run.runId, { eventType: 'run_started' });
      const waiting = storage().runs.waitForTerminalStatus!(run.runId, { timeoutMs: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await storage().events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: [] },
      });
      const done = await waiting;
      expect(done.status).toBe('completed');
      expect(Date.now() - started).toBeLessThan(5_000);
    });

    it('fails like get for a missing run', async () => {
      await expect(
        storage().runs.waitForTerminalStatus!('wrun_does_not_exist', { timeoutMs: 100 }),
      ).rejects.toSatisfy((err) => WorkflowRunNotFoundError.is(err));
    });
  });

  describe('runs.getMany and runs.waitForTerminalStatus', () => {
    async function newRun() {
      const created = await storage().events.create(null, {
        eventType: 'run_created',
        eventData: { deploymentId: DEPLOYMENT, workflowName: `gm-${n++}`, input: ['x'] },
      });
      if (!created.run) throw new Error('run not created');
      return created.run;
    }

    it('returns runs in input order with null for a missing id and repeats kept', async () => {
      const s = storage();
      const a = await newRun();
      const b = await newRun();
      const out = await s.runs.getMany!([b.runId, 'wrun_missing', a.runId, b.runId], {
        resolveData: 'none',
      });
      expect(out.map((run) => run?.runId ?? null)).toEqual([b.runId, null, a.runId, b.runId]);
      expect(out[0]).not.toHaveProperty('input');
    });

    it('returns a non-terminal snapshot at the deadline', async () => {
      const run = await newRun();
      const started = Date.now();
      const snapshot = await storage().runs.waitForTerminalStatus!(run.runId, { timeoutMs: 400 });
      expect(snapshot.status).toBe('pending');
      expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    });

    it('resolves as soon as the run ends and fails for a missing run', async () => {
      const s = storage();
      const run = await newRun();
      await s.events.create(run.runId, { eventType: 'run_started' });
      const waiting = s.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 10_000 });
      setTimeout(() => {
        void s.events.create(run.runId, { eventType: 'run_completed', eventData: { output: [] } });
      }, 300);
      expect((await waiting).status).toBe('completed');
      await expect(
        s.runs.waitForTerminalStatus!('wrun_missing', { timeoutMs: 10 }),
      ).rejects.toSatisfy((err) => WorkflowRunNotFoundError.is(err));
    });
  });

  describe('experimental_snapshots', () => {
    const snaps = (s: ReturnType<typeof createStorage>) => {
      if (!s.experimental_snapshots) throw new Error('snapshots are not exposed');
      return s.experimental_snapshots;
    };
    const meta = (cursor: string | null) => ({
      eventsCursor: cursor,
      createdAt: new Date(1_700_000_000_000),
    });
    const bytes = (length: number, seed: number) =>
      Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 251);
    const sameBytes = (a: Uint8Array | undefined, b: Uint8Array) =>
      Buffer.from(a ?? []).equals(Buffer.from(b));
    async function newRun(s: ReturnType<typeof createStorage> = storage()) {
      const created = await s.events.create(null, {
        eventType: 'run_created',
        eventData: { deploymentId: DEPLOYMENT, workflowName: `snap-${n++}`, input: [] },
      });
      if (!created.run) throw new Error('run not created');
      await s.events.create(created.run.runId, { eventType: 'run_started' });
      return created.run.runId;
    }
    const countDocs = async (runId: string) =>
      (
        await runsContainer.items
          .query(
            {
              query:
                'SELECT VALUE COUNT(1) FROM c WHERE c.runId = @r AND (c.type = "snapchunk" OR c.type = "snapshot")',
              parameters: [{ name: '@r', value: runId }],
            },
            { partitionKey: runId },
          )
          .fetchAll()
      ).resources[0] as number;

    it('round trips bytes and metadata across several chunks', async () => {
      const s = storage();
      const runId = await newRun(s);
      expect(await snaps(s).load(runId)).toBeNull();
      const data = bytes(1_300_000, 7);
      await snaps(s).save(runId, data, meta('evnt_1'));
      const loaded = await snaps(storage()).load(runId);
      expect(loaded?.metadata.eventsCursor).toBe('evnt_1');
      expect(sameBytes(loaded?.data, data)).toBe(true);
      expect(await countDocs(runId)).toBe(1 + 3);
    });

    it('replaces the previous snapshot and removes its chunks', async () => {
      const s = storage();
      const runId = await newRun(s);
      await snaps(s).save(runId, bytes(1_300_000, 1), meta('a'));
      await snaps(s).save(runId, bytes(10, 2), meta('b'));
      const loaded = await snaps(s).load(runId);
      expect(loaded?.metadata.eventsCursor).toBe('b');
      expect(loaded?.data).toHaveLength(10);
      expect(await countDocs(runId)).toBe(2);
    });

    it('refuses a missing run, skips a terminal one and deletes idempotently', async () => {
      const s = storage();
      await expect(snaps(s).save('wrun_missing', bytes(5, 1), meta(null))).rejects.toSatisfy(
        (err) => WorkflowRunNotFoundError.is(err),
      );
      const runId = await newRun(s);
      await s.events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
      await snaps(s).save(runId, bytes(5, 1), meta(null));
      expect(await snaps(s).load(runId)).toBeNull();
      await snaps(s).delete(runId);
      await snaps(s).delete(runId);
    });

    it('drops the snapshot when the run ends', async () => {
      const s = storage();
      const runId = await newRun(s);
      await snaps(s).save(runId, bytes(900_000, 3), meta('x'));
      await s.events.create(runId, { eventType: 'run_failed', eventData: { error: 'boom' } });
      expect(await snaps(s).load(runId)).toBeNull();
      expect(await countDocs(runId)).toBe(0);
    });

    it('leaves nothing behind when the run ends between the chunks and the publish', async () => {
      const s = storage();
      const runId = await newRun(s);
      let hook: (() => Promise<unknown>) | undefined = () =>
        newStorage().events.create(runId, {
          eventType: 'run_completed',
          eventData: { output: [] },
        });
      const racing = new Proxy(runsContainer, {
        get(target, prop, receiver) {
          if (prop !== 'items') return Reflect.get(target, prop, receiver);
          return new Proxy(target.items, {
            get(items, name, itemsReceiver) {
              if (name !== 'batch') return Reflect.get(items, name, itemsReceiver);
              return async (...args: Parameters<typeof items.batch>) => {
                const run = hook;
                hook = undefined;
                await run?.();
                return items.batch(...args);
              };
            },
          });
        },
      });
      await snaps(newStorage(racing)).save(runId, bytes(900_000, 9), meta('r'));
      expect(await snaps(s).load(runId)).toBeNull();
      expect(await countDocs(runId)).toBe(0);
    });

    it('keeps one consistent snapshot under concurrent saves', async () => {
      const s = storage();
      const runId = await newRun(s);
      await Promise.all(
        [1, 2, 3, 4].map((k) =>
          snaps(newStorage()).save(runId, bytes(600_000 * k, k), meta(`m${k}`)),
        ),
      );
      const loaded = await snaps(s).load(runId);
      const k = Number(loaded?.metadata.eventsCursor?.slice(1));
      expect(sameBytes(loaded?.data, bytes(600_000 * k, k))).toBe(true);
      expect(await countDocs(runId)).toBe(1 + Math.ceil((600_000 * k + 200) / (512 * 1024)));
    });
  });

  describe('events.subscribe', () => {
    async function waitFor(condition: () => boolean, label: string) {
      const deadline = Date.now() + 20_000;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    const feedStorage = () =>
      createStorage({
        container: runsContainer,
        hooksByTokenContainer: hooksContainer,
        deploymentId: DEPLOYMENT,
        eventFeedPollIntervalMs: 50,
      });

    it('replays the tail after a slot, then follows new events in slot order', async () => {
      const s = feedStorage();
      const runId = await startRun();
      const seen: string[] = [];
      const unsubscribe = s.events.subscribe!(runId, 1, (event) => seen.push(event.eventType));
      try {
        await waitFor(() => seen.length === 1, 'replayed run_started');
        await s.events.create(runId, {
          eventType: 'step_created',
          correlationId: 'sub-step',
          eventData: { stepName: 's', input: [] },
        });
        await s.events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
        await waitFor(() => seen.length === 3, 'later events');
        expect(seen).toEqual(['run_started', 'step_created', 'run_completed']);
      } finally {
        unsubscribe();
      }
    });

    it('starts from slot 0 and stops after unsubscribe', async () => {
      const s = feedStorage();
      const runId = await startRun();
      const seen: string[] = [];
      const unsubscribe = s.events.subscribe!(runId, 0, (event) => seen.push(event.eventType));
      await waitFor(() => seen.length === 2, 'run_created and run_started');
      expect(seen).toEqual(['run_created', 'run_started']);
      unsubscribe();
      unsubscribe();
      await s.events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(seen).toHaveLength(2);
    });

    it('reports a failing consumer through onError and stops', async () => {
      const s = feedStorage();
      const runId = await startRun();
      const errors: unknown[] = [];
      const unsubscribe = s.events.subscribe!(
        runId,
        0,
        () => {
          throw new Error('consumer failed');
        },
        { onError: (error) => errors.push(error) },
      );
      try {
        await waitFor(() => errors.length === 1, 'onError');
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(errors).toHaveLength(1);
      } finally {
        unsubscribe();
      }
    });
  });

  describe('hookRetention', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const createRetained = (runId: string, hookId: string, token: string, until?: Date) =>
      storage().events.create(runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token, ...(until && { tokenRetentionUntil: until }) },
      });
    const finish = (runId: string) =>
      storage().events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it('keeps a retained hook readable after the run ends and holds its token', async () => {
      const [owner, other] = [await startRun(), await startRun()];
      const token = `hr-held-${n++}`;
      const until = new Date(Date.now() + DAY);
      await createRetained(owner, 'ho', token, until);
      await finish(owner);

      const kept = await storage().hooks.getByToken(token);
      expect(kept.runId).toBe(owner);
      expect(kept.tokenRetentionUntil?.getTime()).toBe(until.getTime());
      expect((await storage().hooks.list({ runId: owner })).data).toHaveLength(1);
      await expect(receive(owner, 'ho', token)).rejects.toThrow();
      const refused = await createRetained(other, 'hx', token);
      expect(refused.event?.eventType).toBe('hook_conflict');
    });

    it('releases a retained token once the retention passes', async () => {
      const [owner, next] = [await startRun(), await startRun()];
      const id = n++;
      const [hookO, hookN] = [`ho-${id}`, `hn-${id}`];
      const token = `hr-passed-${id}`;
      await createRetained(owner, hookO, token, new Date(Date.now() + 1500));
      await finish(owner);
      expect((await storage().hooks.getByToken(token)).runId).toBe(owner);

      await sleep(1700);
      await expect(storage().hooks.getByToken(token)).rejects.toThrow();
      await expect(storage().hooks.get(hookO)).rejects.toThrow();
      expect((await storage().hooks.list({ runId: owner })).data).toHaveLength(0);
      const claimed = await createRetained(next, hookN, token);
      expect(claimed.event?.eventType).toBe('hook_created');
      expect((await storage().hooks.getByToken(token)).runId).toBe(next);
    });

    it('frees the token at once when a retained hook is disposed', async () => {
      const [owner, next] = [await startRun(), await startRun()];
      const token = `hr-disposed-${n++}`;
      await createRetained(owner, 'ho', token, new Date(Date.now() + DAY));
      await storage().events.create(owner, { eventType: 'hook_disposed', correlationId: 'ho' });
      const claimed = await createRetained(next, 'hn', token);
      expect(claimed.event?.eventType).toBe('hook_created');
    });

    it('drops an unretained hook when its run ends', async () => {
      const owner = await startRun();
      const token = `hr-plain-${n++}`;
      await createRetained(owner, 'ho', token);
      await finish(owner);
      await expect(storage().hooks.getByToken(token)).rejects.toThrow();
    });

    it('refuses a retention beyond the world limit', async () => {
      const owner = await startRun();
      await expect(
        createRetained(owner, 'ho', `hr-long-${n++}`, new Date(Date.now() + 31 * DAY)),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('lets a forced claim take a retained hook of a finished run', async () => {
      const [owner, claimer] = [await startRun(), await startRun()];
      const token = `hr-force-${n++}`;
      await createRetained(owner, 'ho', token, new Date(Date.now() + DAY));
      await finish(owner);
      const taken = await createHook(storage(), claimer, 'hc', token, true);
      expect(taken.hook?.claimedFrom?.runId).toBe(owner);
      expect((await storage().hooks.getByToken(token)).runId).toBe(claimer);
    });
  });

  const declared: WorldCapabilities = {
    hookForceClaim: true,
    hookRetention: { active: true },
    atomicStartHook: { active: true },
    inBandFence: true,
    rateLimits: true,
  };
  inBandFenceConformance({
    name: 'azure',
    events: () => storage().events,
    capabilities: () => declared,
    newRunId: () => `wrun_${ulid(Date.now())}`,
    atRunCreation: IN_BAND_SEQ_AT_RUN_CREATION,
    secondEvents: () => newStorage().events,
  });
  const actualNow = Date.now;
  let advanced = 0;
  atomicStartHookConformance({
    name: 'azure',
    storage: () => storage(),
    capabilities: () => declared,
    newRunId: () => `wrun_${ulid(Date.now())}`,
    secondEvents: () => newStorage().events,
    // The token claim and the run commit in different partitions, so a crash
    // between them leaves a claim with no run: stage it with that crash.
    // stageAcceptedRowlessCandidate stays unset: the accepted decision commits
    // in the run's own batch, so an accepted candidate always has its run.
    async stageUnacknowledgedClaim(runId, token) {
      const crashing = newStorage(
        crashOnBatch(runsContainer, createsEvent('run_created')),
        hooksContainer,
      );
      await expect(
        crashing.events.create(runId, {
          eventType: 'run_created',
          eventData: {
            deploymentId: DEPLOYMENT,
            workflowName: `staged-${n++}`,
            input: [],
            startHook: { token },
          },
        }),
      ).rejects.toThrow('simulated crash');
    },
    retentionReadsAdvanceClock: true,
    advanceClock(ms) {
      if (ms === 0) {
        advanced = 0;
        vi.useRealTimers();
      } else {
        advanced += ms;
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(actualNow() + advanced);
      }
    },
  });

  describe('atomicStartHook crash recovery', () => {
    const candidate = (token: string) => ({
      eventType: 'run_created' as const,
      eventData: {
        deploymentId: DEPLOYMENT,
        workflowName: `sh-${n++}`,
        input: [],
        startHook: { token },
      },
    });

    it('lets a fresh instance admit the same candidate after a crash between claim and run', async () => {
      const token = `sh-crash-${n++}`;
      const runId = `wrun_${ulid()}`;
      const crashing = newStorage(
        crashOnBatch(runsContainer, (ops) => createsEvent('run_created')(ops)),
        hooksContainer,
      );
      await expect(crashing.events.create(runId, candidate(token))).rejects.toThrow(
        'simulated crash',
      );
      const retried = await storage().events.create(runId, candidate(token));
      expect(retried.run?.runId).toBe(runId);
      expect(retried.run?.startHook?.token).toBe(token);
      const hook = await storage().hooks.getByToken(token);
      expect(hook.runId).toBe(runId);
    });

    it('holds an orphaned claim against a rival, then gives the token up past the bound', async () => {
      const token = `sh-rival-${n++}`;
      const orphanId = `wrun_${ulid()}`;
      const crashing = newStorage(
        crashOnBatch(runsContainer, (ops) => createsEvent('run_created')(ops)),
        hooksContainer,
      );
      await expect(crashing.events.create(orphanId, candidate(token))).rejects.toThrow(
        'simulated crash',
      );
      await expect(
        storage().events.create(`wrun_${ulid()}`, candidate(token)),
      ).rejects.toMatchObject({ conflictingRunId: orphanId });
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(actualNow() + START_HOOK_CANDIDATE_MAX_AGE_MS + 60_000);
        const rivalId = `wrun_${ulid(Date.now())}`;
        const rival = await storage().events.create(rivalId, candidate(token));
        expect(rival.run?.runId).toBe(rivalId);
        expect((await storage().hooks.getByToken(token)).runId).toBe(rivalId);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
