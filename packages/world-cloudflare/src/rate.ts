import {
  assertRateLimitKeyAllowed,
  decideRateLimit,
  decideRateWake,
  isTerminalWorkflowRunStatus,
  MAX_RATE_WAIT_MS,
  RATE_MAX_LATE_WAKES,
  rateLimitIntervalUs,
  rateLimitToleranceUs,
  SPEC_VERSION_RATE_LIMITS,
  slotToEventId,
  validateRateLimitCall,
  type Event,
  type WorkflowRun,
} from '@workflow/world';
import type { ApplyEventFailure, ApplyEventRequest, EventStore } from './apply-event.js';

type Call = Parameters<typeof validateRateLimitCall>[0] & {
  expiresAt: Date;
  creatorMessageId?: string;
  lateWakes?: number;
};
export type RateResult = {
  eventType: 'rate_created' | 'rate_acquired' | 'rate_failed';
  eventData: Call & {
    acquireAt: Date;
    reason?: 'max_wait';
    createdSlot?: number;
  };
};
export interface RatePending {
  batchAttempt?: string;
  runId: string;
  slot: number;
  request: ApplyEventRequest;
  call: Call;
  now: Date;
}

export async function prepareRate(
  store: EventStore,
  request: ApplyEventRequest,
  run: WorkflowRun | undefined,
  slot: number,
  now: Date,
): Promise<ApplyEventFailure | RateResult> {
  const { data } = request;
  const invalid = (message: string): ApplyEventFailure => ({
    ok: false,
    code: 'RATE_INVALID',
    message,
  });
  const conflict = (message: string): ApplyEventFailure => ({
    ok: false,
    code: 'ENTITY_CONFLICT',
    message,
  });
  if (!run) return { ok: false, code: 'RUN_NOT_FOUND', message: 'Missing run' };
  if (run.specVersion !== SPEC_VERSION_RATE_LIMITS || !request.inBand)
    return invalid('Rate events require a fenced spec 10 run');
  if (isTerminalWorkflowRunStatus(run.status))
    return conflict('Cannot acquire a rate slot on a terminal run');
  if (data.eventType !== 'rate_created' && data.eventType !== 'rate_acquired')
    return invalid('Only the world may fail a rate call');
  const createdSlot = data.eventType === 'rate_acquired' ? data.eventData.createdSlot : undefined;
  if (
    data.eventType === 'rate_acquired' &&
    (!Number.isSafeInteger(createdSlot) || (createdSlot ?? 0) < 1)
  )
    return invalid('A positive createdSlot is required');
  let after = createdSlot ? 'event:' + slotToEventId(createdSlot) : undefined;
  for (;;) {
    const events = await store.list<Event>({ prefix: 'event:', startAfter: after, limit: 64 });
    for (const [key, event] of events) {
      if (event.correlationId === data.correlationId) return conflict('Rate call already recorded');
      after = key;
    }
    if (events.size < 64) break;
  }
  let call: Call;
  if (data.eventType === 'rate_created') {
    const { key, limit, periodMs, burst, expiresAt, creatorMessageId, allowReservedKey } =
      data.eventData;
    try {
      assertRateLimitKeyAllowed(key, allowReservedKey);
      validateRateLimitCall({ key, limit, periodMs, burst });
    } catch (error) {
      return invalid(error instanceof Error ? error.message : String(error));
    }
    if (!Number.isFinite(+new Date(expiresAt)))
      return invalid('Rate call requires a valid expiresAt');
    call = {
      key,
      limit,
      periodMs,
      expiresAt: new Date(expiresAt),
      ...(burst && burst > 1 ? { burst } : {}),
      ...(creatorMessageId ? { creatorMessageId } : {}),
    };
  } else {
    if (!createdSlot) return invalid('A positive createdSlot is required');
    const prior = await store.get<Event>('event:' + slotToEventId(createdSlot));
    if (
      prior?.eventType !== 'rate_created' ||
      prior.correlationId !== data.correlationId ||
      !prior.eventData.acquireAt
    )
      return conflict('Rate creation slot differs from this call');
    const {
      key,
      limit,
      periodMs,
      burst,
      expiresAt,
      acquireAt,
      lateWakes = 0,
      creatorMessageId,
    } = prior.eventData;
    const remaining = +acquireAt - +now;
    if (remaining > 0)
      return {
        ok: false,
        code: 'TOO_EARLY',
        message: 'Rate slot is not due',
        retryAfterSeconds: Math.ceil(remaining / 1000),
      };
    const wake = decideRateWake({ acquireAt, nowMs: +now, periodMs, lateWakes, expiresAt });
    call = { key, limit, periodMs, expiresAt, ...(burst ? { burst } : {}) };
    if (wake === 'fail')
      return {
        eventType: 'rate_failed',
        eventData: { ...call, acquireAt, reason: 'max_wait', lateWakes },
      };
    if (wake !== 'reserve_again')
      return { eventType: 'rate_acquired', eventData: { ...call, acquireAt, createdSlot } };
    call = { ...call, creatorMessageId, lateWakes: Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES) };
  }
  const pending = { runId: run.runId, slot, request, call, now };
  await store.put('ratePending', pending);
  return { ok: false, code: 'RATE_PENDING', message: 'A rate reservation is pending', pending };
}

