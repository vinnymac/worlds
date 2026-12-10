import { describe, expect, it, vi } from 'vitest';
import { createWorld } from '../src/index.js';
import { createMockEnv } from '../src/test-mocks.js';

describe('forced hook transfers', () => {
  it.each(['victim', 'winner', 'pointer', 'unlock'])(
    'converges after the %s write loses its reply',
    async (fault) => {
      const env = createMockEnv();
      const world = createWorld({ env });
      const token = crypto.randomUUID();
      async function run() {
        const result = await world.events.create(null, {
          eventType: 'run_created',
          eventData: { workflowName: 'transfer', deploymentId: 'd', input: [] },
        });
        return result.run!.runId;
      }
      const victim = await run();
      const winner = await run();
      const oldId = 'hook_' + crypto.randomUUID();
      const nextId = 'hook_' + crypto.randomUUID();
      await world.events.create(victim, {
        eventType: 'hook_created',
        correlationId: oldId,
        eventData: { token },
      });
      const actor = (id: string) => env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(id));
      const participant = actor(fault === 'winner' ? winner : victim);
      const interrupted = new Error('lost transfer reply');
      if (fault === 'pointer') {
        const target = actor('hook-id:' + nextId);
        const put = target.setHookPointer.bind(target);
        vi.spyOn(target, 'setHookPointer').mockImplementationOnce(async (pointer) => {
          await put(pointer);
          throw interrupted;
        });
      } else if (fault === 'unlock') {
        const release = participant.releaseTransfer.bind(participant);
        vi.spyOn(participant, 'releaseTransfer').mockImplementationOnce(async (id) => {
          await release(id);
          throw interrupted;
        });
      } else {
        const apply = participant.applyTransfer.bind(participant);
        vi.spyOn(participant, 'applyTransfer').mockImplementationOnce(async (id) => {
          await apply(id);
          throw interrupted;
        });
      }
      await expect(
        world.events.create(winner, {
          eventType: 'hook_created',
          correlationId: nextId,
          eventData: { token, force: true },
        }),
      ).rejects.toThrow('lost transfer reply');
      const reader = createWorld({ env });
      await expect(
        reader.events.create(victim, {
          eventType: 'hook_received',
          correlationId: oldId,
          eventData: { token, payload: [] },
        }),
      ).rejects.toMatchObject({
        name: 'HookForceClaimedError',
        claimedByRunId: winner,
        claimedByHookId: nextId,
      });
      expect(await reader.hooks.getByToken(token)).toMatchObject({
        hookId: nextId,
        runId: winner,
        claimedFrom: { runId: victim, hookId: oldId },
      });
      expect(await reader.hooks.get(nextId)).toMatchObject({ runId: winner });
      expect((await reader.events.list({ runId: victim })).data.map((e) => e.eventType)).toEqual([
        'run_created',
        'hook_created',
        'hook_disposed',
      ]);
      expect((await reader.events.list({ runId: winner })).data.map((e) => e.eventType)).toEqual([
        'run_created',
        'hook_created',
      ]);
    },
  );
});
