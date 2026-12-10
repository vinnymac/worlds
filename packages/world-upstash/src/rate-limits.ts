import { createHash } from 'node:crypto';
import { EntityConflictError, TooEarlyError, WorkflowWorldError } from '@workflow/errors';
import {
  assertRateLimitKeyAllowed,
  decideRateLimit,
  decideRateWake,
  MAX_EVENT_SLOT,
  MAX_RATE_WAIT_MS,
  RATE_MAX_LATE_WAKES,
  rateLimitIntervalUs,
  rateLimitToleranceUs,
  validateRateLimitCall,
  type Event,
  type EventOfType,
  type EventRequestOfType,
} from '@workflow/world';

export type RateRequest = EventRequestOfType<'rate_created' | 'rate_acquired'>;
type Reservation = EventRequestOfType<'rate_created'>['eventData'];
export type CommittedRateEvent =
  | Pick<EventOfType<'rate_created'>, 'eventType' | 'eventData'>
  | Pick<EventOfType<'rate_acquired'>, 'eventType' | 'eventData'>
  | Pick<EventOfType<'rate_failed'>, 'eventType' | 'eventData'>;

/** The event to commit and the key's new theoretical arrival time, if any. */
export interface RateDecision {
  event: CommittedRateEvent;
  tatUs?: number;
}

/** A wake either settles from the recorded call or reserves again. */
export type RateWake =
  | { kind: 'settled'; decision: RateDecision }
  | { kind: 'reserve'; reservation: Reservation; lateWakes: number };

/** Hashed so any key fits a Redis key of bounded length. */
export function rateKeyDigest(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

function badRequest(error: unknown, fallback: string): WorkflowWorldError {
  return new WorkflowWorldError(error instanceof Error ? error.message : fallback, {
    status: 400,
  });
}

export function assertRateKeyAllowed(request: Reservation): void {
  try {
    assertRateLimitKeyAllowed(request.key, request.allowReservedKey);
  } catch (error: unknown) {
    throw badRequest(error, 'Invalid rate key');
  }
}

/** Validate the call and decide a reservation against the key's current state. */
export function decideReservation(
  request: Reservation,
  tatUs: number | undefined,
  lateWakes: number,
  createdAt: Date,
  nowMs: number,
): RateDecision {
  const { key, limit, periodMs, burst, creatorMessageId } = request;
  try {
    validateRateLimitCall({ key, limit, periodMs, burst });
  } catch (error: unknown) {
    throw badRequest(error, 'Invalid rate limit');
  }
  const deadline = new Date(request.expiresAt).getTime();
  if (!Number.isFinite(deadline)) {
    throw new WorkflowWorldError('Invalid rate deadline', { status: 400 });
  }
  const nowUs = nowMs * 1000;
  const expiresAt = new Date(Math.min(deadline, nowMs + MAX_RATE_WAIT_MS));
  const call = { key, limit, periodMs, ...(burst && burst > 1 ? { burst } : {}), expiresAt };
  const decision = decideRateLimit({
    tatUs,
    nowUs,
    deadlineUs: expiresAt.getTime() * 1000,
    intervalUs: rateLimitIntervalUs(call),
    toleranceUs: rateLimitToleranceUs(call),
  });
  const recorded = { ...call, ...(lateWakes > 0 ? { lateWakes } : {}) };
  if (decision.status === 'deadline_exceeded') {
    return {
      event: {
        eventType: 'rate_failed',
        eventData: {
          ...recorded,
          reason: 'max_wait',
          acquireAt: new Date(Math.ceil(decision.wouldAcquireAtUs / 1000)),
        },
      },
    };
  }
  if (decision.acquireAtUs <= nowUs) {
    return {
      tatUs: decision.tatUs,
      event: {
        eventType: 'rate_acquired',
        eventData: {
          ...call,
          acquireAt: new Date(
            Math.min(Math.floor(decision.acquireAtUs / 1000), createdAt.getTime()),
          ),
        },
      },
    };
  }
  return {
    tatUs: decision.tatUs,
    event: {
      eventType: 'rate_created',
      eventData: {
        ...recorded,
        acquireAt: new Date(Math.ceil(decision.acquireAtUs / 1000)),
        ...(creatorMessageId !== undefined ? { creatorMessageId } : {}),
      },
    },
  };
}

export function parseCreatedSlot(request: EventRequestOfType<'rate_acquired'>): number {
  const { createdSlot } = request.eventData;
  if (
    createdSlot === undefined ||
    !Number.isSafeInteger(createdSlot) ||
    createdSlot < 1 ||
    createdSlot > MAX_EVENT_SLOT
  ) {
    throw new WorkflowWorldError('Rate acquisition requires a positive createdSlot', {
      status: 400,
    });
  }
  return createdSlot;
}

/**
 * Decide a wake against the call's recorded reservation. `created` is the
 * event at the named slot, `settledAfter` whether the call has a later event.
 */
export function decideWake(
  request: EventRequestOfType<'rate_acquired'>,
  createdSlot: number,
  created: Event | undefined,
  settledAfter: boolean,
  nowMs: number,
): RateWake {
  if (
    created?.eventType !== 'rate_created' ||
    created.correlationId !== request.correlationId ||
    !created.eventData.acquireAt
  ) {
    throw new EntityConflictError('The slot does not contain the rate limit reservation');
  }
  if (settledAfter) throw new EntityConflictError('The rate limit reservation was already settled');
  const { acquireAt, lateWakes = 0, key, limit, periodMs, burst, expiresAt } = created.eventData;
  if (nowMs < acquireAt.getTime()) {
    throw new TooEarlyError('The rate limit reservation is not due', {
      retryAfter: Math.ceil((acquireAt.getTime() - nowMs) / 1000),
    });
  }
  const wake = decideRateWake({ acquireAt, nowMs, periodMs, lateWakes, expiresAt });
  if (wake === 'reserve_again') {
    return {
      kind: 'reserve',
      reservation: created.eventData,
      lateWakes: Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES),
    };
  }
  const call = { key, limit, periodMs, burst, expiresAt, acquireAt };
  if (wake === 'fail') {
    return {
      kind: 'settled',
      decision: {
        event: { eventType: 'rate_failed', eventData: { ...call, reason: 'max_wait', lateWakes } },
      },
    };
  }
  return {
    kind: 'settled',
    decision: { event: { eventType: 'rate_acquired', eventData: { ...call, createdSlot } } },
  };
}
