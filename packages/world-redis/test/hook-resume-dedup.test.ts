import { RedisContainer } from '@testcontainers/redis';
import { EntityConflictError, HookNotFoundError } from '@workflow/errors';
import type { CreateEventRequest, Event } from '@workflow/world';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { capabilities } from '../src/capabilities.js';
import { createEventsStorage, createRunsStorage } from '../src/storage.js';

describe('hook resume deduplication (Redis integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: Awaited<ReturnType<RedisContainer['start']>>;
  let redis: Redis;
  let runs: ReturnType<typeof createRunsStorage>;
  let events: ReturnType<typeof createEventsStorage>;

  const keyPrefix = 'workflow:resume:';
  const hookId = 'resume-hook';
  const token = 'resume-token';
  const params = { resumeId: 'resume-1', resumePayloadDigest: 'digest-1' };
  const received = {
    eventType: 'hook_received',
    correlationId: hookId,
    eventData: { token, payload: new Uint8Array([1]) },
  } satisfies CreateEventRequest;

  beforeAll(async () => {
    container = await new RedisContainer('redis:8-alpine').start();
    redis = new Redis(container.getConnectionUrl());
    runs = createRunsStorage({ redis, keyPrefix });
    events = createEventsStorage({ redis, keyPrefix });
  }, 120_000);

  beforeEach(async () => {
    const keys = await redis.keys(`${keyPrefix}*`);
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    redis?.disconnect();
    await container?.stop();
  });

  async function runWithHook(attributes?: Record<string, string>): Promise<string> {
    const { run } = await events.create(null, {
      eventType: 'run_created',
      eventData: {
        deploymentId: 'd',
        workflowName: 'wf',
        input: new Uint8Array([0]),
        ...(attributes ? { attributes, allowReservedAttributes: true as const } : {}),
      },
    });
    if (!run) throw new Error('run_created returned no run');
    await events.create(run.runId, { eventType: 'run_started' });
    await events.create(run.runId, {
      eventType: 'hook_created',
      correlationId: hookId,
      eventData: { token },
    });
    return run.runId;
  }

  async function log(runId: string): Promise<Event[]> {
    return (await events.list({ runId, pagination: { limit: 1000 } })).data;
  }

  async function deliveries(runId: string): Promise<Event[]> {
    return (await log(runId)).filter((event) => event.eventType === 'hook_received');
  }

  const resumesKey = (runId: string) => `${keyPrefix}hook_resumes:${runId}`;

  it('is declared', () => {
    expect(capabilities.hookResumeDedup).toBe(true);
  });

  it('answers a sequential retry with the first delivery', async () => {
    const runId = await runWithHook();
    const { event } = await events.create(runId, received, params);
    expect(event).toMatchObject({ resumeId: params.resumeId, eventData: received.eventData });
    const retry = await events.create(runId, received, params);
    expect(retry.event).toEqual(event);
    expect(await deliveries(runId)).toEqual([event]);
  });

  it('commits one event for 16 concurrent deliveries of one resume', async () => {
    const runId = await runWithHook();
    const before = (await log(runId)).length;
    const results = await Promise.all(
      Array.from({ length: 16 }, () => events.create(runId, received, params)),
    );
    const [first] = results;
    for (const result of results) expect(result.event).toEqual(first?.event);
    expect(await deliveries(runId)).toEqual([first?.event]);
    expect((await log(runId)).length).toBe(before + 1);
  });

  it('recovers the committed delivery after the reply is lost', async () => {
    const runId = await runWithHook();
    const lost = new Error('reply lost after commit');
    const send = redis.sendCommand.bind(redis);
    let dropped = false;
    const fault = vi.spyOn(redis, 'sendCommand').mockImplementation((command, stream) => {
      const reply = send(command, stream);
      const isAppend = command.args.some((arg) => String(arg) === resumesKey(runId));
      if (dropped || !isAppend || !(reply instanceof Promise)) return reply;
      dropped = true;
      return reply.then(() => Promise.reject(lost));
    });
    try {
      await expect(events.create(runId, received, params)).rejects.toBe(lost);
    } finally {
      fault.mockRestore();
    }
    expect(dropped).toBe(true);
    const committed = await deliveries(runId);
    expect(committed).toHaveLength(1);
    const retry = await events.create(runId, received, params);
    expect(retry.event).toEqual(committed[0]);
    expect(await deliveries(runId)).toEqual(committed);
  });

  it('delivers distinct resume IDs as distinct events', async () => {
    const runId = await runWithHook();
    const first = await events.create(runId, received, params);
    const second = await events.create(
      runId,
      { ...received, eventData: { token, payload: new Uint8Array([2]) } },
      { resumeId: 'resume-2', resumePayloadDigest: 'digest-2' },
    );
    expect(second.event).toMatchObject({ resumeId: 'resume-2' });
    expect(second.event?.eventId).not.toBe(first.event?.eventId);
    expect(await deliveries(runId)).toEqual([first.event, second.event]);
  });

  it('answers a retry after the hook is disposed and the run has ended', async () => {
    const runId = await runWithHook();
    const { event } = await events.create(runId, received, params);
    await events.create(runId, { eventType: 'hook_disposed', correlationId: hookId });
    const afterDisposal = (await log(runId)).length;
    expect((await events.create(runId, received, params)).event).toEqual(event);
    await expect(
      events.create(runId, received, { resumeId: 'resume-new', resumePayloadDigest: 'd' }),
    ).rejects.toThrow(HookNotFoundError);
    expect((await log(runId)).length).toBe(afterDisposal);

    await events.create(runId, { eventType: 'run_cancelled' });
    const afterEnd = (await log(runId)).length;
    expect((await events.create(runId, received, params)).event).toEqual(event);
    expect((await log(runId)).length).toBe(afterEnd);
    expect(await deliveries(runId)).toEqual([event]);
  });

  it('refuses a resume ID reused for another hook or payload', async () => {
    const runId = await runWithHook();
    const { event } = await events.create(runId, received, params);
    await expect(
      events.create(runId, { ...received, correlationId: 'other-hook' }, params),
    ).rejects.toThrow(EntityConflictError);
    await expect(
      events.create(runId, received, { ...params, resumePayloadDigest: 'other-digest' }),
    ).rejects.toThrow(EntityConflictError);
    // A retry without a digest cannot conflict on one.
    expect((await events.create(runId, received, { resumeId: params.resumeId })).event).toEqual(
      event,
    );
    expect(await deliveries(runId)).toEqual([event]);
  });

  it('drops the resume claims when zero retention purges the run', async () => {
    const runId = await runWithHook({ $retention: '0' });
    await events.create(runId, received, params);
    expect(await redis.exists(resumesKey(runId))).toBe(1);
    await events.create(runId, { eventType: 'run_completed', eventData: { output: undefined } });
    expect(await redis.exists(resumesKey(runId))).toBe(0);
    await expect(events.create(runId, received, params)).rejects.toThrow(EntityConflictError);
  });

  it('drops the resume claims when deleteDataMany purges the run', async () => {
    const runId = await runWithHook();
    const { event } = await events.create(runId, received, params);
    await events.create(runId, { eventType: 'run_completed', eventData: { output: undefined } });
    expect((await events.create(runId, received, params)).event).toEqual(event);
    if (!runs.deleteDataMany) throw new Error('runs.deleteDataMany is not implemented');
    const { results } = await runs.deleteDataMany({ runIds: [runId] });
    expect(results).toEqual([{ runId, outcome: 'deleted' }]);
    expect(await redis.exists(resumesKey(runId))).toBe(0);
    await expect(events.create(runId, received, params)).rejects.toThrow(EntityConflictError);
  });
});
