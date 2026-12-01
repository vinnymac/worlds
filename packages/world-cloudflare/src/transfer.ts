import {
  isTerminalWorkflowRunStatus,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  type Hook,
  type WorkflowRun,
} from '@workflow/world';
import {
  applyEvent,
  type ApplyEventFailure,
  type ApplyEventOutcome,
  type ApplyEventRequest,
  type EventStore,
} from './apply-event.js';
import type { HookPointer } from './token.js';
import type { CloudflareStorageConfig } from './storage.js';

type Origin = NonNullable<Hook['claimedFrom']>;
export interface Transfer {
  id: string;
  victim: HookPointer;
  request: ApplyEventRequest;
}
export type TransferRole = 'victim' | 'winner' | 'both';
type Prepared = { ok: true; origin?: Origin; outcome?: ApplyEventOutcome } | ApplyEventFailure;
interface Plan {
  id: string;
  token: string;
  keys: string[];
  prepared: Prepared;
}
type Change = { value: unknown } | { deleted: true };
const lockKey = 'transferLock';
const planKey = 'transferPlan';

export async function prepareTransfer(
  store: EventStore,
  transfer: Transfer,
  role: TransferRole,
  origin?: Origin,
): Promise<Prepared> {
  const { id, request, victim } = transfer;
  const { data } = request;
  if (data.eventType !== 'hook_created') throw new Error('Expected hook creation');
  const prior = await store.get<Plan>(planKey);
  if (prior) {
    if (prior.id === id) return prior.prepared;
    return {
      ok: false,
      code: 'TRANSFER_BUSY',
      message: 'Run is preparing another hook transfer',
      blockedToken: prior.token,
    };
  }
  if (await store.get('transferFinished:' + id))
    return { ok: false, code: 'ENTITY_CONFLICT', message: 'Transfer already finished' };
  const undo = new Map<string, unknown>();
  const changes = new Map<string, Change>();
  async function remember(key: string) {
    if (!undo.has(key)) undo.set(key, await store.get(key));
  }
  const capture: EventStore = {
    ...store,
    async put(key, value) {
      await remember(key);
      await store.put(key, value);
      changes.set(key, { value });
    },
    async delete(key) {
      await remember(key);
      const deleted = await store.delete(key);
      changes.set(key, { deleted: true });
      return deleted;
    },
  };
  let outcome: ApplyEventOutcome | undefined;
  try {
    if (role !== 'winner') {
      const run = await store.get<WorkflowRun>('run');
      const hook = await store.get<Hook>('hook:' + victim.hookId);
      if (!run || hook?.token !== victim.token)
        return { ok: false, code: 'VICTIM_GONE', message: 'The prior hook has been disposed' };
      const live = !isTerminalWorkflowRunStatus(run.status);
      if (live && (run.specVersion ?? 0) < SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM)
        return {
          ok: false,
          code: 'VICTIM_OLD',
          message: 'The prior run cannot replay a forced disposal',
        };
      origin = {
        runId: victim.runId,
        hookId: victim.hookId,
        ...(live && {
          workflowName: run.workflowName,
          deploymentId: run.deploymentId,
          runSpecVersion: run.specVersion,
        }),
      };
      const successor = { runId: request.runId, hookId: data.correlationId };
      if (live) {
        const disposed = await applyEvent(capture, {
          runId: victim.runId,
          now: new Date(),
          data: {
            eventType: 'hook_disposed',
            correlationId: victim.hookId,
            eventData: { token: victim.token, forceClaimedBy: successor },
          },
        });
        if (!disposed.ok) return disposed;
        await capture.delete('release:' + victim.hookId);
      } else {
        await capture.delete('hook:' + victim.hookId);
      }
      await capture.put('redirect:' + victim.hookId, { ...successor, token: victim.token });
    }
    if (role !== 'victim') {
      if (!origin) throw new Error('Missing hook transfer origin');
      if (await capture.get('hookevent:' + data.correlationId))
        return { ok: false, code: 'ENTITY_CONFLICT', message: 'Claiming hook id already used' };
      outcome = await applyEvent(capture, {
        ...request,
        now: new Date(),
        tokenHolder: null,
        claimedFrom: origin,
      });
      if (!outcome.ok) return outcome;
    }
  } finally {
    for (const [key, original] of undo) {
      if (original === undefined) await store.delete(key);
      else await store.put(key, original);
    }
  }
  const prepared = { ok: true as const, origin, outcome };
  for (const [key, change] of changes) await store.put('transferValue:' + key, change);
  await store.put(planKey, { id, token: victim.token, keys: [...changes.keys()], prepared });
  await store.put(lockKey, { id, token: victim.token });
  return prepared;
}

