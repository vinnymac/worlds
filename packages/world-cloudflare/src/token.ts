import { parse } from '@fantasticfour/shared';
import type { Hook } from '@workflow/world';
import type { ApplyEventRequest, EventStore } from './apply-event.js';
import type { CloudflareStorageConfig } from './storage.js';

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
  async function finish(request: ApplyEventRequest) {
    const outcome = await apply({ ...request, tokenHolder: null });
    await store.put('owner', outcome.ok ? (outcome.hookToIndex ?? null) : null);
    await store.delete('pending');
    return outcome;
  }
  async function owner() {
    const pending = await store.get<ApplyEventRequest>('pending');
    if (pending) await finish(pending);
    const stored = await store.get<Hook | null>('owner');
    if (stored !== undefined) return stored;
    const legacy = await env.WORKFLOW_INDEX.get(`hook:${token}`);
    return legacy ? parse<Hook>(legacy) : null;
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
