/**
 * Late wait completion and the wait_created terminal race on the real Cosmos DB
 * emulator, where the run document's ETag and the in-band count are real.
 */
import { CosmosClient } from '@azure/cosmos';
import type { Container } from '@azure/cosmos';
import { EntityConflictError } from '@workflow/errors';
import { eventIdToSlot } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStorage } from '../src/storage.js';

const IS_WINDOWS = process.platform === 'win32';
const DEPLOYMENT = 'late-wait-deployment';
const SPEC_9 = 9;

type Operation = { operationType: string; resourceBody?: Record<string, unknown> };
type Events = ReturnType<typeof createStorage>['events'];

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

describe.skipIf(IS_WINDOWS)('late wait completion (real Cosmos DB emulator)', () => {
  let emulator: import('@testcontainers/azure-cosmosdb-emulator').StartedAzureCosmosDbEmulatorContainer;
  let client: CosmosClient;
  let runsContainer: Container;
  let hooksContainer: Container;
  let events: Events;

  function newStorage(runs: Container = runsContainer) {
    return createStorage({
      container: runs,
      hooksByTokenContainer: hooksContainer,
      deploymentId: DEPLOYMENT,
    });
  }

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
    const { database } = await client.databases.createIfNotExists({ id: 'late-wait-db' });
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

  async function createRun(specVersion: number, target: Events = events): Promise<string> {
    const result = await target.create(null, {
      eventType: 'run_created',
      specVersion,
      eventData: { deploymentId: DEPLOYMENT, workflowName: 'late-wait', input: [] },
    });
    if (!result.run) throw new Error('Expected a run');
    return result.run.runId;
  }

  async function snapshot(runId: string) {
    const snap = (await events.list({ runId })).snapshot;
    if (!snap) throw new Error('Expected a fenced run');
    return snap;
  }

  const inBand = async (runId: string) => ({
    inBand: true,
    expectedSeqInBand: (await snapshot(runId)).seqInBand,
  });

  async function slotsOf(runId: string, eventType: string): Promise<number[]> {
    const page = await events.list({ runId, pagination: { sortOrder: 'asc', limit: 100 } });
    return page.data
      .filter((e) => e.eventType === eventType)
      .map((e) => eventIdToSlot(e.eventId) ?? Number.NaN);
  }

  /** A run that ended while its wait was still pending. */
  async function endedRunWithWait(specVersion: number, correlationId: string) {
    const runId = await createRun(specVersion);
    await events.create(runId, { eventType: 'run_started' });
    await events.create(
      runId,
      { eventType: 'wait_created', correlationId, eventData: { resumeAt: new Date() } },
      specVersion >= SPEC_9 ? await inBand(runId) : undefined,
    );
    await events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
    return runId;
  }

  it('appends a valid in-band completion at the next slot', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w1');
    const { seq } = await snapshot(runId);

    const result = await events.create(
      runId,
      { eventType: 'wait_completed', correlationId: 'w1' },
      await inBand(runId),
    );

    expect(eventIdToSlot(result.event?.eventId ?? '')).toBe(seq + 1);
    expect(await slotsOf(runId, 'wait_completed')).toEqual([seq + 1]);
    expect((await events.list({ runId })).snapshot?.seq).toBe(seq + 1);
  });

  it('refuses a duplicate late completion', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w2');
    await events.create(
      runId,
      { eventType: 'wait_completed', correlationId: 'w2' },
      await inBand(runId),
    );
    await expect(
      events.create(
        runId,
        { eventType: 'wait_completed', correlationId: 'w2' },
        await inBand(runId),
      ),
    ).rejects.toSatisfy((err) => EntityConflictError.is(err));
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(1);
  });

  it('refuses a duplicate of a completion written while the run was live', async () => {
    const runId = await createRun(SPEC_9);
    await events.create(runId, { eventType: 'run_started' });
    await events.create(
      runId,
      { eventType: 'wait_created', correlationId: 'w3', eventData: { resumeAt: new Date() } },
      await inBand(runId),
    );
    await events.create(
      runId,
      { eventType: 'wait_completed', correlationId: 'w3' },
      await inBand(runId),
    );
    await events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
    await expect(
      events.create(
        runId,
        { eventType: 'wait_completed', correlationId: 'w3' },
        await inBand(runId),
      ),
    ).rejects.toSatisfy((err) => EntityConflictError.is(err));
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(1);
  });

  it('lets exactly one of two racing late completions commit', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w4');
    const fence = await inBand(runId);
    const results = await Promise.allSettled([
      events.create(runId, { eventType: 'wait_completed', correlationId: 'w4' }, fence),
      events.create(runId, { eventType: 'wait_completed', correlationId: 'w4' }, fence),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(1);
  });

  it('refuses a stale fence with 412 and writes nothing', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w5');
    const before = await snapshot(runId);
    await expect(
      events.create(
        runId,
        { eventType: 'wait_completed', correlationId: 'w5' },
        { inBand: true, expectedSeqInBand: before.seqInBand + 1 },
      ),
    ).rejects.toMatchObject({ name: 'InBandSupersededError', status: 412 });
    expect(await snapshot(runId)).toEqual(before);
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(0);
  });

  it('refuses an out-of-band completion with 409 and consumes no slot', async () => {
    const runId = await endedRunWithWait(SPEC_9, 'w6');
    const before = await snapshot(runId);
    await expect(
      events.create(runId, { eventType: 'wait_completed', correlationId: 'w6' }),
    ).rejects.toMatchObject({ status: 409, code: 'wait-completion-in-band-only' });
    expect(await snapshot(runId)).toEqual(before);
  });

  it('keeps refusing a completion on a terminal spec 8 run', async () => {
    const runId = await endedRunWithWait(8, 'w7');
    await expect(
      events.create(runId, { eventType: 'wait_completed', correlationId: 'w7' }),
    ).rejects.toSatisfy((err) => EntityConflictError.is(err));
    expect(await slotsOf(runId, 'wait_completed')).toHaveLength(0);
  });

  it('refuses a wait_created that a terminal transition beats to the commit', async () => {
    const runId = await createRun(SPEC_9);
    await events.create(runId, { eventType: 'run_started' });
    const gate = pauseOn(runsContainer, (ops) =>
      ops.some((op) => op.operationType === 'Create' && op.resourceBody?.type === 'wait'),
    );
    const racing = newStorage(gate.container).events;

    const create = racing.create(
      runId,
      { eventType: 'wait_created', correlationId: 'raced', eventData: { resumeAt: new Date() } },
      await inBand(runId),
    );
    const settled = create.then(
      () => undefined,
      (error: unknown) => error,
    );
    await gate.arrived;
    await events.create(runId, { eventType: 'run_completed', eventData: { output: [] } });
    gate.release();

    expect(EntityConflictError.is(await settled)).toBe(true);
    expect(await slotsOf(runId, 'wait_created')).toHaveLength(0);
  });
});