// Each key object serializes its clock and the latest receipt per run in one
// transaction. A delayed retry can never move the clock a second time.
export async function reserveRate(
  store: EventStore,
  pending: RatePending,
): Promise<RateResult | null> {
  const receiptKey = (pending.batchAttempt ? 'batchReceipt:' : 'receipt:') + pending.runId;
  const previous = await store.get<{
    slot: number;
    batchAttempt?: string;
    nowMs: number;
    priorTat?: number;
  }>(receiptKey);
  if (previous && previous.batchAttempt === pending.batchAttempt && previous.slot > pending.slot)
    return null;
  const replay = previous?.slot === pending.slot && previous.batchAttempt === pending.batchAttempt;
  const nowMs = replay ? previous.nowMs : Date.now();
  const priorTat = replay ? previous.priorTat : await store.get<number>('tat');
  const { creatorMessageId, ...call } = pending.call;
  const expiresAt = new Date(Math.min(+call.expiresAt, nowMs + MAX_RATE_WAIT_MS));
  const decision = decideRateLimit({
    tatUs: priorTat,
    intervalUs: rateLimitIntervalUs(call),
    toleranceUs: rateLimitToleranceUs(call),
    nowUs: nowMs * 1000,
    deadlineUs: +expiresAt * 1000,
  });
  let result: RateResult;
  const recorded = { ...call, expiresAt };
  if (decision.status === 'deadline_exceeded') {
    result = {
      eventType: 'rate_failed',
      eventData: {
        ...recorded,
        reason: 'max_wait',
        acquireAt: new Date(Math.ceil(decision.wouldAcquireAtUs / 1000)),
      },
    };
  } else {
    const immediate = decision.acquireAtUs <= nowMs * 1000;
    const acquireAt = new Date(
      immediate
        ? Math.min(
            Math.floor(decision.acquireAtUs / 1000),
            +(pending.request.occurredAt ?? pending.now),
          )
        : Math.ceil(decision.acquireAtUs / 1000),
    );
    result = {
      eventType: immediate ? 'rate_acquired' : 'rate_created',
      eventData: {
        ...recorded,
        acquireAt,
        ...(!immediate && creatorMessageId ? { creatorMessageId } : {}),
      },
    };
    if (!replay) await store.put('tat', decision.tatUs);
  }
  if (!replay)
    await store.put(receiptKey, {
      slot: pending.slot,
      batchAttempt: pending.batchAttempt,
      nowMs,
      priorTat,
    });
  return result;
}
