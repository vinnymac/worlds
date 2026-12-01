import { parse } from '@fantasticfour/shared';
import type { Hook } from '@workflow/world';
import type { ApplyEventRequest, EventStore } from './apply-event.js';
import type { CloudflareStorageConfig } from './storage.js';

export type HookPointer = Pick<Hook, 'token' | 'hookId' | 'runId'>;

// The caller serializes all operations on the token's object, including
// external RPC. A durable pending request repairs a crash between objects.
export function tokenCoordinator(
  store: EventStore,
  env: CloudflareStorageConfig['env'],
  token: string,
) {
  async function apply(request: ApplyEventRequest) {
    return env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(request.runId)).applyEvent(request);
  }
  async function finish(request: ApplyEventRequest, recovering = false) {
    const existing =
      recovering && request.data.eventType === 'hook_created'
        ? await env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(request.runId)).getHook(
            request.data.correlationId,
          )
        : null;
    const outcome =
      existing?.token === token
        ? { ok: true as const, hook: existing, hookToIndex: existing, releasedHooks: [] }
        : await apply({ ...request, tokenHolder: null });
    if (outcome.ok && outcome.hookToIndex) {
      const { runId, hookId, token } = outcome.hookToIndex;
      await env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName('hook-id:' + hookId)).setHookPointer({
        runId,
        hookId,
        token,
      });
    }
    const hook = outcome.ok && outcome.hookToIndex;
    await store.put(
      'owner',
      hook ? { hookId: hook.hookId, runId: hook.runId, token: hook.token } : null,
    );
    await store.delete('pending');
    return outcome;
  }
  async function owner() {
    const pending = await store.get<ApplyEventRequest>('pending');
    if (pending) await finish(pending, true);
    const stored = await store.get<Hook | null>('owner');
    if (stored === null) return null;
    const legacy = stored === undefined ? await env.WORKFLOW_INDEX.get('hook:' + token) : null;
    const candidate = stored ?? (legacy ? parse<Hook>(legacy) : null);
    if (!candidate) return null;
    const run = env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(candidate.runId));
    const active = await run.getHook(candidate.hookId);
    if (active?.token === token) return active;
    await store.put('owner', null);
    if (legacy) await env.WORKFLOW_INDEX.delete('hook:' + token);
    return null;
  }
  return {
    owner,
    async create(request: ApplyEventRequest) {
      const existing = await owner();
      if (existing)
        return apply({
          ...request,
          tokenHolder: { runId: existing.runId, hookId: existing.hookId },
        });
      await store.put('pending', request);
      return finish(request);
    },
    async release(runId: string, hookId: string) {
      const existing = await owner();
      if (existing?.runId === runId && existing.hookId === hookId) {
        await store.put('owner', null);
        await env.WORKFLOW_INDEX.delete(`hook:${token}`);
      }
    },
  };
}
