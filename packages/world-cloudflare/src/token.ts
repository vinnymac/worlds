import { resumeTransfer, startTransfer } from './transfer.js';
import { parse } from '@fantasticfour/shared';
import { requestedStart } from './admission.js';
import {
  startHookId,
  validateUlidTimestamp,
  isTerminalWorkflowRunStatus,
  type Hook,
} from '@workflow/world';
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
  async function admissionHolder(): Promise<HookPointer | null> {
    const held = await store.get<HookPointer>('admission');
    if (!held) return null;
    const stub = env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(held.runId));
    const candidate = await stub.getCandidate();
    if (
      !candidate?.accepted &&
      !candidate?.cancelled &&
      !candidate?.conflictingRunId &&
      !validateUlidTimestamp(held.runId, 'wrun_')
    )
      return held;
    const hook = await stub.getHook(held.hookId);
    if (candidate?.accepted && hook?.token === token) {
      await env.WORKFLOW_DB.get(
        env.WORKFLOW_DB.idFromName('hook-id:' + held.hookId),
      ).setHookPointer(held);
      await store.put('owner', held);
    }
    await store.delete('admission');
    return null;
  }
  async function owner() {
    await resumeTransfer(store, env);
    const pending = await store.get<ApplyEventRequest>('pending');
    if (pending) await finish(pending, true);
    await admissionHolder();
    const stored = await store.get<Hook | null>('owner');
    if (stored === null) return null;
    const legacy = stored === undefined ? await env.WORKFLOW_INDEX.get('hook:' + token) : null;
    const candidate = stored ?? (legacy ? parse<Hook>(legacy) : null);
    if (!candidate) return null;
    const run = env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(candidate.runId));
    const active = await run.getHook(candidate.hookId);
    if (
      active?.token === token &&
      (!active.tokenRetentionUntil ||
        +active.tokenRetentionUntil > Date.now() ||
        !isTerminalWorkflowRunStatus((await run.getRun())!.status))
    )
      return active;
    await store.put('owner', null);
    if (legacy) await env.WORKFLOW_INDEX.delete('hook:' + token);
    return null;
  }
  return {
    owner,
    async create(request: ApplyEventRequest) {
      const existing = (await owner()) ?? (await admissionHolder());
      const start = requestedStart(request);
      if (start) {
        const candidate = await env.WORKFLOW_DB.get(
          env.WORKFLOW_DB.idFromName(request.runId),
        ).getCandidate();
        if (candidate?.accepted || (existing && existing.runId !== request.runId))
          return apply({ ...request, tokenHolder: existing });
        const held = { token, runId: request.runId, hookId: startHookId(request.runId) };
        await store.put('admission', held);
        const outcome = await apply({ ...request, tokenHolder: null });
        if (!outcome.ok) await store.delete('admission');
        else await admissionHolder();
        return outcome;
      }
      if (
        existing &&
        'createdAt' in existing &&
        request.data.eventType === 'hook_created' &&
        request.data.eventData.force
      ) {
        if (existing.runId === request.runId && existing.hookId === request.data.correlationId) {
          const hook = await env.WORKFLOW_DB.get(
            env.WORKFLOW_DB.idFromName(existing.runId),
          ).getHook(existing.hookId);
          if (hook?.claimedFrom) return { ok: true as const, hook, releasedHooks: [] };
        } else {
          const transferred = await startTransfer(store, env, existing, request);
          if (!transferred.ok && transferred.code === 'VICTIM_OLD')
            return apply({
              ...request,
              tokenHolder: existing,
              forceRefusedReason: 'victim-spec-version',
            });
          if (!transferred.ok && transferred.code === 'VICTIM_GONE') {
            await store.put('pending', request);
            return finish(request);
          }
          return transferred;
        }
      }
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
