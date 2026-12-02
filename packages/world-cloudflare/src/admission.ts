import {
  StartHookSchema,
  HookSchema,
  isTerminalWorkflowRunStatus,
  startHookId,
  validateUlidTimestamp,
  type Hook,
  type StartHook,
  type WorkflowRun,
} from '@workflow/world';
import type {
  ApplyEventFailure,
  ApplyEventOutcome,
  ApplyEventRequest,
  EventStore,
} from './apply-event.js';

export interface Candidate {
  token: string;
  cancelled?: boolean;
  conflictingRunId?: string;
  accepted?: boolean;
}

export function requestedStart(request: ApplyEventRequest) {
  const { data } = request;
  return data.eventType === 'run_created' || data.eventType === 'run_started'
    ? data.eventData?.startHook
    : undefined;
}

function invalid(message: string, reason: string): ApplyEventFailure {
  return { ok: false, code: 'START_REJECTED', message, reason };
}

export async function prepareCandidate(
  store: EventStore,
  request: ApplyEventRequest,
): Promise<ApplyEventFailure | null> {
  const start = requestedStart(request);
  if (!StartHookSchema.safeParse(start).success || !start)
    return invalid('A start hook is required', 'invalid');
  const candidate = await store.get<Candidate>('candidate');
  const run = await store.get<WorkflowRun>('run');
  if (
    (request.data.eventType === 'run_created' || !run) &&
    validateUlidTimestamp(request.runId, 'wrun_')
  )
    return invalid('Invalid start candidate timestamp', 'expired');
  if (
    !request.runId.startsWith('wrun_') ||
    !start.token ||
    (start.hookId && start.hookId !== startHookId(request.runId))
  )
    return invalid('Invalid start hook', 'invalid');
  if (
    start.tokenRetentionUntil &&
    +new Date(start.tokenRetentionUntil) > Date.now() + 365 * 86400000
  )
    return invalid('Start hook retention exceeds one year', 'invalid');
  if (candidate && candidate.token !== start.token)
    return invalid('Candidate token differs', 'token_mismatch');
  if (candidate?.cancelled) return invalid('Candidate was cancelled', 'expired');
  if (candidate?.conflictingRunId)
    return {
      ok: false,
      code: 'START_CONFLICT',
      message: 'Start token already claimed',
      conflictingRunId: candidate.conflictingRunId,
    };
  if (run && !candidate?.accepted)
    return invalid('Run already exists without this admission', 'ordinary_run');
  if (!candidate) await store.put('candidate', { token: start.token });
  return null;
}

export async function admitCandidate(
  store: EventStore,
  request: ApplyEventRequest,
  start: StartHook,
  write: (request: ApplyEventRequest) => Promise<ApplyEventOutcome>,
): Promise<ApplyEventOutcome> {
  const failure = await prepareCandidate(store, request);
  if (failure) return failure;
  const { data, runId } = request;
  const candidate = await store.get<Candidate>('candidate');
  if (candidate?.accepted) {
    const run = await store.get<WorkflowRun>('run');
    if (!run) throw new Error('Accepted candidate has no run');
    if (data.eventType === 'run_created' || isTerminalWorkflowRunStatus(run.status))
      return { ok: true, run, releasedHooks: [] };
    return write(request);
  }
  if (request.tokenHolder) {
    const { runId: conflictingRunId } = request.tokenHolder;
    await store.put('candidate', { token: start.token, conflictingRunId });
    return {
      ok: false,
      code: 'START_CONFLICT',
      message: 'Start token already claimed',
      conflictingRunId,
    };
  }
  const hookId = startHookId(runId);
  if ((data.eventType !== 'run_created' && data.eventType !== 'run_started') || !data.eventData)
    return invalid('Missing run input', 'invalid');
  const enriched = { ...start, hookId };
  const admitted = structuredClone(data);
  if (!admitted.eventData) return invalid('Missing run input', 'invalid');
  admitted.eventData.startHook = enriched;
  const outcome = await write({ ...request, data: admitted });
  if (!outcome.ok || !outcome.run) return outcome;
  const hook: Hook = HookSchema.parse({
    ...enriched,
    runId,
    ownerId: '',
    projectId: '',
    environment: '',
    createdAt: outcome.run.createdAt,
    specVersion: outcome.run.specVersion,
    isWebhook: false,
    resumeContext: {
      workflowName: outcome.run.workflowName,
      deploymentId: outcome.run.deploymentId,
      runSpecVersion: outcome.run.specVersion,
    },
  });
  await store.put('hook:' + hookId, hook);
  await store.put('candidate', { token: start.token, accepted: true });
  return { ...outcome, hookToIndex: hook };
}
