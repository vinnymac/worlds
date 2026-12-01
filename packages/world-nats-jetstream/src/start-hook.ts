import { WorkflowWorldError } from '@workflow/errors';
import {
  StartHookSchema,
  startHookId,
  validateUlidTimestamp,
  type StartHook,
} from '@workflow/world';
import type { StoredEventShape } from './storage.js';

export type Candidate =
  | { state: 'ordinary' }
  | { state: 'pending' | 'expired'; token: string }
  | { state: 'accepted'; token: string; tokenRevision: number }
  | { state: 'refused'; token: string; owner: string }
  | { state: 'committing'; token: string; tokenRevision: number; event: StoredEventShape };

export function rejectStart(reason: string): never {
  throw new WorkflowWorldError('Start candidate rejected: ' + reason, {
    status: 400,
    code: 'START_HOOK_ADMISSION_REJECTED',
    reason,
  });
}

export function checkedStart(runId: string, value: StartHook) {
  const parsed = StartHookSchema.safeParse(value);
  if (
    !parsed.success ||
    !parsed.data.token ||
    (value.hookId !== undefined && value.hookId !== startHookId(runId)) ||
    (value.tokenRetentionUntil &&
      +new Date(value.tokenRetentionUntil) > Date.now() + 365 * 86400000)
  )
    rejectStart('invalid');
  return { ...parsed.data, hookId: startHookId(runId) };
}

export function expired(runId: string) {
  return Boolean(validateUlidTimestamp(runId, 'wrun_'));
}
