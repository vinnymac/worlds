import { createHash } from 'node:crypto';
import type { Firestore } from '@google-cloud/firestore';
import type { EventTx } from './event-tx.js';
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
  slotToEventId,
  validateRateLimitCall,
  type Event,
  type EventOfType,
  type EventRequestOfType,
} from '@workflow/world';

/** One document per (scope, key) holding the GCRA theoretical arrival time. */
export const RATE_LIMITS_COLLECTION = 'workflow_rate_limits';

/** Per-run subcollection with one document per rate call. */
export const RATE_CALLS_SUBCOLLECTION = 'rates';

export type RateRequest = EventRequestOfType<'rate_created' | 'rate_acquired'>;
type Reservation = EventRequestOfType<'rate_created'>['eventData'];
export type CommittedRateEvent =
  | Pick<EventOfType<'rate_created'>, 'eventType' | 'eventData'>
  | Pick<EventOfType<'rate_acquired'>, 'eventType' | 'eventData'>
  | Pick<EventOfType<'rate_failed'>, 'eventType' | 'eventData'>;

export interface RateDecision {
  committed: CommittedRateEvent;
  /** Stage the writes once the committed event's slot is known. */
  apply(tx: EventTx, slot: number): void;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function invalid(error: unknown, fallback: string): WorkflowWorldError {
  return new WorkflowWorldError(error instanceof Error ? error.message : fallback, {
    status: 400,
  });
}

/** Decide a reservation. Reads only; the key's new time is staged by `apply`. */
async function reserve(
  tx: EventTx,
  firestore: Firestore,
  scope: string,
  request: Reservation,
  lateWakes: number,
  createdAt: Date,
): Promise<{ committed: CommittedRateEvent; tatUs: number | undefined; limitKey: string }> {
  const { key, limit, periodMs, burst, creatorMessageId } = request;
  try {
    validateRateLimitCall({ key, limit, periodMs, burst });
  } catch (error: unknown) {
    throw invalid(error, 'Invalid rate limit');
  }
  const deadline = new Date(request.expiresAt).getTime();
  if (!Number.isFinite(deadline)) {
    throw new WorkflowWorldError('rate_created requires expiresAt as a date', { status: 400 });
  }

  const limitKey = hash(JSON.stringify([scope, key]));
  const stored = (await tx.get(firestore.collection(RATE_LIMITS_COLLECTION).doc(limitKey))).data()
    ?.tatUs;
  const now = Date.now();
  const nowUs = now * 1000;
  const expiresAt = new Date(Math.min(deadline, now + MAX_RATE_WAIT_MS));
  const call = { key, limit, periodMs, ...(burst && burst > 1 ? { burst } : {}), expiresAt };
  const decision = decideRateLimit({
    tatUs: typeof stored === 'number' ? stored : undefined,
    nowUs,
    deadlineUs: expiresAt.getTime() * 1000,
    intervalUs: rateLimitIntervalUs(call),
    toleranceUs: rateLimitToleranceUs(call),
  });
  const recorded = { ...call, ...(lateWakes > 0 ? { lateWakes } : {}) };
  if (decision.status === 'deadline_exceeded') {
    return {
      limitKey,
      tatUs: undefined,
      committed: {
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
      limitKey,
      tatUs: decision.tatUs,
      committed: {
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
    limitKey,
    tatUs: decision.tatUs,
    committed: {
      eventType: 'rate_created',
      eventData: {
        ...recorded,
        acquireAt: new Date(Math.ceil(decision.acquireAtUs / 1000)),
        ...(creatorMessageId !== undefined ? { creatorMessageId } : {}),
      },
    },
  };
}

export interface RateWriteContext {
  tx: EventTx;
  firestore: Firestore;
  scope: string;
  runRef: FirebaseFirestore.DocumentReference;
  request: RateRequest;
  createdAt: Date;
  /** Reads a stored event document into the spec shape. */
  readEvent(stored: FirebaseFirestore.DocumentData): Event;
}

/**
 * Decide a rate_created or rate_acquired request inside the run's event
 * transaction. The key's time and the call's record commit with the event, so
 * a reservation exists exactly when its event does.
 */
export async function decideRateWrite(context: RateWriteContext): Promise<RateDecision> {
  const { tx, firestore, scope, runRef, request, createdAt, readEvent } = context;
  const callRef = runRef.collection(RATE_CALLS_SUBCOLLECTION).doc(request.correlationId);

  const stage = (
    reserved: Awaited<ReturnType<typeof reserve>>,
  ): ((tx: EventTx, slot: number) => void) => {
    return (writer, slot) => {
      if (reserved.tatUs !== undefined) {
        writer.set(firestore.collection(RATE_LIMITS_COLLECTION).doc(reserved.limitKey), {
          tatUs: reserved.tatUs,
          // TTL field: a key idle past its time is the same as an absent key.
          expireAt: new Date(Math.ceil(reserved.tatUs / 1000)),
        });
      }
      writer.set(callRef, {
        lastSlot: slot,
        settled: reserved.committed.eventType !== 'rate_created',
      });
    };
  };

  if (request.eventType === 'rate_created') {
    if ((await tx.get(callRef)).exists) {
      throw new EntityConflictError(`Rate limit call "${request.correlationId}" already exists`);
    }
    try {
      assertRateLimitKeyAllowed(request.eventData.key, request.eventData.allowReservedKey);
    } catch (error: unknown) {
      throw invalid(error, 'Invalid rate key');
    }
    const reserved = await reserve(tx, firestore, scope, request.eventData, 0, createdAt);
    return { committed: reserved.committed, apply: stage(reserved) };
  }

  const { createdSlot } = request.eventData;
  if (
    createdSlot === undefined ||
    !Number.isSafeInteger(createdSlot) ||
    createdSlot < 1 ||
    createdSlot > MAX_EVENT_SLOT
  ) {
    throw new WorkflowWorldError(
      'rate_acquired requires eventData.createdSlot as a positive integer',
      {
        status: 400,
      },
    );
  }
  const [callSnap, createdSnap] = await tx.getAll(
    callRef,
    runRef.collection('events').doc(slotToEventId(createdSlot)),
  );
  const storedCreated = createdSnap.data();
  const created = storedCreated === undefined ? undefined : readEvent(storedCreated);
  if (
    created?.eventType !== 'rate_created' ||
    created.correlationId !== request.correlationId ||
    !callSnap.exists ||
    created.eventData.acquireAt === undefined
  ) {
    throw new EntityConflictError(
      `Slot ${createdSlot} does not hold the rate_created of ${request.correlationId}`,
    );
  }
  if (callSnap.data()?.lastSlot !== createdSlot || callSnap.data()?.settled === true) {
    throw new EntityConflictError(`${request.correlationId} was already acquired`);
  }

  const reservation = created.eventData;
  const acquireAtDate = new Date(created.eventData.acquireAt);
  const nowMs = Date.now();
  if (nowMs < acquireAtDate.getTime()) {
    throw new TooEarlyError(
      `Cannot acquire ${request.correlationId} before ${acquireAtDate.toISOString()}`,
      { retryAfter: Math.ceil((acquireAtDate.getTime() - nowMs) / 1000) },
    );
  }
  const { lateWakes = 0, key, limit, periodMs, burst, expiresAt } = reservation;
  const acquireAt = acquireAtDate;
  const wake = decideRateWake({ acquireAt, nowMs, periodMs, lateWakes, expiresAt });
  if (wake === 'reserve_again') {
    const reserved = await reserve(
      tx,
      firestore,
      scope,
      reservation,
      Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES),
      createdAt,
    );
    return { committed: reserved.committed, apply: stage(reserved) };
  }
  const call = {
    key,
    limit,
    periodMs,
    ...(burst !== undefined ? { burst } : {}),
    expiresAt,
    acquireAt,
  };
  const committed: CommittedRateEvent =
    wake === 'fail'
      ? {
          eventType: 'rate_failed',
          eventData: { ...call, reason: 'max_wait', ...(lateWakes > 0 ? { lateWakes } : {}) },
        }
      : { eventType: 'rate_acquired', eventData: { ...call, createdSlot } };
  return { committed, apply: stage({ committed, tatUs: undefined, limitKey: '' }) };
}
