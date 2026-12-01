import type { BatchEventRequest, CreateEventBatchParams, EventBatchResult } from '@workflow/world';
import { eventIdToSlot } from '@workflow/world';
import {
  applyEvent,
  finishRate,
  lastCommittedSlot,
  type ApplyEventFailure,
  type EventStore,
} from './apply-event.js';
import type { RatePending, RateResult } from './rate.js';

export interface Batch {
  runId: string;
  items: BatchEventRequest[];
  params: CreateEventBatchParams;
}
type Attempt =
  | { result: EventBatchResult }
  | { failure: ApplyEventFailure }
  | { pending: RatePending; index: number };
type Transaction = (fn: (store: EventStore) => Promise<Attempt>) => Promise<Attempt>;

const statuses: Partial<Record<ApplyEventFailure['code'], number>> = {
  ENTITY_CONFLICT: 409,
  TOO_EARLY: 425,
  RATE_INVALID: 400,
  STEP_NOT_FOUND: 404,
  WAIT_NOT_FOUND: 404,
  WAIT_OUT_OF_BAND: 409,
  RUN_EXPIRED: 410,
};

export function validateBatch({ items, params }: Batch) {
  if (params.inBand && (!Number.isSafeInteger(params.eventCount) || (params.eventCount ?? -1) < 0))
    return 'A fenced batch requires eventCount';
  const targets = new Map<string, string>();
  let rateTail = false;
  for (const { event } of items) {
    const type = event.eventType;
    if (
      [
        'run_created',
        'run_started',
        'run_cancelled',
        'hook_created',
        'hook_received',
        'hook_disposed',
        'attr_set',
        'rate_failed',
      ].includes(type)
    )
      return 'Unsupported batch event: ' + type;
    const rate = type === 'rate_created' || type === 'rate_acquired';
    if (rateTail && !rate) return 'Rate items must end the batch';
    rateTail = rate;
    const id = event.correlationId ?? '';
    if (
      type === 'step_started' &&
      event.eventData?.input !== undefined &&
      !(params.inBand && event.eventData.inline)
    )
      return 'A batched step_started payload requires an in-band inline step';
    const previous = targets.get(id);
    if (
      previous &&
      !params.inBand &&
      !(
        previous === 'step_created' &&
        type === 'step_started' &&
        event.eventData?.input === undefined
      )
    )
      return 'Duplicate batch target: ' + id;
    targets.set(id, type);
  }
}

export async function runBatch(
  batch: Batch,
  transaction: Transaction,
  reserve: (pending: RatePending) => Promise<RateResult | null>,
) {
  const decisions = new Map<number, { slot: number; result: RateResult | null }>();
  const attemptId = crypto.randomUUID();
  const now = new Date();
  for (;;) {
    // A pending key decision rolls back this pass. Only the final pass commits.
    const attempt = await transaction(async (store) => {
      const result: EventBatchResult = { results: [], allocated: 0 };
      let allocated = 0;
      const base = await lastCommittedSlot(store);
      const refused = new Set<string>();
      for (const [index, item] of batch.items.entries()) {
        const { event: data } = item;
        const target = data.correlationId ?? '';
        if (refused.has(target) || (batch.params.inBand && refused.size)) {
          result.results.push({
            status: 409,
            error: 'batch-earlier-position-failed',
            message: 'An earlier item was refused',
          });
          continue;
        }
        const request = {
          ...batch.params,
          occurredAt: item.occurredAt,
          runId: batch.runId,
          data,
          now,
          expectedSeqInBand:
            batch.params.expectedSeqInBand === undefined
              ? undefined
              : batch.params.expectedSeqInBand + allocated,
          eventCount: allocated ? undefined : batch.params.eventCount,
          rateRequestId: attemptId + '/' + index,
        };
        let outcome = await applyEvent(store, request);
        if (
          !outcome.ok &&
          outcome.pending &&
          outcome.pending.request.rateRequestId === request.rateRequestId
        ) {
          const receipt = decisions.get(index);
          if (!receipt || receipt.slot !== outcome.pending.slot)
            return { pending: outcome.pending, index };
          const decision = receipt.result;
          if (!decision) {
            await store.delete('ratePending');
            refused.add(target);
            result.results.push({
              status: 503,
              error: 'rate-decision-failed',
              message: 'Rate decision unavailable',
            });
            continue;
          }
          outcome = await finishRate(store, outcome.pending, decision);
        }
        if (!outcome.ok) {
          const status = statuses[outcome.code];
          if (!status) return { failure: outcome };
          refused.add(target);
          result.results.push({
            status,
            error:
              outcome.code === 'WAIT_OUT_OF_BAND'
                ? 'wait-completion-in-band-only'
                : status === 409
                  ? 'conflict'
                  : outcome.code.toLowerCase(),
            message: outcome.message,
          });
        } else {
          if (!outcome.event) throw new Error('Batch item did not append an event');
          if (base === null || eventIdToSlot(outcome.event.eventId) !== base + allocated + 1)
            return {
              failure: {
                ok: false,
                code: 'FENCE_INVALID',
                message: 'A batch item must occupy exactly one slot',
              },
            };
          if (!allocated && outcome.eventPage) {
            result.events = outcome.eventPage.events;
            result.hasMore = outcome.eventPage.hasMore;
          }
          result.results.push({
            status: 200,
            event: outcome.event,
            run: outcome.run,
            step: outcome.step,
            wait: outcome.wait,
          });
          result.allocated = ++allocated;
        }
      }
      return { result };
    });
    if (!('pending' in attempt)) return attempt;
    try {
      const result = await reserve({ ...attempt.pending, batchAttempt: attemptId });
      decisions.set(attempt.index, { slot: attempt.pending.slot, result });
    } catch {
      decisions.set(attempt.index, { slot: attempt.pending.slot, result: null });
    }
  }
}
