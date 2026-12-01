import { createHash, randomUUID } from 'node:crypto';
import type { Container } from '@azure/cosmos';
import { WorkflowWorldError } from '@workflow/errors';
import {
  assertRateLimitKeyAllowed,
  decideRateLimit,
  MAX_RATE_WAIT_MS,
  rateLimitIntervalUs,
  rateLimitToleranceUs,
  validateRateLimitCall,
  type EventOfType,
  type EventRequestOfType,
} from '@workflow/world';
import {
  debug,
  isConflictError,
  isNotFoundError,
  isPreconditionFailedError,
  withCosmosRetry,
} from './util.js';

/**
 * Rate limits keep one document per (scope, key) in its own partition. A
 * reservation moves the key's GCRA time by compare-and-swap on that document
 * and leaves a receipt in it. The event that records the reservation commits
 * later in the run's partition, so a crash between the two leaves a receipt
 * and no event. A receipt is settled when the event commits, and an abandoned
 * one is reclaimed once its lease ends, behind a marker both sides race to
 * create in the run's partition: the writer's batch creates the marker as
 * `committed`, the reclaimer creates it as `void`, and Cosmos lets only one
 * win. Only a void marker (or a run that can no longer commit) lets the key's
 * time move back, so a reservation is never given away while its event can
 * still land.
 */

export type ReserveRequest = EventRequestOfType<'rate_created'>['eventData'];
type RateCreatedData = EventOfType<'rate_created'>['eventData'];
type RateAcquiredData = EventOfType<'rate_acquired'>['eventData'];
type RateFailedData = EventOfType<'rate_failed'>['eventData'];

export type CommittedRateEvent =
  | { eventType: 'rate_created'; eventData: RateCreatedData }
  | { eventType: 'rate_acquired'; eventData: RateAcquiredData }
  | { eventType: 'rate_failed'; eventData: RateFailedData };

/** A reservation made on a key, to be settled or released. */
export interface RateReceipt {
  token: string;
  key: string;
  runId: string;
  correlationId: string;
  /** Slot of the call's previous `rate_created`, or 0 for a first reservation. */
  afterSlot: number;
  prevTatUs?: number;
  newTatUs: number;
  acquireAtUs: number;
  leaseUntilMs: number;
}

export type Reserved =
  | { receipt?: undefined; committed: CommittedRateEvent }
  | { receipt: RateReceipt; committed: CommittedRateEvent };

interface LimitDoc {
  id: string;
  runId: string;
  type: 'ratelimit';
  tatUs?: number;
  pending: Record<string, RateReceipt>;
  _etag?: string;
}

export interface RateLedgerConfig {
  container: Container;
  scope: string;
  leaseMs: number;
  /** Whether the run can still commit events. */
  runCanCommit(runId: string): Promise<boolean>;
}

const MAX_CAS_ATTEMPTS = 64;
const CAS_JITTER_MS = 4;

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const callKey = (runId: string, correlationId: string) => JSON.stringify([runId, correlationId]);

export const rateCallDocId = (runId: string, correlationId: string) =>
  `ratecall:${runId}:${correlationId}`;
export const rateMarkerDocId = (receipt: Pick<RateReceipt, 'runId' | 'correlationId' | 'token'>) =>
  `ratemark:${receipt.runId}:${receipt.correlationId}:${receipt.token}`;

function invalid(error: unknown, fallback: string): WorkflowWorldError {
  return new WorkflowWorldError(error instanceof Error ? error.message : fallback, {
    status: 400,
  });
}

