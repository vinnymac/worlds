import { createHash } from 'node:crypto';
import { EntityConflictError, TooEarlyError, WorkflowWorldError } from '@workflow/errors';
import {
  assertRateLimitKeyAllowed,
  decideRateLimit,
  decideRateWake,
  EventSchema,
  MAX_EVENT_SLOT,
  MAX_RATE_WAIT_MS,
  RATE_MAX_LATE_WAKES,
  rateLimitIntervalUs,
  rateLimitToleranceUs,
  slotToEventId,
  validateRateLimitCall,
  type EventOfType,
  type EventRequestOfType,
} from '@workflow/world';
import { and, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import * as schema from './schema.js';

type Drizzle = MySql2Database<typeof schema>;
import { compact } from './util.js';

type Tx = Parameters<Parameters<Drizzle['transaction']>[0]>[0];
type RateRequest = EventRequestOfType<'rate_created' | 'rate_acquired'>;
type Reservation = EventRequestOfType<'rate_created'>['eventData'];
type CommittedRateEvent =
  | Pick<EventOfType<'rate_created'>, 'eventType' | 'eventData'>
  | Pick<EventOfType<'rate_acquired'>, 'eventType' | 'eventData'>
  | Pick<EventOfType<'rate_failed'>, 'eventType' | 'eventData'>;

const limits = schema.rateLimits;
const events = schema.events;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

async function reserve(
  tx: Tx,
  scope: string,
  request: Reservation,
  lateWakes: number,
  createdAt: Date,
): Promise<CommittedRateEvent> {
  const { key, limit, periodMs, burst, creatorMessageId } = request;
  try {
    validateRateLimitCall({ key, limit, periodMs, burst });
  } catch (error: unknown) {
    throw new WorkflowWorldError(error instanceof Error ? error.message : 'Invalid rate limit', {
      status: 400,
    });
  }
  const deadline = new Date(request.expiresAt).getTime();
  if (!Number.isFinite(deadline))
    throw new WorkflowWorldError('Invalid rate deadline', { status: 400 });

  const scopeHash = hash(scope);
  const keyHash = hash(key);
  // A single lock per scope lets multi-key batches reserve in request order.
  await tx
    .insert(limits)
    .values({ scope: scopeHash, key: '' })
    .onDuplicateKeyUpdate({ set: { key: sql`${limits.key}` } });
  await tx
    .select({ key: limits.key })
    .from(limits)
    .where(and(eq(limits.scope, scopeHash), eq(limits.key, '')))
    .for('update');

  const now = Date.now();
  const nowUs = now * 1000;
  const idle = await tx
    .select({ key: limits.key })
    .from(limits)
    .where(and(eq(limits.scope, scopeHash), lte(limits.tatUs, nowUs)))
    .limit(100);
  if (idle.length) {
    await tx.delete(limits).where(
      and(
        eq(limits.scope, scopeHash),
        inArray(
          limits.key,
          idle.map((row) => row.key),
        ),
      ),
    );
  }
  const matchesKey = and(eq(limits.scope, scopeHash), eq(limits.key, keyHash));
  const [current] = await tx.select({ tatUs: limits.tatUs }).from(limits).where(matchesKey);
  const expiresAt = new Date(Math.min(deadline, now + MAX_RATE_WAIT_MS));
  const call = { key, limit, periodMs, ...(burst && burst > 1 ? { burst } : {}), expiresAt };
  const decision = decideRateLimit({
    tatUs: current?.tatUs ?? undefined,
    nowUs,
    deadlineUs: expiresAt.getTime() * 1000,
    intervalUs: rateLimitIntervalUs(call),
    toleranceUs: rateLimitToleranceUs(call),
  });
  const recorded = { ...call, ...(lateWakes > 0 ? { lateWakes } : {}) };
  if (decision.status === 'deadline_exceeded') {
    return {
      eventType: 'rate_failed',
      eventData: {
        ...recorded,
        reason: 'max_wait',
        acquireAt: new Date(Math.ceil(decision.wouldAcquireAtUs / 1000)),
      },
    };
  }
  if (current) await tx.update(limits).set({ tatUs: decision.tatUs }).where(matchesKey);
  else await tx.insert(limits).values({ scope: scopeHash, key: keyHash, tatUs: decision.tatUs });

  if (decision.acquireAtUs <= nowUs) {
    return {
      eventType: 'rate_acquired',
      eventData: {
        ...call,
        acquireAt: new Date(Math.min(Math.floor(decision.acquireAtUs / 1000), createdAt.getTime())),
      },
    };
  }
  return {
    eventType: 'rate_created',
    eventData: {
      ...recorded,
      acquireAt: new Date(Math.ceil(decision.acquireAtUs / 1000)),
      ...(creatorMessageId !== undefined ? { creatorMessageId } : {}),
    },
  };
}

export async function decideRateWrite(
  tx: Tx,
  scope: string,
  runId: string,
  request: RateRequest,
  createdAt: Date,
): Promise<CommittedRateEvent> {
  const ownsCall = and(eq(events.runId, runId), eq(events.correlationId, request.correlationId));
  if (request.eventType === 'rate_created') {
    const [prior] = await tx
      .select({ eventId: events.eventId })
      .from(events)
      .where(ownsCall)
      .limit(1);
    if (prior) throw new EntityConflictError('The rate limit call was already recorded');
    try {
      assertRateLimitKeyAllowed(request.eventData.key, request.eventData.allowReservedKey);
    } catch (error: unknown) {
      throw new WorkflowWorldError(error instanceof Error ? error.message : 'Invalid rate key', {
        status: 400,
      });
    }
    return reserve(tx, scope, request.eventData, 0, createdAt);
  }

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
  const eventId = slotToEventId(createdSlot);
  const [row] = await tx
    .select()
    .from(events)
    .where(and(ownsCall, eq(events.eventId, eventId)));
  const created =
    row && EventSchema.parse(compact({ ...row, eventData: row.eventData ?? row.eventDataJson }));
  if (created?.eventType !== 'rate_created' || !created.eventData.acquireAt) {
    throw new EntityConflictError('The slot does not contain the rate limit reservation');
  }
  const [later] = await tx
    .select({ eventId: events.eventId })
    .from(events)
    .where(and(ownsCall, gt(events.eventId, eventId)))
    .limit(1);
  if (later) throw new EntityConflictError('The rate limit reservation was already settled');

  const { acquireAt, lateWakes = 0, key, limit, periodMs, burst, expiresAt } = created.eventData;
  const nowMs = Date.now();
  if (nowMs < acquireAt.getTime()) {
    throw new TooEarlyError('The rate limit reservation is not due', {
      retryAfter: Math.ceil((acquireAt.getTime() - nowMs) / 1000),
    });
  }
  const wake = decideRateWake({ acquireAt, nowMs, periodMs, lateWakes, expiresAt });
  if (wake === 'reserve_again') {
    return reserve(
      tx,
      scope,
      created.eventData,
      Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES),
      createdAt,
    );
  }
  const call = { key, limit, periodMs, burst, expiresAt, acquireAt };
  if (wake === 'fail')
    return { eventType: 'rate_failed', eventData: { ...call, reason: 'max_wait', lateWakes } };
  return { eventType: 'rate_acquired', eventData: { ...call, createdSlot } };
}