export async function applyTransfer(store: EventStore, id: string) {
  const plan = await store.get<Plan>(planKey);
  if (plan?.id !== id) throw new Error('Missing prepared hook transfer');
  for (const key of plan.keys) {
    const change = await store.get<Change>('transferValue:' + key);
    if (!change) throw new Error('Missing staged hook transfer value');
    if ('deleted' in change) await store.delete(key);
    else await store.put(key, change.value);
  }
}

export async function releaseTransfer(store: EventStore, id: string) {
  const plan = await store.get<Plan>(planKey);
  if (plan?.id === id) {
    for (const key of plan.keys) await store.delete('transferValue:' + key);
    await store.delete(planKey);
    await store.delete(lockKey);
  }
  await store.put('transferFinished:' + id, true);
}

type Journal = { id: string; victim: HookPointer; winnerId: string } & (
  | { phase: 'prepare'; request: ApplyEventRequest }
  | { phase: 'commit' | 'release' | 'abort'; result: ApplyEventOutcome }
);

export async function driveTransfer(
  store: EventStore,
  env: CloudflareStorageConfig['env'],
  journal: Journal,
): Promise<ApplyEventOutcome> {
  const stub = (name: string) => env.WORKFLOW_DB.get(env.WORKFLOW_DB.idFromName(name));
  const victim = stub(journal.victim.runId);
  const winner = stub(journal.winnerId);
  const same = journal.victim.runId === journal.winnerId;
  const transition = async (
    phase: 'commit' | 'release' | 'abort',
    result: ApplyEventOutcome,
  ): Promise<Journal> => {
    const next = {
      id: journal.id,
      victim: journal.victim,
      winnerId: journal.winnerId,
      phase,
      result,
    };
    await store.put('transfer', next);
    return next;
  };
  if (journal.phase === 'prepare') {
    let prepared: Prepared;
    try {
      prepared = await victim.prepareTransfer(journal, same ? 'both' : 'victim');
      if (prepared.ok && !same)
        prepared = await winner.prepareTransfer(journal, 'winner', prepared.origin);
    } catch (error) {
      // A lost prepare reply is safe to abort. Neither log has changed.
      prepared = { ok: false, code: 'TRANSFER_FAILED', message: String(error) };
    }
    if (!prepared.ok) journal = await transition('abort', prepared);
    else if (prepared.outcome?.ok) {
      try {
        journal = await transition('commit', prepared.outcome);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        journal = await transition('abort', {
          ok: false,
          code: 'VALUE_TOO_LARGE',
          message: error.message,
        });
      }
    } else throw new Error('Missing hook transfer outcome');
  }
  if (journal.phase === 'commit') {
    await victim.applyTransfer(journal.id);
    if (!same) await winner.applyTransfer(journal.id);
    const hook = journal.result?.ok && journal.result.hook;
    if (!hook) throw new Error('Missing winning hook');
    const owner = { runId: hook.runId, hookId: hook.hookId, token: hook.token };
    await stub('hook-id:' + hook.hookId).setHookPointer(owner);
    await store.put('owner', owner);
    journal = await transition('release', journal.result);
  }
  await victim.releaseTransfer(journal.id);
  if (!same) await winner.releaseTransfer(journal.id);
  await store.delete('transfer');
  if (journal.phase === 'prepare') throw new Error('Missing hook transfer decision');
  return journal.result;
}

export async function resumeTransfer(store: EventStore, env: CloudflareStorageConfig['env']) {
  const journal = await store.get<Journal>('transfer');
  if (journal) await driveTransfer(store, env, journal);
}

export async function startTransfer(
  store: EventStore,
  env: CloudflareStorageConfig['env'],
  victim: HookPointer,
  request: ApplyEventRequest,
) {
  const journal: Journal = {
    id: crypto.randomUUID(),
    victim: { runId: victim.runId, hookId: victim.hookId, token: victim.token },
    request,
    winnerId: request.runId,
    phase: 'prepare',
  };
  await store.put('transfer', journal);
  return driveTransfer(store, env, journal);
}
