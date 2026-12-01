import { describe, expect, it, vi } from 'vitest';
import { createWorld } from '../src/index.js';
import { createMockEnv } from '../src/test-mocks.js';

describe('rate reservations', () => {
  it('finishes a lost key-object reply without reserving twice or accepting a stale fence', async () => {
    const env = createMockEnv();
    const world = createWorld({ env });
    const makeRun = async () =>
      (
        await world.events.create(null, {
          eventType: 'run_created',
          specVersion: 10,
          eventData: { workflowName: 'rate', deploymentId: 'd', input: [] },
        })
      ).run!.runId;
    const id = await makeRun();
    const second = await makeRun();
    const key = crypto.randomUUID();
    const clock = new Date('2026-01-01T00:00:00Z');
    const request = (correlationId: string) => ({
      eventType: 'rate_created' as const,
      correlationId,
      eventData: { key, limit: 1, periodMs: 10_000, expiresAt: new Date(+clock + 15_000) },
    });
    const fence = (expectedSeqInBand: number) => ({ inBand: true, expectedSeqInBand });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clock);
    try {
      const actor = env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName('rate:' + key));
      const write = actor.reserveRate.bind(actor);
      vi.spyOn(actor, 'reserveRate').mockImplementationOnce(async (pending) => {
        await write(pending);
        throw new Error('lost reservation reply');
      });
      await expect(world.events.create(id, request('a'), fence(1))).rejects.toThrow(
        'lost reservation reply',
      );
      const peer = createWorld({ env });
      await expect(peer.events.create(id, request('stale'), fence(1))).rejects.toMatchObject({
        name: 'InBandSupersededError',
      });
      expect((await peer.events.list({ runId: id })).data.map((e) => e.eventType)).toEqual([
        'run_created',
        'rate_acquired',
      ]);
      const delayed = await peer.events.create(second, request('b'), fence(1));
      expect(delayed.event).toMatchObject({
        eventType: 'rate_created',
        eventData: { acquireAt: new Date(+clock + 10_000) },
      });
      const refused = await peer.events.create(id, request('c'), fence(2));
      expect(refused.event).toMatchObject({
        eventType: 'rate_failed',
        eventData: { reason: 'max_wait' },
      });
      const wake = {
        eventType: 'rate_acquired' as const,
        correlationId: 'b',
        eventData: { createdSlot: 2 },
      };
      await expect(peer.events.create(second, wake, fence(2))).rejects.toMatchObject({
        name: 'TooEarlyError',
      });
      vi.setSystemTime(+clock + 10_000);
      expect((await peer.events.create(second, wake, fence(2))).event).toMatchObject({
        eventType: 'rate_acquired',
        eventData: { acquireAt: new Date(+clock + 10_000) },
      });
      await expect(peer.events.create(second, wake, fence(3))).rejects.toMatchObject({
        name: 'EntityConflictError',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
