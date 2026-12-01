/**
 * Real-emulator force-claim tests. The token claim and the run logs sit in
 * different containers, so the takeover is a transfer record on the token
 * document. These tests crash it at each step and finish it from a fresh
 * storage instance.
 */
import { CosmosClient } from '@azure/cosmos';
import type { Container } from '@azure/cosmos';
import { EntityConflictError, HookForceClaimedError } from '@workflow/errors';
import type { Event } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
});
