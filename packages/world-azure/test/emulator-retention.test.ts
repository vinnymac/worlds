/**
 * Real-emulator retention and resume-dedup tests. storage.test.ts covers the
 * same rules against an in-memory mock; here a purge is interrupted partway
 * through by a faulty container and finished by a fresh storage instance.
 * The stream write session tests share the emulator.
 */
import { CosmosClient } from '@azure/cosmos';
import type { Container } from '@azure/cosmos';
import { EntityConflictError } from '@workflow/errors';
import { RETENTION_ATTRIBUTE, RETENTION_ZERO } from '@workflow/world';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStorage } from '../src/storage.js';
import { createStreamer } from '../src/streamer.js';

const IS_WINDOWS = process.platform === 'win32';
const DEPLOYMENT = 'retention-deployment';

/** Fails every purge batch after the first `allowed` ones, as a crash would. */
function crashingContainer(container: Container, allowed: number): Container {
  let purgeBatches = 0;
  const items = new Proxy(container.items, {
    get(target, prop, receiver) {
      if (prop !== 'batch') return Reflect.get(target, prop, receiver);
      return (...args: Parameters<typeof target.batch>) => {
        const [operations] = args;
        const isPurge = operations.every(
          (op) =>
            op.operationType === 'Replace' &&
            'resourceBody' in op &&
            (op.resourceBody as { purged?: unknown }).purged === true,
        );
        if (isPurge && ++purgeBatches > allowed) {
          return Promise.reject(new Error('simulated crash during purge'));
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

describe.skipIf(IS_WINDOWS)('Retention and resume dedup (real Cosmos DB emulator)', () => {
  let emulator: import('@testcontainers/azure-cosmosdb-emulator').StartedAzureCosmosDbEmulatorContainer;
  let client: CosmosClient;
  let runsContainer: Container;
  let hooksContainer: Container;
  let streamsContainer: Container;

  function newStorage(container: Container = runsContainer) {
    const streamer = createStreamer({ streamsContainer });
    const storage = createStorage({
      container,
      hooksByTokenContainer: hooksContainer,
      deploymentId: DEPLOYMENT,
      purgeStreams: (runId) => streamer.purgeRun(runId),
    });
    return { storage, streamer };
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
    const { database } = await client.databases.createIfNotExists({ id: 'retention-db' });
    await Promise.all([
      database.containers.createIfNotExists({
        id: 'workflow_runs',
        partitionKey: { paths: ['/runId'] },
      }),
      database.containers.createIfNotExists({
        id: 'hooks_by_token',
        partitionKey: { paths: ['/token'] },
      }),
      database.containers.createIfNotExists({
        id: 'workflow_streams',
        partitionKey: { paths: ['/streamId'] },
      }),
    ]);
    runsContainer = database.container('workflow_runs');
    hooksContainer = database.container('hooks_by_token');
    streamsContainer = database.container('workflow_streams');
  }, 420_000);

  afterAll(async () => {
    client?.dispose();
    if (emulator) await emulator.stop();
  });

  async function countDocs(runId: string, purged: boolean): Promise<number> {
    const { resources } = await runsContainer.items
      .query<number>(
        {
          query:
            'SELECT VALUE COUNT(1) FROM c WHERE c.runId = @runId AND c.type != "run" AND c.type != "fence" AND ' +
            (purged ? 'IS_DEFINED(c.purged)' : 'NOT IS_DEFINED(c.purged)'),
          parameters: [{ name: '@runId', value: runId }],
        },
        { partitionKey: runId },
      )
      .fetchAll();
    return resources[0] ?? 0;
  }

  async function runDoc(runId: string) {
    const { resource } = await runsContainer.item(`run:${runId}`, runId).read<{
      purgePending?: boolean;
    }>();
    return resource;
  }

  async function seedZeroRetentionRun(
    storage: ReturnType<typeof createStorage>,
    stepCount: number,
  ) {
    const created = await storage.events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: DEPLOYMENT,
        workflowName: 'retention-workflow',
        input: ['secret-input'],
        attributes: { [RETENTION_ATTRIBUTE]: RETENTION_ZERO },
        allowReservedAttributes: true as const,
      },
    });
    const runId = created.run?.runId;
    if (!runId) throw new Error('run not created');
    await storage.events.create(runId, { eventType: 'run_started' });
    for (let i = 0; i < stepCount; i++) {
      await storage.events.create(runId, {
        eventType: 'step_created',
        correlationId: `step-${i}`,
        eventData: { stepName: 'work', input: [`step-secret-${i}`] },
      });
    }
    return runId;
  }

  it('finishes a purge interrupted partway through, from a fresh storage instance', async () => {
    const crashed = newStorage(crashingContainer(runsContainer, 1));
    // Two full purge pages of steps, so the crash lands between batches.
    const runId = await seedZeroRetentionRun(crashed.storage, 120);
    await crashed.streamer.streams.write(runId, 'out', 'stream-secret');

    await expect(
      crashed.storage.events.create(runId, { eventType: 'run_completed', eventData: {} }),
    ).rejects.toThrow('simulated crash during purge');

    // Partway: some payloads are scrubbed, others are not, and the run is flagged.
    expect(await countDocs(runId, true)).toBeGreaterThan(0);
    expect(await countDocs(runId, false)).toBeGreaterThan(0);
    expect((await runDoc(runId))?.purgePending).toBe(true);

    // A new process starts from nothing but the stored state.
    const fresh = newStorage();
    expect(await fresh.storage.resumePendingPurges()).toBeGreaterThanOrEqual(1);

    expect(await countDocs(runId, false)).toBe(0);
    expect((await runDoc(runId))?.purgePending).toBeUndefined();
    const log = (await fresh.storage.events.list({ runId })).data;
    expect(JSON.stringify(log.map((e) => ('eventData' in e ? e.eventData : null)))).not.toMatch(
      /step-secret|secret-input/,
    );
    const step = await fresh.storage.steps.get(runId, 'step-5');
    expect(step.input).toBeUndefined();
    const chunks = await fresh.streamer.streams.getChunks(runId, 'out');
    expect(chunks.data).toHaveLength(0);

    // Nothing is left to finish.
    expect(await fresh.storage.resumePendingPurges()).toBe(0);
  });

  describe('hook_received resume dedup', () => {
    async function runWithHook(storage: ReturnType<typeof createStorage>, token: string) {
      const created = await storage.events.create(null, {
        eventType: 'run_created',
        eventData: { deploymentId: DEPLOYMENT, workflowName: 'resume-workflow', input: [] },
      });
      const runId = created.run?.runId;
      if (!runId) throw new Error('run not created');
      await storage.events.create(runId, { eventType: 'run_started' });
      await storage.events.create(runId, {
        eventType: 'hook_created',
        correlationId: 'hook-r',
        eventData: { token },
      });
      return runId;
    }
    const received = (token: string) =>
      ({
        eventType: 'hook_received' as const,
        correlationId: 'hook-r',
        eventData: { token, payload: new Uint8Array([9]) },
      }) as const;

    it('collapses concurrent deliveries of one resumeId onto one event', async () => {
      const { storage } = newStorage();
      const runId = await runWithHook(storage, 'dedup-concurrent');
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          storage.events.create(runId, received('dedup-concurrent'), { resumeId: 'resume-c' }),
        ),
      );
      expect(new Set(results.map((r) => r.event?.eventId)).size).toBe(1);
      const log = (await storage.events.list({ runId })).data;
      expect(log.filter((e) => e.eventType === 'hook_received')).toHaveLength(1);
    });

    it('answers a committed resume from a fresh instance after the run ended', async () => {
      const first = newStorage();
      const runId = await runWithHook(first.storage, 'dedup-ended');
      const committed = await first.storage.events.create(runId, received('dedup-ended'), {
        resumeId: 'resume-x',
        resumePayloadDigest: 'digest-a',
      });
      await first.storage.events.create(runId, { eventType: 'run_completed', eventData: {} });

      const second = newStorage();
      const again = await second.storage.events.create(runId, received('dedup-ended'), {
        resumeId: 'resume-x',
        resumePayloadDigest: 'digest-a',
      });
      expect(again.event?.eventId).toBe(committed.event?.eventId);

      await expect(
        second.storage.events.create(runId, received('dedup-ended'), {
          resumeId: 'resume-x',
          resumePayloadDigest: 'digest-b',
        }),
      ).rejects.toSatisfy((err) => EntityConflictError.is(err));

      const log = (await second.storage.events.list({ runId })).data;
      expect(log.filter((e) => e.eventType === 'hook_received')).toHaveLength(1);
    });
  });
  describe('runs that share a stream name', () => {
    const text = (chunks: { data: Uint8Array }[]) =>
      chunks.map((chunk) => Buffer.from(chunk.data).toString());

    async function seed(runId: string, name: string, tag: string) {
      const { streamer } = newStorage();
      await streamer.streams.write(runId, name, `${tag}-1`);
      await streamer.streams.write(runId, name, `${tag}-2`);
      await streamer.streams.close(runId, name);
      return streamer;
    }

    it('keeps reads, info and listing scoped to the run', async () => {
      const streamer = await seed('wrun_share_a', 'shared', 'a');
      await seed('wrun_share_b', 'shared', 'b');
      expect(text((await streamer.streams.getChunks('wrun_share_a', 'shared')).data)).toEqual([
        'a-1',
        'a-2',
      ]);
      expect(text((await streamer.streams.getChunks('wrun_share_b', 'shared')).data)).toEqual([
        'b-1',
        'b-2',
      ]);
      expect(await streamer.streams.getInfo('wrun_share_a', 'shared')).toEqual({
        tailIndex: 1,
        done: true,
      });
      const live: string[] = [];
      const reader = (await streamer.streams.get('wrun_share_b', 'shared')).getReader();
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        live.push(Buffer.from(r.value).toString());
      }
      expect(live).toEqual(['b-1', 'b-2']);
    });

    it('purging one run leaves the other run chunks readable, in either order', async () => {
      const streamer = await seed('wrun_purge_a', 'shared', 'a');
      await seed('wrun_purge_b', 'shared', 'b');

      await streamer.purgeRun('wrun_purge_a');
      expect((await streamer.streams.getChunks('wrun_purge_a', 'shared')).data).toHaveLength(0);
      expect(text((await streamer.streams.getChunks('wrun_purge_b', 'shared')).data)).toEqual([
        'b-1',
        'b-2',
      ]);

      await streamer.purgeRun('wrun_purge_b');
      expect((await streamer.streams.getChunks('wrun_purge_b', 'shared')).data).toHaveLength(0);
      expect((await streamer.streams.getChunks('wrun_purge_a', 'shared')).data).toHaveLength(0);
    });

    it('still honors a purge marker stored under the bare legacy id', async () => {
      const streamer = await seed('wrun_legacy_a', 'shared', 'a');
      await seed('wrun_legacy_b', 'shared', 'b');
      await streamsContainer.items.create({
        id: 'chnk_00000000000000000000000000',
        streamId: 'shared',
        runId: 'wrun_legacy_a',
        chunkId: 'chnk_00000000000000000000000000',
        chunkData: '',
        eof: true,
        createdAt: new Date().toISOString(),
      });
      expect((await streamer.streams.getChunks('wrun_legacy_a', 'shared')).data).toHaveLength(0);
      expect(text((await streamer.streams.getChunks('wrun_legacy_b', 'shared')).data)).toEqual([
        'b-1',
        'b-2',
      ]);
      await streamer.purgeRun('wrun_legacy_b');
      expect((await streamer.streams.getChunks('wrun_legacy_b', 'shared')).data).toHaveLength(0);
    });
  });

  describe('streams.createWriteSession', () => {
    /** Applies the first stream batch, then reports it as failed: the reply was lost. */
    function loseFirstReply(container: Container): Container {
      let armed = true;
      const items = new Proxy(container.items, {
        get(target, prop, receiver) {
          if (prop !== 'batch') return Reflect.get(target, prop, receiver);
          return async (...args: Parameters<typeof target.batch>) => {
            const response = await target.batch(...args);
            if (!armed) return response;
            armed = false;
            throw new Error('simulated lost reply');
          };
        },
      });
      return new Proxy(container, {
        get(target, prop, receiver) {
          return prop === 'items' ? items : Reflect.get(target, prop, receiver);
        },
      });
    }
    const text = (chunks: { data: Uint8Array }[]) =>
      chunks.map((chunk) => Buffer.from(chunk.data).toString());
    let n = 0;

    it('stores groups in order across batch limits and closes the stream', async () => {
      const runId = `wrun_session_${n++}`;
      const { streamer } = newStorage();
      const session = streamer.streams.createWriteSession!(runId, `${runId}-out`, {
        writerId: 'wrtr_test',
      });
      const first = Array.from({ length: 250 }, (_, i) => `a${i}`);
      await session.write(0, first);
      await session.write(250, ['b0', 'b1']);
      await session.close();
      const info = await streamer.streams.getInfo(runId, `${runId}-out`);
      expect(info.done).toBe(true);
      const read = await streamer.streams.getChunks(runId, `${runId}-out`, { limit: 1000 });
      expect(text(read.data)).toEqual([...first, 'b0', 'b1']);
    });

    it('stores a retried group once when the first attempt committed', async () => {
      const runId = `wrun_session_${n++}`;
      const flaky = createStreamer({ streamsContainer: loseFirstReply(streamsContainer) });
      const session = flaky.streams.createWriteSession!(runId, `${runId}-retry`, {
        writerId: 'wrtr_test',
      });
      await expect(session.write(0, ['x', 'y'])).rejects.toThrow('simulated lost reply');
      await session.write(0, ['x', 'y']);
      await session.write(2, ['z']);
      await session.write(0, ['x', 'y']);
      const read = await newStorage().streamer.streams.getChunks(runId, `${runId}-retry`);
      expect(text(read.data)).toEqual(['x', 'y', 'z']);
    });

    it('refuses a gap and a write after close', async () => {
      const runId = `wrun_session_${n++}`;
      const session = newStorage().streamer.streams.createWriteSession!(runId, `${runId}-gap`, {
        writerId: 'wrtr_test',
      });
      await expect(session.write(3, ['late'])).rejects.toThrow('Expected stream chunk sequence 0');
      await session.close();
      await expect(session.write(0, ['after'])).rejects.toThrow('closed');
    });
  });
});