export function createRateLedger(config: RateLedgerConfig) {
  const { container, scope, leaseMs, runCanCommit } = config;

  const limitIdFor = (key: string) => `ratelimit:${hash(JSON.stringify([scope, key]))}`;

  async function readLimit(limitId: string): Promise<LimitDoc | undefined> {
    try {
      const { resource } = await withCosmosRetry(() =>
        container.item(limitId, limitId).read<LimitDoc>(),
      );
      return resource ?? undefined;
    } catch (error: unknown) {
      if (isNotFoundError(error)) return undefined;
      throw error;
    }
  }

  /** Write the limit document if it still has the version read; false on a lost race. */
  async function swap(limitId: string, current: LimitDoc | undefined, next: LimitDoc) {
    const { _etag: _drop, ...body } = next;
    try {
      if (current === undefined) {
        await withCosmosRetry(() => container.items.create(body));
      } else {
        await withCosmosRetry(() =>
          container.item(limitId, limitId).replace(body, {
            accessCondition: { type: 'IfMatch', condition: current._etag as string },
          }),
        );
      }
      return true;
    } catch (error: unknown) {
      if (isConflictError(error) || isPreconditionFailedError(error)) return false;
      throw error;
    }
  }

  async function backoff(attempt: number) {
    if (attempt > 2) {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * CAS_JITTER_MS * attempt));
    }
  }

  /** Apply `edit` to the limit document under compare-and-swap. */
  async function update(limitId: string, edit: (doc: LimitDoc) => LimitDoc | undefined) {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      await backoff(attempt);
      const doc = await readLimit(limitId);
      if (!doc) return;
      const next = edit(doc);
      if (!next || (await swap(limitId, doc, next))) return;
    }
    throw new WorkflowWorldError(`Rate limit ${limitId} stayed contended`, { status: 500 });
  }

  function without(doc: LimitDoc, id: string): Record<string, RateReceipt> {
    const { [id]: _gone, ...rest } = doc.pending;
    return rest;
  }

  /** Drop a receipt and, when no later reservation sits on it, give its time back. */
  async function rollback(limitId: string, receipt: RateReceipt, giveBack: boolean) {
    const id = callKey(receipt.runId, receipt.correlationId);
    await update(limitId, (doc) => {
      if (doc.pending[id]?.token !== receipt.token) return undefined;
      const next: LimitDoc = { ...doc, pending: without(doc, id) };
      if (giveBack && doc.tatUs === receipt.newTatUs) {
        if (receipt.prevTatUs === undefined) delete next.tatUs;
        else next.tatUs = receipt.prevTatUs;
      }
      return next;
    });
  }

  /**
   * Give up a reservation whose event did not commit. Safe against a writer
   * that is only slow: the void marker makes its batch fail, and an already
   * committed marker means the reservation stands.
   */
  async function release(limitId: string, receipt: RateReceipt): Promise<void> {
    const markerId = rateMarkerDocId(receipt);
    const markerState = async () => {
      const { resource } = await withCosmosRetry(() =>
        container.item(markerId, receipt.runId).read<{ state: string }>(),
      );
      return resource?.state;
    };
    if (await runCanCommit(receipt.runId)) {
      try {
        await withCosmosRetry(() =>
          container.items.create({
            id: markerId,
            type: 'ratemark',
            runId: receipt.runId,
            state: 'void',
          }),
        );
      } catch (error: unknown) {
        if (!isConflictError(error)) throw error;
        if ((await markerState()) !== 'void') {
          await rollback(limitId, receipt, false);
          return;
        }
      }
    } else if ((await markerState()) === 'committed') {
      await rollback(limitId, receipt, false);
      return;
    }
    await rollback(limitId, receipt, true);
  }

  /** Release every receipt on the document whose lease ran out. */
  async function reclaimExpired(limitId: string, doc: LimitDoc, nowMs: number): Promise<boolean> {
    const expired = Object.values(doc.pending).filter((receipt) => receipt.leaseUntilMs <= nowMs);
    for (const receipt of expired) {
      debug('reclaiming an abandoned rate reservation', {
        runId: receipt.runId,
        correlationId: receipt.correlationId,
      });
      await release(limitId, receipt);
    }
    return expired.length > 0;
  }

  function committedFor(
    call: { key: string; limit: number; periodMs: number; burst?: number; expiresAt: Date },
    recorded: { lateWakes?: number },
    acquireAtUs: number,
    nowUs: number,
    createdAt: Date,
    creatorMessageId: string | undefined,
  ): CommittedRateEvent {
    if (acquireAtUs <= nowUs) {
      return {
        eventType: 'rate_acquired',
        eventData: {
          ...call,
          acquireAt: new Date(Math.min(Math.floor(acquireAtUs / 1000), createdAt.getTime())),
        },
      };
    }
    return {
      eventType: 'rate_created',
      eventData: {
        ...call,
        ...(recorded.lateWakes ? { lateWakes: recorded.lateWakes } : {}),
        acquireAt: new Date(Math.ceil(acquireAtUs / 1000)),
        ...(creatorMessageId !== undefined ? { creatorMessageId } : {}),
      },
    };
  }

  /**
   * Reserve the next time on the request's key. A call that cannot be served
   * before its deadline reserves nothing. A retried call finds its own receipt
   * and answers with the same time instead of taking a second one.
   */
  async function reserve(input: {
    runId: string;
    correlationId: string;
    request: ReserveRequest;
    afterSlot: number;
    lateWakes: number;
    createdAt: Date;
  }): Promise<Reserved> {
    const { runId, correlationId, request, afterSlot, lateWakes, createdAt } = input;
    const { key, limit, periodMs, burst, creatorMessageId } = request;
    try {
      validateRateLimitCall({ key, limit, periodMs, burst });
      if (afterSlot === 0) assertRateLimitKeyAllowed(key, request.allowReservedKey);
    } catch (error: unknown) {
      throw invalid(error, 'Invalid rate limit');
    }
    const deadline = new Date(request.expiresAt).getTime();
    if (!Number.isFinite(deadline)) {
      throw new WorkflowWorldError('rate_created requires expiresAt as a date', { status: 400 });
    }
    const limitId = limitIdFor(key);
    const id = callKey(runId, correlationId);

    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      await backoff(attempt);
      const doc = await readLimit(limitId);
      const nowMs = Date.now();
      if (doc && (await reclaimExpired(limitId, doc, nowMs))) {
        attempt--;
        continue;
      }
      const nowUs = nowMs * 1000;
      const expiresAt = new Date(Math.min(deadline, nowMs + MAX_RATE_WAIT_MS));
      const call = { key, limit, periodMs, ...(burst && burst > 1 ? { burst } : {}), expiresAt };

      const own = doc?.pending[id];
      if (own?.afterSlot === afterSlot) {
        return {
          receipt: own,
          committed: committedFor(
            call,
            { lateWakes },
            own.acquireAtUs,
            nowUs,
            createdAt,
            creatorMessageId,
          ),
        };
      }

      const decision = decideRateLimit({
        tatUs: doc?.tatUs,
        nowUs,
        deadlineUs: expiresAt.getTime() * 1000,
        intervalUs: rateLimitIntervalUs(call),
        toleranceUs: rateLimitToleranceUs(call),
      });
      if (decision.status === 'deadline_exceeded') {
        return {
          committed: {
            eventType: 'rate_failed',
            eventData: {
              ...call,
              ...(lateWakes > 0 ? { lateWakes } : {}),
              reason: 'max_wait',
              acquireAt: new Date(Math.ceil(decision.wouldAcquireAtUs / 1000)),
            },
          },
        };
      }

      const receipt: RateReceipt = {
        token: randomUUID(),
        key,
        runId,
        correlationId,
        afterSlot,
        ...(doc?.tatUs !== undefined ? { prevTatUs: doc.tatUs } : {}),
        newTatUs: decision.tatUs,
        acquireAtUs: decision.acquireAtUs,
        leaseUntilMs: nowMs + leaseMs,
      };
      // An earlier round's receipt for this call can only be a settled one.
      const next: LimitDoc = {
        id: limitId,
        runId: limitId,
        type: 'ratelimit',
        tatUs: decision.tatUs,
        pending: { ...(doc ? without(doc, id) : {}), [id]: receipt },
      };
      if (await swap(limitId, doc, next)) {
        return {
          receipt,
          committed: committedFor(
            call,
            { lateWakes },
            decision.acquireAtUs,
            nowUs,
            createdAt,
            creatorMessageId,
          ),
        };
      }
    }
    throw new WorkflowWorldError(`Rate limit key "${key}" stayed contended`, { status: 500 });
  }

  /** Forget a receipt whose event committed. A failure only delays its reclaim. */
  async function settle(receipt: RateReceipt): Promise<void> {
    try {
      await rollback(limitIdFor(receipt.key), receipt, false);
    } catch (error: unknown) {
      debug('rate receipt left for reclaim', { error });
    }
  }

  return {
    reserve,
    settle,
    release: (receipt: RateReceipt) => release(limitIdFor(receipt.key), receipt),
  };
}

export type RateLedger = ReturnType<typeof createRateLedger>;
