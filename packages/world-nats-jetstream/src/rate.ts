import { createHash } from 'node:crypto';
import { parse, stringify } from '@fantasticfour/shared';
import type { KV, KvEntry } from '@nats-io/kv';
import { EntityConflictError, TooEarlyError, WorkflowWorldError } from '@workflow/errors';
import {
  assertRateLimitKeyAllowed,
  decideRateLimit,
  decideRateWake,
  MAX_RATE_WAIT_MS,
  RATE_MAX_LATE_WAKES,
  rateLimitIntervalUs,
  rateLimitToleranceUs,
  slotToEventId,
  validateRateLimitCall,
  type Event,
  type CreateEventRequest,
} from '@workflow/world';
import type { StoredEventShape } from './storage.js';

type Call = Parameters<typeof validateRateLimitCall>[0] & {
  expiresAt: Date;
  creatorMessageId?: string;
  lateWakes?: number;
};
type Outcome = Pick<StoredEventShape, 'eventType' | 'eventData'>;
export interface RateIntent {
  call: Call;
}
interface Receipt {
  eventKey: string;
  revision: number;
  nowMs: number;
  priorTat?: number;
  tatUs?: number;
}

export function planRate(
  data: CreateEventRequest,
  prior: Event[],
  now: Date,
): RateIntent | Outcome {
  const invalid = (message: string) => new WorkflowWorldError(message, { status: 400 });
  if (data.eventType === 'rate_created') {
    if (prior.length) throw new EntityConflictError('Rate correlation id already exists');
    const { key, limit, periodMs, expiresAt, allowReservedKey, burst, creatorMessageId } =
      data.eventData;
    try {
      assertRateLimitKeyAllowed(key, allowReservedKey);
      validateRateLimitCall({ key, limit, periodMs, burst });
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : String(error));
    }
    if (!Number.isFinite(+new Date(expiresAt))) throw invalid('Invalid rate deadline');
    return {
      call: {
        key,
        limit,
        periodMs,
        expiresAt: new Date(expiresAt),
        ...(burst && burst > 1 ? { burst } : {}),
        ...(creatorMessageId ? { creatorMessageId } : {}),
      },
    };
  }
  if (data.eventType !== 'rate_acquired') throw invalid('Only the world may fail a rate call');
  const slot = data.eventData.createdSlot;
  if (!slot || !Number.isSafeInteger(slot) || slot < 1)
    throw invalid('Expected a positive createdSlot');
  const id = slotToEventId(slot);
  const created = prior.find((e) => e.eventId === id);
  if (
    created?.eventType !== 'rate_created' ||
    !created.eventData.acquireAt ||
    prior.some((e) => e.eventId > id)
  )
    throw new EntityConflictError('Rate creation slot is missing or already settled');
  const {
    key,
    limit,
    periodMs,
    burst,
    expiresAt,
    acquireAt,
    creatorMessageId,
    lateWakes = 0,
  } = created.eventData;
  const remaining = +new Date(acquireAt) - +now;
  if (remaining > 0)
    throw new TooEarlyError('Rate slot is not due', { retryAfter: Math.ceil(remaining / 1000) });
  const call = { key, limit, periodMs, expiresAt, ...(burst ? { burst } : {}) };
  const wake = decideRateWake({
    acquireAt: new Date(acquireAt),
    nowMs: +now,
    periodMs,
    lateWakes,
    expiresAt: new Date(expiresAt),
  });
  if (wake === 'reserve_again')
    return {
      call: { ...call, creatorMessageId, lateWakes: Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES) },
    };
  if (wake === 'fail')
    return {
      eventType: 'rate_failed',
      eventData: { ...call, acquireAt, lateWakes, reason: 'max_wait' },
    };
  return { eventType: 'rate_acquired', eventData: { ...call, acquireAt, createdSlot: slot } };
}

function decide(call: Call, previous: number | undefined, createdAt: Date, now: number) {
  const { creatorMessageId, ...rest } = call;
  const expiresAt = new Date(Math.min(+new Date(call.expiresAt), now + MAX_RATE_WAIT_MS));
  const common = { ...rest, expiresAt };
  const decision = decideRateLimit({
    tatUs: previous,
    intervalUs: rateLimitIntervalUs(call),
    toleranceUs: rateLimitToleranceUs(call),
    nowUs: now * 1000,
    deadlineUs: +expiresAt * 1000,
  });
  if (decision.status === 'deadline_exceeded')
    return {
      tatUs: previous,
      outcome: {
        eventType: 'rate_failed',
        eventData: {
          ...common,
          reason: 'max_wait',
          acquireAt: new Date(Math.ceil(decision.wouldAcquireAtUs / 1000)),
        },
      },
    };
  const immediate = decision.acquireAtUs <= now * 1000;
  const acquireAt = new Date(
    immediate
      ? Math.min(+createdAt, Math.floor(decision.acquireAtUs / 1000))
      : Math.ceil(decision.acquireAtUs / 1000),
  );
  return {
    tatUs: decision.tatUs,
    outcome: {
      eventType: immediate ? 'rate_acquired' : 'rate_created',
      eventData: {
        ...common,
        acquireAt,
        ...(!immediate && creatorMessageId ? { creatorMessageId } : {}),
      },
    },
  };
}

// Copy the last reservation into its run before replacing the key's receipt.
export async function finishRate(
  events: KV,
  rates: KV,
  entry: KvEntry,
  intent: RateIntent,
  isConflict: (error: unknown) => boolean,
) {
  const key = createHash('sha256').update(intent.call.key).digest('hex');
  for (;;) {
    const current = await rates.get(key);
    const receipt =
      current && current.operation === 'PUT' ? parse<Receipt>(current.string()) : undefined;
    if (receipt) {
      const pending = await events.get(receipt.eventKey);
      if (pending?.revision === receipt.revision) {
        const { rateIntent, ...event } = parse<StoredEventShape>(pending.string());
        if (!rateIntent) throw new Error('Missing rate intent for receipt');
        const { outcome } = decide(
          rateIntent.call,
          receipt.priorTat,
          event.createdAt,
          receipt.nowMs,
        );
        try {
          await events.update(
            receipt.eventKey,
            stringify({ ...event, ...outcome }),
            pending.revision,
          );
        } catch (error) {
          if (!isConflict(error)) throw error;
        }
      }
    }
    const own = await events.get(entry.key);
    if (own?.revision !== entry.revision) return;
    const stored = parse<StoredEventShape>(entry.string());
    const nowMs = Date.now();
    const next: Receipt = {
      eventKey: entry.key,
      revision: entry.revision,
      nowMs,
      priorTat: receipt?.tatUs,
      tatUs: decide(intent.call, receipt?.tatUs, stored.createdAt, nowMs).tatUs,
    };
    try {
      if (current) await rates.update(key, stringify(next), current.revision);
      else await rates.create(key, stringify(next));
    } catch (error) {
      if (!isConflict(error)) throw error;
    }
  }
}
