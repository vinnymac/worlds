import { atomicStartHookConformance } from '@workflow/world/test-support/atomic-start-hook-conformance.js';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import type { WorkflowRun, Step } from '@workflow/world';
import {
  eventIdToSlot,
  slotToEventId,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_MAX_SUPPORTED,
} from '@workflow/world';
import { connect } from '@nats-io/transport-node';
import { jetstream } from '@nats-io/jetstream';
import { Bucket, Kvm } from '@nats-io/kv';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, test, vi } from 'vitest';
import {
  describeStorageContract,
  expectEventType,
  expectRejectedWith,
} from '@fantasticfour/testing';
import { parse, stringify } from '@fantasticfour/shared';
import { createWorld } from '../src/index.js';
import {
  appendEventAtNextSlot,
  ensureCreationEvent,
  findCreationEvent,
  type CreationEventDeps,
  type EventLogBuckets,
  type StoredEventShape,
} from '../src/storage.js';

describe('Storage (NATS JetStream integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedTestContainer;
  let world: ReturnType<typeof createWorld>;
  let natsUrl: string;

  let peer: ReturnType<typeof createWorld>;

  it('keeps a valid wait completion appendable after termination', async () => {
    for (const specVersion of [8, 9]) {
      const { run } = await world.events.create(null, {
        eventType: 'run_created',
        specVersion,
        eventData: { workflowName: 'late-wait', deploymentId: 'd', input: [] },
      });
      if (!run) throw new Error('Missing run');
      const id = run.runId;
      const createWait = {
        eventType: 'wait_created' as const,
        correlationId: 'late',
        eventData: { resumeAt: new Date() },
      };
      await world.events.create(id, createWait);
      await Promise.allSettled([
        world.events.create(id, { eventType: 'run_cancelled' }),
        world.events.create(id, { ...createWait, correlationId: 'racing' }),
      ]);
      const before = await world.events.list({ runId: id });
      const end = before.data.findIndex((e) => e.eventType === 'run_cancelled');
      expect(end).toBeGreaterThan(0);
      expect(before.data.slice(end + 1).some((e) => e.eventType === 'wait_created')).toBe(false);
      await expect(
        world.events.create(id, { ...createWait, correlationId: 'after' }),
      ).rejects.toThrow();
      const complete = {
        eventType: 'wait_completed' as const,
        correlationId: 'late',
        eventData: {},
      };
      const fence = { inBand: true as const, expectedSeqInBand: 1 };
      if (specVersion === 8) {
        await expect(world.events.create(id, complete, fence)).rejects.toThrow();
        continue;
      }
      await expect(world.events.create(id, complete)).rejects.toMatchObject({
        status: 409,
        code: 'wait-completion-in-band-only',
      });
      await expect(
        world.events.create(id, complete, { ...fence, expectedSeqInBand: 0 }),
      ).rejects.toMatchObject({ status: 412 });
      const result = await world.events.create(id, complete, fence);
      expect(result.event?.eventId).toBe(slotToEventId(before.data.length + 1));
      await expect(
        world.events.create(id, complete, { ...fence, expectedSeqInBand: 2 }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
      expect((await world.events.list({ runId: id })).data).toHaveLength(before.data.length + 1);
    }
  });

  it('returns one committed hook delivery to concurrent writers and retries', async () => {
    const { run } = await world.events.create(null, {
      eventType: 'run_created',
      eventData: { workflowName: 'resume', deploymentId: 'd', input: [] },
    });
    if (!run) throw new Error('Missing run');
    const id = run.runId;
    const hook = 'hook_' + crypto.randomUUID();
    await world.events.create(id, {
      eventType: 'hook_created',
      correlationId: hook,
      eventData: { token: hook },
    });
    const receive = {
      eventType: 'hook_received' as const,
      correlationId: hook,
      eventData: { payload: [] },
    };
    const params = { resumeId: 'delivery', resumePayloadDigest: 'digest' };
    const ids = await Promise.all(
      [world, peer].map(async (w) => (await w.events.create(id, receive, params)).event?.eventId),
    );
    expect(ids).toEqual([slotToEventId(3), slotToEventId(3)]);
    await world.events.create(id, { eventType: 'hook_disposed', correlationId: hook });
    expect((await peer.events.create(id, receive, params)).event?.eventId).toBe(ids[0]);
    await expect(
      world.events.create(id, receive, { ...params, resumePayloadDigest: 'other' }),
    ).rejects.toMatchObject({ name: 'EntityConflictError' });
    const events = (await world.events.list({ runId: id })).data.filter(
      (e) => e.eventType === 'hook_received',
    );
    expect(events).toMatchObject([{ resumeId: 'delivery' }]);
  });

  it('recovers an interrupted resume and keeps the terminal hook until expiry', async () => {
    expect(world.capabilities?.hookRetention?.active).toBe(true);
    expect(world.capabilities?.hookResumeDedup).toBe(true);
    const { run } = await world.events.create(null, {
      eventType: 'run_created',
      eventData: { workflowName: 'fault', deploymentId: 'd', input: [] },
    });
    if (!run) throw new Error('Missing run');
    const id = run.runId;
    const token = 'retained-' + id;
    const until = new Date(Date.now() + 60000);
    await world.events.create(id, {
      eventType: 'hook_created',
      correlationId: token,
      eventData: { token, tokenRetentionUntil: until },
    });
    const receive = {
      eventType: 'hook_received' as const,
      correlationId: token,
      eventData: { payload: [] },
    };
    const params = { resumeId: 'retry', resumePayloadDigest: 'digest' };
    const create = Bucket.prototype.create;
    const fault = vi.spyOn(Bucket.prototype, 'create').mockImplementation(function (
      this: Bucket,
      ...args
    ) {
      if (args[0].endsWith('.hook_resume')) throw new Error('lost resume reply');
      return create.apply(this, args);
    });
    try {
      await expect(world.events.create(id, receive, params)).rejects.toThrow('lost resume reply');
    } finally {
      fault.mockRestore();
    }
    expect((await peer.events.create(id, receive, params)).event?.eventId).toBe(slotToEventId(3));
    await peer.events.create(id, { eventType: 'run_cancelled' });
    expect((await world.hooks.getByToken(token)).runId).toBe(id);
    await expect(world.events.create(id, receive)).rejects.toThrow();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(+until + 1);
      await expect(peer.hooks.getByToken(token)).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts dynamic source through the runtime capability gate', async () => {
    vi.stubEnv('WORKFLOW_EXPERIMENTAL_DYNAMIC_WORKFLOWS', '1');
    try {
      const { start } = await import('workflow/api');
      const run = await start('async function workflow() { "use workflow"; return 42 }', [], {
        world,
        experimental_dynamic: { steps: { greet: { stepId: 'step//test//greet' } } },
      });
      expect(
        (await world.runs.get(run.runId, { resolveData: 'all' })).dynamicWorkflowCode,
      ).toBeInstanceOf(Uint8Array);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  atomicStartHookConformance({
    name: 'JetStream',
    storage: () => world,
    secondEvents: () => peer.events,
    capabilities: () => world.capabilities,
    newRunId: () => 'wrun_' + ulid(),
    retentionReadsAdvanceClock: true,
    advanceClock(ms) {
      if (!ms) vi.useRealTimers();
      else {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + ms);
      }
    },
    async stageUnacknowledgedClaim(runId, token) {
      const write = Bucket.prototype.create;
      const fault = vi.spyOn(Bucket.prototype, 'create').mockImplementation(async function (
        this: Bucket,
        key,
        ...args
      ) {
        const result = await write.call(this, key, ...args);
        if (args[0] === '$' + runId) throw new Error('lost start claim reply');
        return result;
      });
      try {
        await expect(
          world.events.create(runId, {
            eventType: 'run_created',
            eventData: {
              workflowName: 'fault',
              deploymentId: 'd',
              input: [],
              startHook: { token },
            },
          }),
        ).rejects.toThrow('lost start claim reply');
      } finally {
        fault.mockRestore();
      }
    },
  });
  it('ordinary and start-hook creators agree on slot one', async () => {
    for (let index = 0; index < 12; index++) {
      const id = 'wrun_' + ulid();
      const token = 'race:' + id;
      const ordinary = {
        eventType: 'run_created' as const,
        eventData: { workflowName: 'race', deploymentId: 'd', input: [] },
      };
      const start = { ...ordinary, eventData: { ...ordinary.eventData, startHook: { token } } };
      await Promise.allSettled([world.events.create(id, ordinary), peer.events.create(id, start)]);
      const run = await world.runs.get(id);
      if (run.startHook) {
        expect((await peer.hooks.getByToken(token)).runId).toBe(id);
        expect((await world.events.create(id, start)).run?.startHook?.token).toBe(token);
      } else
        await expect(world.events.create(id, start)).rejects.toMatchObject({
          reason: 'ordinary_run',
        });
      expect((await peer.events.list({ runId: id })).data).toHaveLength(1);
    }
  });
  it('recovers admission after each acknowledged KV write loses its reply', async () => {
    const put = Bucket.prototype._put;
    for (let faultAt = 1; ; faultAt++) {
      const id = 'wrun_' + ulid();
      const token = 'fault:' + id;
      const request = {
        eventType: 'run_created' as const,
        eventData: { workflowName: 'fault', deploymentId: 'd', input: [], startHook: { token } },
      };
      let writes = 0;
      const fault = vi.spyOn(Bucket.prototype, '_put').mockImplementation(async function (
        this: Bucket,
        ...args
      ) {
        const revision = await put.call(this, ...args);
        if (++writes === faultAt) throw new Error('lost KV reply');
        return revision;
      });
      try {
        await world.events.create(id, request);
      } catch (error) {
        expect(error).toMatchObject({ message: 'lost KV reply' });
      } finally {
        fault.mockRestore();
      }
      expect((await peer.events.create(id, request)).run?.startHook?.token).toBe(token);
      expect((await peer.events.list({ runId: id })).data).toHaveLength(1);
      expect((await peer.hooks.getByToken(token)).runId).toBe(id);
      if (writes < faultAt) break;
    }
  });
  it('finishes a force transfer after every KV mutation loses its reply', async () => {
    const put = Bucket.prototype._put;
    const del = Bucket.prototype._deleteOrPurge;
    for (let faultAt = 1; ; faultAt++) {
      const victim = (await createRun()).runId;
      const winner = (await createRun()).runId;
      const token = 'transfer:' + victim;
      const oldId = 'hook_' + ulid();
      const newId = 'hook_' + ulid();
      await world.events.create(victim, {
        eventType: 'hook_created',
        correlationId: oldId,
        eventData: { token },
      });
      const request = {
        eventType: 'hook_created' as const,
        correlationId: newId,
        eventData: { force: true, token },
      };
      let writes = 0;
      let journalWritten = false;
      const interrupt = () => {
        if (++writes === faultAt) throw new Error('lost transfer reply');
      };
      const puts = vi.spyOn(Bucket.prototype, '_put').mockImplementation(async function (
        this: Bucket,
        ...args
      ) {
        const result = await put.call(this, ...args);
        if (this.bucket === 'test_transfers') journalWritten = true;
        interrupt();
        return result;
      });
      const deletes = vi
        .spyOn(Bucket.prototype, '_deleteOrPurge')
        .mockImplementation(async function (this: Bucket, ...args) {
          await del.call(this, ...args);
          interrupt();
        });
      try {
        await world.events.create(winner, request);
      } catch (error) {
        expect(error).toMatchObject({ message: 'lost transfer reply' });
      } finally {
        puts.mockRestore();
        deletes.mockRestore();
      }
      if (journalWritten) {
        if (faultAt % 3 === 0) await peer.events.list({ runId: victim });
        if (faultAt % 3 === 1) await peer.events.list({ runId: winner });
        expect((await peer.hooks.getByToken(token)).hookId).toBe(newId);
      }
      expect((await peer.events.create(winner, request)).hook?.claimedFrom?.runId).toBe(victim);
      expect((await peer.hooks.getByToken(token)).hookId).toBe(newId);
      await expect(
        peer.events.create(victim, {
          eventType: 'hook_received',
          correlationId: oldId,
          eventData: { payload: [] },
        }),
      ).rejects.toMatchObject({ name: 'HookForceClaimedError', claimedByRunId: winner });
      expect(
        (await peer.events.list({ runId: victim })).data.filter(
          (e) => e.eventType === 'hook_disposed',
        ),
      ).toHaveLength(1);
      expect(
        (await peer.events.list({ runId: winner })).data.filter(
          (e) => e.eventType === 'hook_created',
        ),
      ).toHaveLength(1);
      if (writes < faultAt) break;
    }
  }, 60000);
  it('never disposes the victim when a terminal writer wins the destination slot', async () => {
    for (let iteration = 0; iteration < 10; iteration++) {
      const victim = (await createRun()).runId;
      const winner = (await createRun()).runId;
      const token = 'race:' + winner;
      await world.events.create(victim, {
        eventType: 'hook_created',
        correlationId: 'hook_' + ulid(),
        eventData: { token },
      });
      await Promise.allSettled([
        world.events.create(winner, {
          eventType: 'hook_created',
          correlationId: 'hook_' + ulid(),
          eventData: { token, force: true },
        }),
        peer.events.create(winner, { eventType: 'run_cancelled' }),
      ]);
      const events = (await peer.events.list({ runId: winner })).data;
      const terminal = events.findIndex((e) => e.eventType === 'run_cancelled');
      expect(terminal).toBeGreaterThan(-1);
      const creation = events.findIndex((e) => e.eventType === 'hook_created');
      expect(creation).toBeLessThan(terminal);
      const disposed = (await peer.events.list({ runId: victim })).data.filter(
        (e) => e.eventType === 'hook_disposed',
      );
      expect(disposed).toHaveLength(creation < 0 ? 0 : 1);
      if (creation < 0) expect((await peer.hooks.getByToken(token)).runId).toBe(victim);
    }
  });
  it('finishes the winner creation before cancellation when the victim disposal reply stalls', async () => {
    const victim = (await createRun()).runId;
    const winner = (await createRun()).runId;
    const token = 'boundary:' + victim;
    const oldId = 'hook_' + ulid(),
      newId = 'hook_' + ulid();
    await world.events.create(victim, {
      eventType: 'hook_created',
      correlationId: oldId,
      eventData: { token },
    });
    let pause = true;
    let announce!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>((resolve) => {
      announce = resolve;
    });
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const put = Bucket.prototype._put;
    const fault = vi.spyOn(Bucket.prototype, '_put').mockImplementation(async function (
      this: Bucket,
      key,
      value,
      ...args
    ) {
      const result = await put.call(this, key, value, ...args);
      if (
        pause &&
        key.startsWith(victim + '.evnt_') &&
        typeof value === 'string' &&
        parse<StoredEventShape>(value).eventType === 'hook_disposed'
      ) {
        pause = false;
        announce();
        await released;
      }
      return result;
    });
    const transfer = world.events
      .create(winner, {
        eventType: 'hook_created',
        correlationId: newId,
        eventData: { token, force: true },
      })
      .catch((error) => error);
    try {
      await reached;
      await peer.events.create(winner, { eventType: 'run_cancelled' });
      const page = await peer.events.list({ runId: winner, pagination: { sortOrder: 'asc' } });
      expect(page.data.slice(-2).map((e) => e.eventType)).toEqual([
        'hook_created',
        'run_cancelled',
      ]);
      await expect(peer.hooks.getByToken(token)).rejects.toMatchObject({
        name: 'HookNotFoundError',
      });
    } finally {
      resume();
      await transfer;
      fault.mockRestore();
    }
  });
  inBandFenceConformance({
    name: 'JetStream',
    events: () => world.events,
    secondEvents: () => peer.events,
    capabilities: () => world.capabilities,
    newRunId: () => null,
    atRunCreation: 1,
  });
  describeStorageContract(() => world);

  it('recovers a rate receipt before another run reserves the same key', async () => {
    const makeRun = async () =>
      (
        await world.events.create(null, {
          eventType: 'run_created',
          specVersion: 10,
          eventData: { workflowName: 'rate', deploymentId: 'd', input: [] },
        })
      ).run!.runId;
    const a = await makeRun();
    const b = await makeRun();
    const key = '$tenant.' + a;
    const call = (correlationId: string) => ({
      eventType: 'rate_created' as const,
      correlationId,
      eventData: {
        key,
        limit: 1,
        periodMs: 60_000,
        allowReservedKey: true as const,
        expiresAt: new Date(Date.now() + 90000),
      },
    });
    const options = { inBand: true, expectedSeqInBand: 1 };
    const update = Bucket.prototype.update;
    const fault = vi.spyOn(Bucket.prototype, 'update').mockImplementation(function (
      this: Bucket,
      ...args
    ) {
      if (this.bucket === 'test_events' && args[0].startsWith(a + '.'))
        throw new Error('receipt copy interrupted');
      return update.apply(this, args);
    });
    try {
      await expect(world.events.create(a, call('first'), options)).rejects.toThrow(
        'receipt copy interrupted',
      );
    } finally {
      fault.mockRestore();
    }
    const next = await peer.events.create(b, call('second'), options);
    expect(next.event).toMatchObject({ eventType: 'rate_created', eventData: { key } });
    expect(next.event).not.toHaveProperty('eventData.allowReservedKey');
    const history = await peer.events.list({ runId: a });
    expect(history.data.map((e) => e.eventType)).toEqual(['run_created', 'rate_acquired']);
    expect(history.snapshot).toEqual({ seq: 2, seqInBand: 2 });
    await expect(world.events.create(a, call('stale'), options)).rejects.toMatchObject({
      name: 'InBandSupersededError',
    });
    await expect(
      peer.events.create(
        b,
        { eventType: 'rate_acquired', correlationId: 'second', eventData: { createdSlot: 2 } },
        { inBand: true, expectedSeqInBand: 2 },
      ),
    ).rejects.toMatchObject({ name: 'TooEarlyError' });
  });

  it('refuses out-of-band rate events without consuming a slot', async () => {
    const created = await world.events.create(null, {
      eventType: 'run_created',
      eventData: { deploymentId: 'deployment', workflowName: 'rate', input: [] },
    });
    const runId = created.run!.runId;
    await expect(
      world.events.create(runId, {
        eventType: 'rate_acquired',
        correlationId: 'call',
        eventData: { createdSlot: 1 },
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect((await world.events.list({ runId })).data).toHaveLength(1);
  });

  async function createRun(workflowName = 'test-workflow'): Promise<WorkflowRun> {
    const result = await world.events.create(null, {
      eventType: 'run_created',
      specVersion: 8,
      eventData: {
        deploymentId: 'test-deployment',
        workflowName,
        input: [],
      },
    });
    if (!result.run) throw new Error('Expected run to be created');
    return result.run;
  }

  async function createStep(runId: string, stepId = 'step-123'): Promise<Step> {
    const result = await world.events.create(runId, {
      eventType: 'step_created',
      correlationId: stepId,
      eventData: { stepName: 'test-step', input: ['input1'] },
    });
    if (!result.step) throw new Error('Expected step to be created');
    return result.step;
  }

  beforeAll(async () => {
    container = await new GenericContainer('nats:2.15-alpine')
      .withExposedPorts(4222)
      .withCommand(['-js'])
      .start();

    const host = container.getHost();
    const port = container.getMappedPort(4222);
    natsUrl = `${host}:${port}`;
    world = createWorld({ nats: natsUrl, keyPrefix: 'test_' });
    peer = createWorld({ nats: natsUrl, keyPrefix: 'test_' });
    await world.start();
  }, 120_000);

  afterAll(async () => {
    await peer?.close();
    await world?.close();
    await container?.stop();
  });

  it('reports ordered bulk cancellation outcomes and cancels a run once', async () => {
    const run = await createRun();
    const results = await world.runs.cancelMany!({
      runIds: [run.runId, 'missing-bulk'],
      cancelReason: 'bulk test',
    });
    expect(results.results.map((r) => r.outcome)).toEqual(['cancelled', 'not_found']);
    expect(results.summary).toMatchObject({ requested: 2, cancelled: 1, notFound: 1 });
    const repeated = await world.runs.cancelMany!({ runIds: [run.runId] });
    expect(repeated.summary.alreadyCancelled).toBe(1);
    expect(
      (await world.events.list({ runId: run.runId })).data.filter(
        (e) => e.eventType === 'run_cancelled',
      ),
    ).toHaveLength(1);
  });
  it('returns ordered bulk snapshots including repeated and missing ids', async () => {
    const run = await createRun();
    const rows = await world.runs.getMany!([run.runId, 'missing', run.runId], {
      resolveData: 'none',
    });
    expect(rows.map((row) => row?.runId ?? null)).toEqual([run.runId, null, run.runId]);
    expect(rows[0]?.input).toBeUndefined();
  });
  it('replays and tails event slots without delivering after unsubscribe', async () => {
    const run = await createRun();
    await world.events.create(run.runId, { eventType: 'run_started' });
    const slots: (number | null)[] = [];
    const received = new Promise<void>((resolve, reject) => {
      const stop = world.events.subscribe!(
        run.runId,
        1,
        (event) => {
          slots.push(eventIdToSlot(event.eventId));
          if (slots.length === 2) {
            stop();
            resolve();
          }
        },
        { onError: reject },
      );
    });
    await world.events.create(run.runId, { eventType: 'run_cancelled' });
    await received;
    expect(slots).toEqual([2, 3]);
  });
  it('wakes a terminal status reader and respects an empty timeout', async () => {
    const run = await createRun();
    expect((await world.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 0 })).status).toBe(
      'pending',
    );
    const waiting = world.runs.waitForTerminalStatus!(run.runId, { timeoutMs: 2000 });
    await world.events.create(run.runId, { eventType: 'run_cancelled' });
    expect((await waiting).status).toBe('cancelled');
  });

  it('stores a snapshot envelope atomically and deletes it with retained data', async () => {
    const run = await createRun();
    const snapshots = world.experimental_snapshots!;
    const metadata = { eventsCursor: null, createdAt: new Date(), clockMs: 17 };
    const data = new Uint8Array([0, 1, 255]);
    await snapshots.save(run.runId, new Uint8Array([99]), { ...metadata, clockMs: 0 });
    await snapshots.save(run.runId, data, metadata);
    expect(await snapshots.load(run.runId)).toEqual({ metadata, data });
    await world.events.create(run.runId, { eventType: 'run_cancelled' });
    await world.runs.deleteDataMany!({ runIds: [run.runId] });
    expect(await snapshots.load(run.runId)).toBeNull();
    await expect(snapshots.save(run.runId, data, metadata)).rejects.toThrow();
    await snapshots.delete(run.runId);
  });
  it('purges retained KV revisions, streams and late step results', async () => {
    const { run } = await world.events.create(null, {
      eventType: 'run_created',
      eventData: {
        workflowName: 'purged',
        deploymentId: 'd',
        input: ['secret'],
        attributes: { $retention: '0' },
        allowReservedAttributes: true,
      },
    });
    const runId = run!.runId;
    await world.events.create(runId, {
      eventType: 'step_started',
      correlationId: 's',
      eventData: { stepName: 's', input: ['secret'] },
    });
    await world.streams.write(runId, 's', 'secret');
    await world.events.create(runId, {
      eventType: 'run_completed',
      eventData: { output: 'secret' },
    });
    await expect(
      world.events.create(runId, {
        eventType: 'step_completed',
        correlationId: 's',
        eventData: { result: 'late' },
      }),
    ).rejects.toMatchObject({ name: 'RunExpiredError' });
    expect((await world.runs.get(runId)).input).toBeUndefined();
    expect((await world.steps.get(runId, 's')).input).toBeUndefined();
    expect((await world.events.list({ runId })).data.every((e) => !('eventData' in e))).toBe(true);
    await expect(world.streams.getChunks(runId, 's')).rejects.toMatchObject({
      name: 'RunExpiredError',
    });
    const nc = await connect({ servers: natsUrl });
    try {
      const runs = await new Kvm(jetstream(nc)).open('test_runs');
      const revisions = [];
      for await (const entry of await runs.history({ key: runId })) revisions.push(entry.string());
      expect(revisions).toHaveLength(1);
      expect(revisions[0]).not.toContain('secret');
    } finally {
      await nc.close();
    }
  });

  it('omits step inputs during replay and filters by multiple run statuses', async () => {
    const result = await world.events.create(null, {
      eventType: 'run_created',
      eventData: { workflowName: 'status-array', deploymentId: 'd', input: ['run input'] },
    });
    const runId = result.run!.runId;
    const step = await world.events.create(
      runId,
      {
        eventType: 'step_created',
        correlationId: 's',
        eventData: { stepName: 's', input: ['secret'] },
      },
      { resolveData: 'skip-step-inputs' },
    );
    expect(
      step.event && ('eventData' in step.event ? step.event.eventData : {}),
    ).not.toHaveProperty('input');
    const page = await world.events.list({ runId, resolveData: 'skip-step-inputs' });
    expect(page.data[0]).toHaveProperty('eventData.input', ['run input']);
    expect(page.data[1]).not.toHaveProperty('eventData.input');
    expect((await world.runs.list({ status: [], workflowName: 'status-array' })).data).toEqual([]);
    expect(
      (
        await world.runs.list({ status: ['running', 'pending'], workflowName: 'status-array' })
      ).data.map((r) => r.runId),
    ).toContain(runId);
  });

  describe('Event idempotency', () => {
    it('rejects a duplicate run_created with EntityConflictError', async () => {
      const workflowName = 'test-workflow-idempotent';
      const eventData = {
        eventType: 'run_created' as const,
        eventData: { deploymentId: 'test-deployment', workflowName, input: [] },
      };

      const result1 = await world.events.create(null, eventData);
      expect(result1.run).toBeDefined();
      const runId = result1.run!.runId;

      // A redelivered run_created must not return the existing run AND
      // append a second run_created row; core catches EntityConflictError
      // as "the run already exists" on its concurrent-create path.
      await expect(world.events.create(runId, eventData)).rejects.toMatchObject({
        name: 'EntityConflictError',
      });

      const listResult = await world.runs.list({ workflowName });
      expect(listResult.data.some((r) => r.runId === runId)).toBe(true);

      const eventList = await world.events.list({ runId });
      const runCreatedEvents = eventList.data.filter((e) => e.eventType === 'run_created');
      expect(runCreatedEvents).toHaveLength(1);
    });

    it('rejects a duplicate step_created with EntityConflictError', async () => {
      const run = await createRun();
      const stepId = 'step-idempotent';
      const eventData = {
        eventType: 'step_created' as const,
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      };

      const result1 = await world.events.create(run.runId, eventData);
      expect(result1.step).toBeDefined();
      expect(result1.step!.stepId).toBe(stepId);

      // Redelivered step_created: the runtime catches EntityConflictError as its
      // dedup signal. Returning success would append a second step_created row
      // and poison replay with ReplayDivergenceError.
      await expect(world.events.create(run.runId, eventData)).rejects.toMatchObject({
        name: 'EntityConflictError',
      });

      const listResult = await world.steps.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(1);
      expect(listResult.data[0].stepId).toBe(stepId);

      // The retried delivery must not append a second step_created row.
      const eventList = await world.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      const stepCreatedEvents = eventList.data.filter(
        (e: any) => e.eventType === 'step_created' && e.correlationId === stepId,
      );
      expect(stepCreatedEvents).toHaveLength(1);
    });

    it('should handle duplicate hook_created events', async () => {
      const run = await createRun();
      const hookId1 = 'hook-idempotent-1';
      const hookId2 = 'hook-idempotent-2';

      const result1 = await world.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId1,
        eventData: { token: 'test-token-1' },
      });
      expect(result1.hook).toBeDefined();

      const result2 = await world.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId2,
        eventData: { token: 'test-token-2' },
      });
      expect(result2.hook).toBeDefined();

      const listResult = await world.hooks.list({ runId: run.runId });
      expect(listResult.data).toHaveLength(2);
      expect(listResult.data.some((h) => h.hookId === hookId1)).toBe(true);
      expect(listResult.data.some((h) => h.hookId === hookId2)).toBe(true);
    });

    it('should not create duplicate run_started event on replay', async () => {
      const run = await createRun();

      // First run_started
      const result1 = await world.events.create(run.runId, {
        eventType: 'run_started',
      });
      expect(result1.run?.status).toBe('running');
      expect(result1.run?.startedAt).toBeInstanceOf(Date);
      const originalStartedAt = result1.run!.startedAt!;

      // Second run_started (replay scenario, should be idempotent)
      const result2 = await world.events.create(run.runId, {
        eventType: 'run_started',
      });
      expect(result2.run?.status).toBe('running');
      // startedAt should be preserved from first call
      expect(result2.run!.startedAt!.getTime()).toBe(originalStartedAt.getTime());

      // Only ONE run_started event should exist in the log
      const eventList = await world.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      const runStartedEvents = eventList.data.filter((e: any) => e.eventType === 'run_started');
      expect(runStartedEvents).toHaveLength(1);
    });
  });

  it('should create and retrieve entities', async () => {
    const run = await createRun();
    expect(run.runId).toBeDefined();
    expect(run.status).toBe('pending');

    const retrieved = await world.runs.get(run.runId);
    expect(retrieved.runId).toBe(run.runId);

    const step = await createStep(run.runId, 'test-step-1');
    expect(step.stepId).toBe('test-step-1');
    expect(step.status).toBe('pending');

    const retrievedStep = await world.steps.get(run.runId, step.stepId);
    expect(retrievedStep.stepId).toBe(step.stepId);
  });

  describe('Error taxonomy', () => {
    it('runs.get throws WorkflowRunNotFoundError for missing runs', async () => {
      await expect(world.runs.get('wrun_does_not_exist')).rejects.toMatchObject({
        name: 'WorkflowRunNotFoundError',
      });
    });

    it('hooks.getByToken throws HookNotFoundError for unknown tokens', async () => {
      await expect(world.hooks.getByToken('no-such-token')).rejects.toMatchObject({
        name: 'HookNotFoundError',
      });
    });

    it('terminal step transitions throw EntityConflictError', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const step = await createStep(run.runId, 'step-terminal-guard');
      await world.events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      await world.events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: step.stepId,
        eventData: { result: 42 },
      });

      await expect(
        world.events.create(run.runId, {
          eventType: 'step_completed',
          correlationId: step.stepId,
          eventData: { result: 43 },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });
  });

  describe('Retry backoff (TooEarlyError)', () => {
    it('rejects step_started before retryAfter and clears it once reached', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const step = await createStep(run.runId, 'step-retry-backoff');
      await world.events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });

      // Schedule a retry 60s out; starting again must be rejected.
      await world.events.create(run.runId, {
        eventType: 'step_retrying',
        correlationId: step.stepId,
        eventData: { error: 'transient failure', retryAfter: new Date(Date.now() + 60_000) },
      });
      await expect(
        world.events.create(run.runId, {
          eventType: 'step_started',
          correlationId: step.stepId,
        }),
      ).rejects.toMatchObject({ name: 'TooEarlyError' });

      // Once the deadline has passed, the step starts and retryAfter clears.
      await world.events.create(run.runId, {
        eventType: 'step_retrying',
        correlationId: step.stepId,
        eventData: { error: 'transient failure', retryAfter: new Date(Date.now() - 1_000) },
      });
      const started = await world.events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      expect(started.step?.status).toBe('running');
      expect(started.step?.retryAfter).toBeUndefined();
      expect(started.step?.attempt).toBe(2);
    });
  });

  describe('Hook semantics', () => {
    it('replayed hook_created for the same hook throws EntityConflictError (no self-conflict)', async () => {
      const run = await createRun();
      const hookId = 'hook-replay';
      const token = 'replay-token';

      const first = await world.events.create(run.runId, {
        eventType: 'hook_created',
        correlationId: hookId,
        eventData: { token },
      });
      expect(first.hook?.hookId).toBe(hookId);

      await expect(
        world.events.create(run.runId, {
          eventType: 'hook_created',
          correlationId: hookId,
          eventData: { token },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      // No hook_conflict event may be logged for the replay.
      const events = await world.events.list({ runId: run.runId });
      expect(events.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
      // And exactly one hook_created row: a second one would poison replay
      // with ReplayDivergenceError.
      expect(
        events.data.filter((e) => e.eventType === 'hook_created' && e.correlationId === hookId),
      ).toHaveLength(1);
    });

    it('cross-run token conflict records hook_conflict with conflictingRunId', async () => {
      const runA = await createRun();
      const runB = await createRun();
      const token = 'contested-token';

      await world.events.create(runA.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-holder',
        eventData: { token },
      });

      const result = await world.events.create(runB.runId, {
        eventType: 'hook_created',
        correlationId: 'hook-challenger',
        eventData: { token },
      });
      expect(result.hook).toBeUndefined();
      expect(expectEventType(result.event, 'hook_conflict').eventData).toMatchObject({
        conflictingRunId: runA.runId,
      });

      // The original holder is untouched.
      const holder = await world.hooks.getByToken(token);
      expect(holder.runId).toBe(runA.runId);
    });
  });

  describe('Wait entities', () => {
    it('creates, completes, and rejects duplicate wait transitions', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const correlationId = 'wait-1';
      const resumeAt = new Date(Date.now() + 1_000);

      const created = await world.events.create(run.runId, {
        eventType: 'wait_created',
        correlationId,
        eventData: { resumeAt },
      });
      expect(created.wait?.status).toBe('waiting');

      await expect(
        world.events.create(run.runId, {
          eventType: 'wait_created',
          correlationId,
          eventData: { resumeAt },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });

      const completed = await world.events.create(run.runId, {
        eventType: 'wait_completed',
        correlationId,
        eventData: {},
      });
      expect(completed.wait?.status).toBe('completed');

      await expect(
        world.events.create(run.runId, {
          eventType: 'wait_completed',
          correlationId,
          eventData: {},
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });

    it('completes an interrupted token reservation from a reader on a new connection', async () => {
      const run = await createRun();
      const token = 'ticket-' + run.runId;
      const put = Bucket.prototype.put;
      const fault = vi.spyOn(Bucket.prototype, 'put').mockImplementation(function (
        this: Bucket,
        ...args
      ) {
        if (this.bucket === 'test_events' && args[0].startsWith(run.runId))
          throw new Error('writer interrupted');
        return put.apply(this, args);
      });
      try {
        await expect(
          world.events.create(run.runId, {
            eventType: 'hook_created',
            correlationId: token,
            eventData: { token, metadata: { owner: 'original' } },
          }),
        ).rejects.toThrow('writer interrupted');
      } finally {
        fault.mockRestore();
      }
      const reader = createWorld({ nats: natsUrl, keyPrefix: 'test_' });
      try {
        expect(await reader.hooks.getByToken(token)).toMatchObject({
          runId: run.runId,
          hookId: token,
          metadata: { owner: 'original' },
        });
        expect(
          (await reader.events.list({ runId: run.runId })).data.filter(
            (e) => e.eventType === 'hook_created',
          ),
        ).toHaveLength(1);
      } finally {
        await reader.close();
      }
    });

    it.each(['run', 'step', 'hook'] as const)(
      'finishes a committed %s transition from a new connection',
      async (kind) => {
        const run = await createRun();
        const id = 'crash-' + run.runId;
        if (kind === 'step') await createStep(run.runId, id);
        if (kind === 'hook')
          await world.events.create(run.runId, {
            eventType: 'hook_created',
            correlationId: id,
            eventData: { token: id },
          });
        const writer = createWorld({ nats: natsUrl, keyPrefix: 'test_' });
        const update = Bucket.prototype.update;
        const purge = Bucket.prototype.purge;
        const bucket = 'test_' + kind + 's';
        const updateFault = vi.spyOn(Bucket.prototype, 'update').mockImplementation(function (
          this: Bucket,
          ...args
        ) {
          if (this.bucket === bucket) throw new Error('writer interrupted');
          return update.apply(this, args);
        });
        const purgeFault = vi.spyOn(Bucket.prototype, 'purge').mockImplementation(function (
          this: Bucket,
          ...args
        ) {
          if (this.bucket === bucket) throw new Error('writer interrupted');
          return purge.apply(this, args);
        });
        const event =
          kind === 'run'
            ? { eventType: 'run_started' as const }
            : kind === 'step'
              ? { eventType: 'step_started' as const, correlationId: id }
              : { eventType: 'hook_disposed' as const, correlationId: id };
        try {
          await expect(writer.events.create(run.runId, event)).rejects.toThrow(
            'writer interrupted',
          );
        } finally {
          purgeFault.mockRestore();
          updateFault.mockRestore();
          await writer.close();
        }
        const recovered = createWorld({ nats: natsUrl, keyPrefix: 'test_' });
        try {
          await recovered.events.create(run.runId, {
            eventType: 'wait_created',
            correlationId: id + '-wake',
            eventData: { resumeAt: new Date() },
          });
          if (kind === 'run') expect((await recovered.runs.get(run.runId)).status).toBe('running');
          if (kind === 'step')
            expect(await recovered.steps.get(run.runId, id)).toMatchObject({
              status: 'running',
              attempt: 1,
            });
          if (kind === 'hook')
            await expect(recovered.hooks.getByToken(id)).rejects.toMatchObject({
              name: 'HookNotFoundError',
            });
          const history = await recovered.events.list({ runId: run.runId });
          expect(history.data.filter((e) => e.eventType === event.eventType)).toHaveLength(1);
        } finally {
          await recovered.close();
        }
      },
    );

    it('repairs a wait from its committed completion after the projection write fails', async () => {
      const run = await createRun();
      const correlationId = 'wait-crash';
      await world.events.create(run.runId, {
        eventType: 'wait_created',
        correlationId,
        eventData: { resumeAt: new Date() },
      });
      const update = Bucket.prototype.update;
      const fault = vi.spyOn(Bucket.prototype, 'update').mockImplementation(function (
        this: Bucket,
        key,
        value,
        revision,
      ) {
        if (this.bucket === 'test_waits') throw new Error('projection interrupted');
        return update.call(this, key, value, revision);
      });
      const complete = () =>
        world.events.create(run.runId, {
          eventType: 'wait_completed',
          correlationId,
          eventData: {},
        });
      try {
        await expect(complete()).rejects.toThrow('projection interrupted');
      } finally {
        fault.mockRestore();
      }
      await expect(complete()).rejects.toMatchObject({ name: 'EntityConflictError' });
      const log = await world.events.list({ runId: run.runId });
      const completions = log.data.filter((event) => event.eventType === 'wait_completed');
      expect(completions).toHaveLength(1);
      const nc = await connect({ servers: natsUrl });
      try {
        const waits = await new Kvm(jetstream(nc)).open('test_waits');
        const entry = await waits.get(run.runId + '.' + correlationId);
        expect(parse(entry!.string())).toMatchObject({
          status: 'completed',
          completedAt: completions[0]!.createdAt,
        });
      } finally {
        await nc.close();
      }
    });
    it('leaves the wait untouched when the commit fence refuses the completion', async () => {
      // The fence can only answer once the slot is taken, so a completion
      // that loses the race to a terminal transition (or, as staged here, to
      // TTL compaction of the run entity) is refused after the point where
      // the wait used to have been flipped already. Entity and log must
      // still agree: no wait_completed event means no completed wait.
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const correlationId = 'wait-fence-refusal';
      await world.events.create(run.runId, {
        eventType: 'wait_created',
        correlationId,
        eventData: { resumeAt: new Date(Date.now() + 60_000) },
      });

      // Drop the run entity so the fence refuses deterministically. The
      // pre-validation above reads no run and lets wait_completed through.
      const nc = await connect({ servers: natsUrl });
      try {
        const kvm = new Kvm(jetstream(nc));
        const runsBucket = await kvm.create('test_runs', { history: 10 });
        const waitsBucket = await kvm.create('test_waits', { history: 1 });
        await runsBucket.delete(run.runId);

        await expect(
          world.events.create(run.runId, {
            eventType: 'wait_completed',
            correlationId,
            eventData: {},
          }),
        ).rejects.toMatchObject({ name: 'EntityConflictError' });

        const log = await world.events.list({
          runId: run.runId,
          pagination: { sortOrder: 'asc', limit: 100 },
        });
        expect(log.data.filter((e) => e.eventType === 'wait_completed')).toHaveLength(0);

        const entry = await waitsBucket.get(`${run.runId}.${correlationId}`);
        if (!entry) throw new Error('wait entity vanished');
        expect(parse<{ status: string }>(entry.string()).status).toBe('waiting');
      } finally {
        await nc.close();
      }
    });
  });

  describe('Creation-event races', () => {
    // Concurrent duplicate deliveries may EITHER reject with
    // EntityConflictError or converge on the winner's canonical eventId and
    // fulfill; the invariant is a single creation row either way.

    it('concurrent run_created deliveries produce exactly one run and one event row', async () => {
      const workflowName = `race-run-${Date.now()}`;
      const first = await world.events.create(null, {
        eventType: 'run_created',
        eventData: { deploymentId: 'test-deployment', workflowName, input: [] },
      });
      const runId = first.run!.runId;

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          world.events.create(runId, {
            eventType: 'run_created',
            eventData: { deploymentId: 'test-deployment', workflowName, input: [] },
          }),
        ),
      );
      // The run entity is the arbiter: every redelivery rejects.
      expect(results.every((r) => r.status === 'rejected')).toBe(true);
      expectRejectedWith(results, 'EntityConflictError');

      const eventList = await world.events.list({ runId });
      expect(eventList.data.filter((e) => e.eventType === 'run_created')).toHaveLength(1);
    });

    it('concurrent step_created deliveries converge on a single event row', async () => {
      const run = await createRun();
      const stepId = 'step-race';

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          world.events.create(run.runId, {
            eventType: 'step_created',
            correlationId: stepId,
            eventData: { stepName: 'test-step', input: ['input1'] },
          }),
        ),
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      expectRejectedWith(results, 'EntityConflictError');

      const steps = await world.steps.list({ runId: run.runId });
      expect(steps.data).toHaveLength(1);
      const eventList = await world.events.list({ runId: run.runId });
      const created = eventList.data.filter(
        (e) => e.eventType === 'step_created' && e.correlationId === stepId,
      );
      expect(created).toHaveLength(1);
    });

    it('concurrent wait_created deliveries converge on a single event row', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const correlationId = 'wait-race';

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          world.events.create(run.runId, {
            eventType: 'wait_created',
            correlationId,
            eventData: { resumeAt: new Date(Date.now() + 60_000) },
          }),
        ),
      );

      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      expectRejectedWith(results, 'EntityConflictError');

      const eventList = await world.events.list({ runId: run.runId });
      const created = eventList.data.filter(
        (e) => e.eventType === 'wait_created' && e.correlationId === correlationId,
      );
      expect(created).toHaveLength(1);
    });

    it('concurrent hook_created deliveries converge on a single event row', async () => {
      const run = await createRun();
      const hookId = 'hook-race';
      const token = 'race-token';

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () =>
          world.events.create(run.runId, {
            eventType: 'hook_created',
            correlationId: hookId,
            eventData: { token },
          }),
        ),
      );

      expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
      expectRejectedWith(results, 'EntityConflictError');

      const eventList = await world.events.list({ runId: run.runId });
      expect(
        eventList.data.filter((e) => e.eventType === 'hook_created' && e.correlationId === hookId),
      ).toHaveLength(1);
      // The race must never manufacture a self-conflict.
      expect(eventList.data.some((e) => e.eventType === 'hook_conflict')).toBe(false);
      const holder = await world.hooks.getByToken(token);
      expect(holder.hookId).toBe(hookId);
    });

    it('a redelivery heals a winner that crashed before claiming its creation event', async () => {
      // Seed the orphan window by hand: step entity written, claim and event
      // lost (a crash right after the entity create).
      const run = await createRun();
      const stepId = 'step-orphan-heal';

      const nc = await connect({ servers: natsUrl });
      try {
        const js = jetstream(nc);
        const kvm = new Kvm(js);
        const stepsBucket = await kvm.create('test_steps', { history: 10 });
        await stepsBucket.create(
          `${run.runId}.${stepId}`,
          JSON.stringify({
            runId: run.runId,
            stepId,
            stepName: 'test-step',
            input: ['input1'],
            status: 'pending',
            attempt: 0,
            specVersion: run.specVersion,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
        );
      } finally {
        await nc.close();
      }

      // The redelivery loses the entity create but wins the creation claim,
      // so it completes the crashed winner's event append.
      const healed = await world.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      });
      expect(healed.step?.stepId).toBe(stepId);
      expect(eventIdToSlot(healed.event!.eventId)).not.toBeNull();

      const eventList = await world.events.list({ runId: run.runId });
      const created = eventList.data.filter(
        (e) => e.eventType === 'step_created' && e.correlationId === stepId,
      );
      expect(created).toHaveLength(1);

      // And a further redelivery is now a true duplicate.
      await expect(
        world.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: stepId,
          eventData: { stepName: 'test-step', input: ['input1'] },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    });

    it('a redelivery takes over a claim whose winner crashed before appending', async () => {
      // Crash window two: entity + claim written, event append lost. The
      // redelivery polls the pending claim out, takes it over via revision
      // CAS, and appends the missing creation event.
      const run = await createRun();
      const stepId = 'step-claim-takeover';

      const nc = await connect({ servers: natsUrl });
      try {
        const js = jetstream(nc);
        const kvm = new Kvm(js);
        const stepsBucket = await kvm.create('test_steps', { history: 10 });
        const claimsBucket = await kvm.create('test_creation_claims', { history: 1 });
        await stepsBucket.create(
          `${run.runId}.${stepId}`,
          JSON.stringify({
            runId: run.runId,
            stepId,
            stepName: 'test-step',
            input: ['input1'],
            status: 'pending',
            attempt: 0,
            specVersion: run.specVersion,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
        );
        await claimsBucket.create(`${run.runId}.${stepId}.step_created`, 'pending');
      } finally {
        await nc.close();
      }

      const healed = await world.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      });
      expect(healed.step?.stepId).toBe(stepId);

      const eventList = await world.events.list({ runId: run.runId });
      expect(
        eventList.data.filter((e) => e.eventType === 'step_created' && e.correlationId === stepId),
      ).toHaveLength(1);
    }, 30_000);

    it('a redelivery adopts a creation event whose winner crashed before resolving its claim', async () => {
      // Crash window three: entity, event and counter written, claim left
      // 'pending' (a crash between the append and the claim resolution).
      // The healer must find the committed event and adopt it, never append
      // a second one.
      const run = await createRun();
      const stepId = 'step-claim-adopt';

      const nc = await connect({ servers: natsUrl });
      try {
        const kvm = new Kvm(jetstream(nc));
        const stepsBucket = await kvm.create('test_steps', { history: 10 });
        const eventsBucket = await kvm.create('test_events', { history: 10 });
        const countsBucket = await kvm.create('test_event_counts', { history: 1 });
        const claimsBucket = await kvm.create('test_creation_claims', { history: 1 });

        const now = new Date();
        await stepsBucket.create(
          `${run.runId}.${stepId}`,
          stringify({
            runId: run.runId,
            stepId,
            stepName: 'test-step',
            input: ['input1'],
            status: 'pending',
            attempt: 0,
            specVersion: run.specVersion,
            createdAt: now,
            updatedAt: now,
          }),
        );
        await eventsBucket.create(
          `${run.runId}.${slotToEventId(2)}`,
          stringify({
            eventType: 'step_created',
            runId: run.runId,
            eventId: slotToEventId(2),
            correlationId: stepId,
            eventData: { stepName: 'test-step', input: ['input1'] },
            createdAt: now,
            specVersion: run.specVersion,
          }),
        );
        await countsBucket.put(run.runId, '2');
        await claimsBucket.create(`${run.runId}.${stepId}.step_created`, 'pending');
      } finally {
        await nc.close();
      }

      const healed = await world.events.create(run.runId, {
        eventType: 'step_created',
        correlationId: stepId,
        eventData: { stepName: 'test-step', input: ['input1'] },
      });
      // The redelivery adopts the crashed winner's event at slot 2.
      expect(healed.event?.eventId).toBe(slotToEventId(2));
      expect(healed.step?.stepId).toBe(stepId);

      const eventList = await world.events.list({ runId: run.runId });
      expect(
        eventList.data.filter((e) => e.eventType === 'step_created' && e.correlationId === stepId),
      ).toHaveLength(1);

      // The claim now resolves to the adopted event id.
      const verify = await connect({ servers: natsUrl });
      try {
        const claims = await new Kvm(jetstream(verify)).create('test_creation_claims', {
          history: 1,
        });
        const entry = await claims.get(`${run.runId}.${stepId}.step_created`);
        expect(entry && new TextDecoder().decode(entry.value)).toBe(slotToEventId(2));
      } finally {
        await verify.close();
      }

      // And a further redelivery is now a true duplicate.
      await expect(
        world.events.create(run.runId, {
          eventType: 'step_created',
          correlationId: stepId,
          eventData: { stepName: 'test-step', input: ['input1'] },
        }),
      ).rejects.toMatchObject({ name: 'EntityConflictError' });
    }, 30_000);

    it('a winner resuming from a stall adopts the healer event instead of double-appending', async () => {
      // Frozen winner: claims, stalls past the takeover window, wakes after
      // the healer appended. Its pre-commit ownership check must abort the
      // append and adopt the healer's event, leaving one event and a claim
      // both sides agree on.
      const nc = await connect({ servers: natsUrl });
      try {
        const kvm = new Kvm(jetstream(nc));
        const events = await kvm.create('test_events', { history: 10 });
        const counts = await kvm.create('test_event_counts', { history: 1 });
        const claims = await kvm.create('test_creation_claims', { history: 1 });
        const buckets: EventLogBuckets = { events, counts };

        const runId = `wrun_${ulid()}`;
        const stepId = 'step-frozen-winner';
        const claimKey = `${runId}.${stepId}.step_created`;
        const body: Omit<StoredEventShape, 'eventId'> = {
          eventType: 'step_created',
          runId,
          correlationId: stepId,
          eventData: { stepName: 'test-step', input: [] },
          createdAt: new Date(),
          specVersion: SPEC_VERSION_CURRENT,
        };
        const makeDeps = (beforeAppend?: Promise<void>): CreationEventDeps => ({
          claims,
          append: async (ensureOwnership) => {
            if (beforeAppend) await beforeAppend;
            return appendEventAtNextSlot(buckets, body, ensureOwnership);
          },
          findExisting: () => findCreationEvent(buckets, runId, 'step_created', stepId),
          readEvent: async (eventId) => {
            const entry = await events.get(`${runId}.${eventId}`);
            if (!entry || entry.operation !== 'PUT') return null;
            return parse<StoredEventShape>(new TextDecoder().decode(entry.value));
          },
        });

        let releaseWinner!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseWinner = resolve;
        });
        const winner = ensureCreationEvent(claimKey, makeDeps(gate));

        // Wait for the winner's claim so the healer takes the takeover path.
        for (;;) {
          const entry = await claims.get(claimKey);
          if (entry && entry.operation === 'PUT') break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }

        const healer = await ensureCreationEvent(claimKey, makeDeps());
        if (healer.type === 'exists') throw new Error('healer should have appended');
        expect(healer.type).toBe('appended');
        expect(healer.event.eventId).toBe(slotToEventId(1));

        releaseWinner();
        const winnerOutcome = await winner;
        if (winnerOutcome.type === 'exists') throw new Error('winner should have adopted');
        expect(winnerOutcome.type).toBe('adopted');
        expect(winnerOutcome.event.eventId).toBe(healer.event.eventId);

        // Exactly one creation event in the log.
        const keys: string[] = [];
        const iter = await events.keys(`${runId}.>`);
        for await (const key of iter) keys.push(key);
        expect(keys).toEqual([`${runId}.${slotToEventId(1)}`]);

        // Both sides agree on the resolved claim.
        const claimEntry = await claims.get(claimKey);
        expect(claimEntry && new TextDecoder().decode(claimEntry.value)).toBe(healer.event.eventId);
      } finally {
        await nc.close();
      }
    }, 30_000);
  });

  describe('Legacy log identity guard', () => {
    it('refuses a slot append into a wevt_ (v4) event log', async () => {
      // A v4 run: legacy spec run entity, wevt_ ULID events. step_completed
      // skips run validation, so before the guard it reached the slot
      // appender and wrote evnt_...001 into the ULID log, which sorts before
      // every wevt_ id and silently corrupts replay order.
      const runId = `wrun_${ulid()}`;
      const stepId = 'legacy-step';
      const nc = await connect({ servers: natsUrl });
      try {
        const kvm = new Kvm(jetstream(nc));
        const runsBucket = await kvm.create('test_runs', { history: 10 });
        const stepsBucket = await kvm.create('test_steps', { history: 10 });
        const eventsBucket = await kvm.create('test_events', { history: 10 });
        const now = new Date();
        await runsBucket.create(
          runId,
          stringify({
            runId,
            deploymentId: 'test-deployment',
            workflowName: 'legacy-flow',
            specVersion: 3,
            status: 'running',
            input: [],
            attributes: {},
            createdAt: now,
            updatedAt: now,
          }),
        );
        await stepsBucket.create(
          `${runId}.${stepId}`,
          stringify({
            runId,
            stepId,
            stepName: 'legacy-step',
            input: [],
            status: 'running',
            attempt: 1,
            specVersion: 3,
            createdAt: now,
            updatedAt: now,
          }),
        );
        await eventsBucket.create(
          `${runId}.wevt_${ulid()}`,
          stringify({
            eventType: 'run_created',
            runId,
            eventId: `wevt_${ulid()}`,
            createdAt: now,
            specVersion: 3,
          }),
        );

        await expect(
          world.events.create(runId, {
            eventType: 'step_completed',
            correlationId: stepId,
            eventData: { result: 1 },
          }),
        ).rejects.toThrow(/legacy/);

        // No slot id ever lands in the legacy log.
        const keys: string[] = [];
        const iter = await eventsBucket.keys(`${runId}.>`);
        for await (const key of iter) keys.push(key);
        expect(keys.filter((k) => k.includes('.evnt_'))).toHaveLength(0);
      } finally {
        await nc.close();
      }
    });

    it('refuses a legacy event into a slot-numbered log', async () => {
      // The reverse direction: a run entity marked legacy (specVersion <= 1
      // routes through handleLegacyEvent) whose log is already slot-numbered
      // must not receive a wevt_ event.
      const runId = `wrun_${ulid()}`;
      const nc = await connect({ servers: natsUrl });
      try {
        const kvm = new Kvm(jetstream(nc));
        const runsBucket = await kvm.create('test_runs', { history: 10 });
        const eventsBucket = await kvm.create('test_events', { history: 10 });
        const now = new Date();
        await runsBucket.create(
          runId,
          stringify({
            runId,
            deploymentId: 'test-deployment',
            workflowName: 'legacy-flow',
            specVersion: 1,
            status: 'running',
            input: [],
            attributes: {},
            createdAt: now,
            updatedAt: now,
          }),
        );
        await eventsBucket.create(
          `${runId}.${slotToEventId(1)}`,
          stringify({
            eventType: 'run_created',
            runId,
            eventId: slotToEventId(1),
            createdAt: now,
            specVersion: SPEC_VERSION_CURRENT,
          }),
        );

        await expect(
          world.events.create(runId, {
            eventType: 'wait_completed',
            correlationId: 'legacy-wait',
            eventData: {},
          }),
        ).rejects.toThrow(/slot-numbered/);

        const keys: string[] = [];
        const iter = await eventsBucket.keys(`${runId}.>`);
        for await (const key of iter) keys.push(key);
        expect(keys.filter((k) => k.includes('.wevt_'))).toHaveLength(0);
      } finally {
        await nc.close();
      }
    });
  });

  describe('KV revision correctness', () => {
    it('lists a multi-transition run exactly once with its live status', async () => {
      const workflowName = `test-workflow-dedup-${Date.now()}`;
      const run = await createRun(workflowName);
      await world.events.create(run.runId, { eventType: 'run_started' });
      await world.events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: 'done' },
      });

      // Unfiltered list must not duplicate the run per KV revision.
      const listed = await world.runs.list({ workflowName });
      expect(listed.data).toHaveLength(1);
      expect(listed.data[0].status).toBe('completed');
    });

    it('steps.get returns the latest revision', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const stepId = `step-latest-${Date.now()}`;
      await createStep(run.runId, stepId);
      await world.events.create(run.runId, { eventType: 'step_started', correlationId: stepId });
      await world.events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: stepId,
        eventData: { result: 'output-value' },
      });

      const fetched = await world.steps.get(run.runId, stepId);
      expect(fetched.status).toBe('completed');
      expect(fetched.output).toBe('output-value');
    });

    it('concurrent terminal transitions settle on exactly one status', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });

      const results = await Promise.allSettled([
        world.events.create(run.runId, {
          eventType: 'run_completed',
          eventData: { output: 'winner' },
        }),
        world.events.create(run.runId, { eventType: 'run_cancelled' }),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        name: 'EntityConflictError',
      });

      // The run is indexed under exactly one terminal status.
      const finalRun = await world.runs.get(run.runId);
      const [completedList, cancelledList] = await Promise.all([
        world.runs.list({ status: 'completed' }),
        world.runs.list({ status: 'cancelled' }),
      ]);
      const inCompleted = completedList.data.some((r) => r.runId === run.runId);
      const inCancelled = cancelledList.data.some((r) => r.runId === run.runId);
      expect(inCompleted).toBe(finalRun.status === 'completed');
      expect(inCancelled).toBe(finalRun.status === 'cancelled');
    });

    it('concurrent step_started events both count their attempts', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const stepId = 'step-concurrent-start';
      await createStep(run.runId, stepId);

      await Promise.all([
        world.events.create(run.runId, { eventType: 'step_started', correlationId: stepId }),
        world.events.create(run.runId, { eventType: 'step_started', correlationId: stepId }),
      ]);

      const fetched = await world.steps.get(run.runId, stepId);
      // Without CAS both writers read attempt 0 and store 1 (lost update).
      expect(fetched.attempt).toBe(2);
    });
  });

  describe('Event ceiling (maxEvents)', () => {
    it('reports the default ceiling on every run_started response', async () => {
      const run = await createRun();

      const started = await world.events.create(run.runId, { eventType: 'run_started' });
      expect(started.maxEvents).toBe(25_000);

      // The replay path must repeat it: the runtime re-reads the ceiling from
      // every run_started response and drops the limit when it is absent.
      const replay = await world.events.create(run.runId, { eventType: 'run_started' });
      expect(replay.run?.status).toBe('running');
      expect(replay.maxEvents).toBe(25_000);
    });

    it('honours a configured ceiling', async () => {
      const configured = createWorld({
        nats: natsUrl,
        keyPrefix: 'test_maxevents_',
        maxEventsPerRun: 7,
      });
      try {
        const created = await configured.events.create(null, {
          eventType: 'run_created',
          eventData: {
            deploymentId: 'test-deployment',
            workflowName: 'test-workflow-max-events',
            input: [],
          },
        });
        const started = await configured.events.create(created.run!.runId, {
          eventType: 'run_started',
        });
        expect(started.maxEvents).toBe(7);
      } finally {
        await configured.close();
      }
    });

    it('reports the ceiling only on run-lifecycle responses', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });

      const step = await createStep(run.runId, 'step-ceiling');
      const stepStarted = await world.events.create(run.runId, {
        eventType: 'step_started',
        correlationId: step.stepId,
      });
      expect(stepStarted.maxEvents).toBeUndefined();

      const completed = await world.events.create(run.runId, {
        eventType: 'run_completed',
        eventData: { output: 'done' },
      });
      expect(completed.maxEvents).toBe(25_000);
    });
  });

  describe('Slot-numbered event ids', () => {
    it('numbers a run log densely from slot 1 in commit order', async () => {
      const run = await createRun();
      const started = await world.events.create(run.runId, { eventType: 'run_started' });
      expect(started.event?.eventId).toBe(slotToEventId(2));

      const stepId = 'step-slots';
      await createStep(run.runId, stepId);
      await world.events.create(run.runId, { eventType: 'step_started', correlationId: stepId });
      await world.events.create(run.runId, {
        eventType: 'step_completed',
        correlationId: stepId,
        eventData: { result: 1 },
      });

      const events = await world.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      expect(events.data.map((e) => e.eventId)).toEqual([1, 2, 3, 4, 5].map(slotToEventId));
      expect(events.data[0].eventType).toBe('run_created');
    });

    it('concurrent appends race for slots without holes or duplicates', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });

      await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          world.events.create(run.runId, {
            eventType: 'step_created',
            correlationId: `step-fanout-${i}`,
            eventData: { stepName: 'test-step', input: [i] },
          }),
        ),
      );

      const events = await world.events.list({
        runId: run.runId,
        pagination: { sortOrder: 'asc' },
      });
      // run_created + run_started + 8 step_created, dense from 1.
      expect(events.data.map((e) => e.eventId)).toEqual(
        Array.from({ length: 10 }, (_, i) => slotToEventId(i + 1)),
      );
    });

    it('bumps a stale eventCount to the next free slot and reports the skipped span', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      // Log now holds slots 1..2. A writer that replayed only slot 1 sends
      // eventCount: 1; its write must land at slot 3 (not reject) and the
      // response must carry the slot-2 event it missed.
      const result = await world.events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait-bump',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { eventCount: 1 },
      );
      expect(result.event?.eventId).toBe(slotToEventId(3));
      expect(result.events?.map((e) => e.eventId)).toEqual([slotToEventId(2)]);
      expect(result.cursor).toBeNull();
      expect(result.hasMore).toBe(false);
    });

    it('accepts a fresh eventCount and a create with no eventCount', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });

      const fresh = await world.events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait-fresh-count',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { eventCount: 2 },
      );
      expect(fresh.event?.eventId).toBe(slotToEventId(3));
      expect(fresh.events).toBeUndefined();

      const uncounted = await world.events.create(run.runId, {
        eventType: 'wait_completed',
        correlationId: 'wait-fresh-count',
        eventData: {},
      });
      expect(uncounted.event?.eventId).toBe(slotToEventId(4));
    });

    it('reports the full span for eventCount 0 and clamps negatives to 0', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });

      // Log holds slots 1..2. An empty snapshot (eventCount 0) still gets
      // the report: deliberate divergence from world-local's suppression.
      const zero = await world.events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait-zero-count',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { eventCount: 0 },
      );
      expect(zero.event?.eventId).toBe(slotToEventId(3));
      expect(zero.events?.map((e) => e.eventId)).toEqual([slotToEventId(1), slotToEventId(2)]);
      expect(zero.cursor).toBeNull();
      expect(zero.hasMore).toBe(false);

      const negative = await world.events.create(
        run.runId,
        { eventType: 'wait_completed', correlationId: 'wait-zero-count', eventData: {} },
        { eventCount: -3 },
      );
      expect(negative.event?.eventId).toBe(slotToEventId(4));
      expect(negative.events?.map((e) => e.eventId)).toEqual([
        slotToEventId(1),
        slotToEventId(2),
        slotToEventId(3),
      ]);
    });

    it('returns the delta after sinceCursor on the create response', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const result = await world.events.create(
        run.runId,
        {
          eventType: 'wait_created',
          correlationId: 'wait-since',
          eventData: { resumeAt: new Date(Date.now() + 60_000) },
        },
        { sinceCursor: slotToEventId(1) },
      );
      // Everything strictly after slot 1, including the created event itself.
      expect(result.events?.map((e) => eventIdToSlot(e.eventId))).toEqual([2, 3]);
      expect(result.cursor).toBe(slotToEventId(3));
      expect(result.hasMore).toBe(false);
    });
  });

  describe('experimentalSetAttributes spec guard', () => {
    it('refuses a run stamped beyond the supported spec', async () => {
      const runId = `wrun_${ulid()}`;
      const nc = await connect({ servers: natsUrl });
      try {
        const kvm = new Kvm(jetstream(nc));
        const runsBucket = await kvm.create('test_runs', { history: 10 });
        const now = new Date();
        await runsBucket.create(
          runId,
          stringify({
            runId,
            deploymentId: 'test-deployment',
            workflowName: 'future-spec-flow',
            specVersion: SPEC_VERSION_MAX_SUPPORTED + 1,
            status: 'running',
            input: [],
            createdAt: now,
            updatedAt: now,
            startedAt: now,
          }),
        );
        await expect(
          world.runs.experimentalSetAttributes!(runId, [{ key: 'k', value: 'v' }]),
        ).rejects.toThrow(/requires spec version/);

        // Nothing was mutated on the stored run entity.
        const entry = await runsBucket.get(runId);
        if (!entry) throw new Error('run entity vanished');
        const stored = parse<WorkflowRun>(new TextDecoder().decode(entry.value));
        expect(stored.attributes).toBeUndefined();
      } finally {
        await nc.close();
      }
    }, 30_000);
  });

  describe('Streamer', () => {
    async function collectStream(stream: ReadableStream<Uint8Array>): Promise<string[]> {
      const chunks: string[] = [];
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(decoder.decode(value));
      }
      return chunks;
    }

    it('retains chunks written before any reader attaches', async () => {
      const run = await createRun();
      const name = `late-reader-${Date.now()}`;

      await world.streams.write(run.runId, name, 'chunk-0');
      await world.streams.write(run.runId, name, 'chunk-1');
      await world.streams.write(run.runId, name, 'chunk-2');
      await world.streams.close(run.runId, name);

      // Reader attaches only after everything (including EOF) was written.
      const chunks = await collectStream(await world.streams.get(run.runId, name));
      expect(chunks).toEqual(['chunk-0', 'chunk-1', 'chunk-2']);

      // A second reader replays the same chunks (acks must not consume them).
      const again = await collectStream(await world.streams.get(run.runId, name));
      expect(again).toEqual(['chunk-0', 'chunk-1', 'chunk-2']);
    });

    it('scopes streams to their run', async () => {
      const runA = await createRun();
      const runB = await createRun();
      const name = `scoped-${Date.now()}`;

      await world.streams.write(runA.runId, name, 'from-a');
      await world.streams.close(runA.runId, name);
      await world.streams.write(runB.runId, name, 'from-b');
      await world.streams.close(runB.runId, name);

      expect(await collectStream(await world.streams.get(runA.runId, name))).toEqual(['from-a']);
      expect(await collectStream(await world.streams.get(runB.runId, name))).toEqual(['from-b']);
    });

    it('resumes from startIndex without double-skipping', async () => {
      const run = await createRun();
      const name = `resume-${Date.now()}`;

      await world.streams.write(run.runId, name, 'a');
      await world.streams.writeMulti!(run.runId, name, ['b', 'c']);
      await world.streams.close(run.runId, name);

      expect(await collectStream(await world.streams.get(run.runId, name, 1))).toEqual(['b', 'c']);
      expect(await collectStream(await world.streams.get(run.runId, name, -1))).toEqual(['c']);
    });

    it('recovers writer-local sequences across sessions and preserves a concurrent writer', async () => {
      const run = await createRun();
      const first = world.streams.createWriteSession!(run.runId, 'groups', { writerId: 'wrtr_A' });
      const other = world.streams.createWriteSession!(run.runId, 'groups', { writerId: 'wrtr_B' });
      await Promise.all([first.write(0, ['a']), other.write(0, ['b'])]);
      const resumed = world.streams.createWriteSession!(run.runId, 'groups', {
        writerId: 'wrtr_A',
      });
      await resumed.write(0, ['a', 'c']);
      await resumed.close();
      await expect(other.write(1, ['x'])).rejects.toThrow('closed');
      const page = await world.streams.getChunks(run.runId, 'groups');
      expect(page.data.map((c) => new TextDecoder().decode(c.data)).sort()).toEqual([
        'a',
        'b',
        'c',
      ]);
    });
    it('implements streams.getInfo, streams.getChunks, and streams.list', async () => {
      const run = await createRun();
      const name = `contract-${Date.now()}`;

      await world.streams.write(run.runId, name, 'one');
      await world.streams.write(run.runId, name, 'two');

      const openInfo = await world.streams.getInfo(run.runId, name);
      expect(openInfo).toEqual({ tailIndex: 1, done: false });

      await world.streams.close(run.runId, name);

      const info = await world.streams.getInfo(run.runId, name);
      expect(info).toEqual({ tailIndex: 1, done: true });

      const decoder = new TextDecoder();
      const firstPage = await world.streams.getChunks(run.runId, name, { limit: 1 });
      expect(firstPage.data.map((c) => ({ index: c.index, text: decoder.decode(c.data) }))).toEqual(
        [{ index: 0, text: 'one' }],
      );
      expect(firstPage.hasMore).toBe(true);
      expect(firstPage.cursor).not.toBeNull();

      const secondPage = await world.streams.getChunks(run.runId, name, {
        limit: 1,
        cursor: firstPage.cursor!,
      });
      expect(
        secondPage.data.map((c) => ({ index: c.index, text: decoder.decode(c.data) })),
      ).toEqual([{ index: 1, text: 'two' }]);
      expect(secondPage.hasMore).toBe(false);
      expect(secondPage.done).toBe(true);

      const streams = await world.streams.list(run.runId);
      expect(streams).toContain(name);
    });
  });

  describe('events.listByCorrelationId run scoping', () => {
    // A hook is addressable from any run, so two runs can emit events under
    // one correlation id. Interleave them three apiece so an unscoped lookup
    // alternates between the runs. The buckets are never cleared between
    // tests, so each case seeds its own correlation id and token.
    async function seedInterleavedRuns(correlationId: string) {
      const runA = await createRun('scoping-workflow-a');
      const runB = await createRun('scoping-workflow-b');

      const a1 = await world.events.create(runA.runId, {
        eventType: 'hook_created',
        correlationId,
        eventData: { token: `token-${correlationId}` },
      });
      const b1 = await world.events.create(runB.runId, {
        eventType: 'hook_received',
        correlationId,
        eventData: { payload: { request: 1 } },
      });
      const a2 = await world.events.create(runA.runId, {
        eventType: 'hook_received',
        correlationId,
        eventData: { payload: { request: 2 } },
      });
      const b2 = await world.events.create(runB.runId, {
        eventType: 'hook_received',
        correlationId,
        eventData: { payload: { request: 3 } },
      });
      const a3 = await world.events.create(runA.runId, {
        eventType: 'hook_received',
        correlationId,
        eventData: { payload: { request: 4 } },
      });
      const b3 = await world.events.create(runB.runId, {
        eventType: 'hook_received',
        correlationId,
        eventData: { payload: { request: 5 } },
      });

      return {
        runA: runA.runId,
        runB: runB.runId,
        a: [a1, a2, a3].map((r) => r.event!.eventId),
        b: [b1, b2, b3].map((r) => r.event!.eventId),
      };
    }

    it('scopes events to the requested run', async () => {
      const correlationId = 'hook-scoping-scoped';
      const seeded = await seedInterleavedRuns(correlationId);

      const result = await world.events.listByCorrelationId({
        correlationId,
        runId: seeded.runA,
        pagination: {},
      });

      expect(result.data.map((e) => e.eventId)).toEqual(seeded.a);
      expect(result.data.every((e) => e.runId === seeded.runA)).toBe(true);
      expect(result.hasMore).toBe(false);
    });

    it('paginates the scoped set without gaps or duplicates', async () => {
      const correlationId = 'hook-scoping-paginated';
      const seeded = await seedInterleavedRuns(correlationId);

      const page1 = await world.events.listByCorrelationId({
        correlationId,
        runId: seeded.runA,
        pagination: { limit: 2 },
      });

      expect(page1.data.map((e) => e.eventId)).toEqual([seeded.a[0], seeded.a[1]]);
      expect(page1.hasMore).toBe(true);
      expect(page1.cursor).toBe(seeded.a[1]);

      const page2 = await world.events.listByCorrelationId({
        correlationId,
        runId: seeded.runA,
        pagination: { limit: 2, cursor: page1.cursor ?? undefined },
      });

      expect(page2.data.map((e) => e.eventId)).toEqual([seeded.a[2]]);
      expect(page2.hasMore).toBe(false);
    });
  });

  describe("resolveData: 'none' event data", () => {
    // `step_created` carries both a ref field (`input`) and display metadata
    // (`stepName`), so it distinguishes stripping refs from dropping eventData
    // wholesale. Event types outside the ref map are a no-op and prove nothing.
    it('strips only the ref field and keeps sibling metadata', async () => {
      const run = await createRun();
      await world.events.create(run.runId, { eventType: 'run_started' });
      const stepId = `step-strip-refs-${ulid()}`;
      await createStep(run.runId, stepId);

      const lean = await world.events.list({
        runId: run.runId,
        pagination: {},
        resolveData: 'none',
      });
      const leanEvent = expectEventType(
        lean.data.find((e) => e.eventType === 'step_created' && e.correlationId === stepId),
        'step_created',
      );
      expect(leanEvent.eventData).toEqual({ stepName: 'test-step' });

      const full = await world.events.list({ runId: run.runId, pagination: {} });
      const fullEvent = expectEventType(
        full.data.find((e) => e.eventType === 'step_created' && e.correlationId === stepId),
        'step_created',
      );
      expect(fullEvent.eventData).toEqual({ stepName: 'test-step', input: ['input1'] });
    });
  });
});
