import { slotToEventId } from '@workflow/world';
import { it, expect, vi } from 'vitest';
import { inBandFenceConformance } from '@workflow/world/test-support/in-band-fence-conformance.js';
import { createWorld } from '../src/index.js';
import { createMockEnv } from '../src/test-mocks.js';

const env = createMockEnv();
const world = createWorld({ env });
inBandFenceConformance({
  name: 'Cloudflare',
  events: () => world.events,
  capabilities: () => world.capabilities,
  newRunId: () => null,
  atRunCreation: 1,
  secondEvents: () => createWorld({ env }).events,
});

const peer = createWorld({ env });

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
    const complete = { eventType: 'wait_completed' as const, correlationId: 'late', eventData: {} };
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
  const stub = env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(id));
  const apply = stub.applyEvent.bind(stub);
  const fault = vi.spyOn(stub, 'applyEvent').mockImplementationOnce(async (request) => {
    await apply(request);
    throw new Error('lost resume reply');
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
