import { WorkflowWorldError } from '@workflow/errors';
import { CreateEventSchema } from '@workflow/world';
import type { BatchEventRequest, CreateEventBatchParams } from '@workflow/world';

/** Items one batch may carry; a larger batch is refused whole, never split. */
export const MAX_BATCH_ITEMS = 100;

/**
 * Rate decisions one batch attempt makes. Each reads the key and the call, so
 * the cost of an attempt is bounded: later rate items are deferred, which
 * commits nothing for them and tells the writer to send them again.
 */
export const MAX_RATE_DECISIONS_PER_BATCH = 25;

/** Event types that cannot ride a batch: they claim cross-run state or open or end a run. */
const UNBATCHABLE = new Set([
  'run_created',
  'run_started',
  'run_cancelled',
  'hook_created',
  'hook_disposed',
  'attr_set',
  // World-written only.
  'rate_failed',
  // Resume dedup is keyed by a resumeId a batch item cannot carry, and a
  // retried batch would append the delivery twice.
  'hook_received',
]);

const reject = (message: string) => new WorkflowWorldError(message, { status: 400 });

export function isRateItem(request: BatchEventRequest): boolean {
  return request.event.eventType === 'rate_created' || request.event.eventType === 'rate_acquired';
}

/**
 * Validate a batch and split it into groups of items that commit or refuse
 * together. A group is one item, except the born-running `step_created` +
 * `step_started` pair of one step. Every refusal here is a request-level 400.
 */
export function groupBatch(
  requests: readonly BatchEventRequest[],
  params: CreateEventBatchParams | undefined,
): BatchEventRequest[][] {
  const inBand = params?.inBand === true;
  if (inBand) {
    const { expectedSeqInBand: expected, eventCount } = params;
    if (
      expected === undefined ||
      !Number.isSafeInteger(expected) ||
      expected < 0 ||
      eventCount === undefined ||
      !Number.isSafeInteger(eventCount) ||
      eventCount < 0
    ) {
      throw reject('An in-band batch requires the expected sequence and event count');
    }
  }
  if (requests.length > MAX_BATCH_ITEMS) {
    throw reject(`Event batches support up to ${MAX_BATCH_ITEMS} items`);
  }

  const groups: BatchEventRequest[][] = [];
  const seen = new Set<string>();
  let rateTail = false;
  for (const request of requests) {
    const { event } = request;
    if (!CreateEventSchema.safeParse(event).success || UNBATCHABLE.has(event.eventType)) {
      throw reject(`Unsupported batch event "${event.eventType}"`);
    }
    if (
      !inBand &&
      event.eventType === 'step_started' &&
      (event.eventData as { input?: unknown } | undefined)?.input !== undefined
    ) {
      throw reject('A batch step start cannot carry step input');
    }
    const rate = isRateItem(request);
    if (rateTail && !rate) throw reject('Rate events must end the batch');
    rateTail ||= rate;

    const key = event.correlationId ?? '';
    if (seen.has(key)) {
      const prior = groups.at(-1);
      const first = prior?.[0].event;
      if (
        prior?.length === 1 &&
        first?.eventType === 'step_created' &&
        event.eventType === 'step_started' &&
        first.correlationId === event.correlationId
      ) {
        if ((event.eventData as { input?: unknown } | undefined)?.input !== undefined) {
          throw reject('A paired step start cannot carry step input');
        }
        prior.push(request);
        continue;
      }
      if (!inBand) throw reject('A batch cannot update one entity twice');
    }
    seen.add(key);
    groups.push([request]);
  }
  return groups;
}
