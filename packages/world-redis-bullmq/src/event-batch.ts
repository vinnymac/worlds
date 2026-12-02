import { WorkflowWorldError } from '@workflow/errors';
import {
  type BatchEventItemResult,
  type BatchEventRequest,
  type CreateEventBatchParams,
  CreateEventSchema,
} from '@workflow/world';

/** Event batches take at most this many items, as world-vercel does. */
export const MAX_BATCH_ITEMS = 100;

/**
 * What a batch may carry. Run lifecycle, hook and attribute writes go through
 * single `create`, as on world-vercel: a `hook_received` appends a new row per
 * attempt, so a transport retry of its batch would not converge.
 */
const BATCHABLE = new Set([
  'step_created',
  'step_started',
  'step_completed',
  'step_failed',
  'step_retrying',
  'wait_created',
  'wait_completed',
  'run_completed',
  'run_failed',
  'rate_created',
  'rate_acquired',
]);

/** One entity's run of consecutive batch items, committed or refused whole. */
export interface BatchGroup {
  key: string;
  items: { index: number; request: BatchEventRequest }[];
}

/**
 * Refuse a batch the contract cannot express and split the rest into groups:
 * one item each, except a `step_created` followed by its `step_started`.
 * Every refusal here is request-level, so nothing of the batch is written.
 */
export function groupBatchRequests(
  requests: readonly BatchEventRequest[],
  params: CreateEventBatchParams | undefined,
): BatchGroup[] {
  const { expectedSeqInBand: expected, eventCount } = params ?? {};
  if (params?.inBand && !(isCount(expected) && isCount(eventCount))) {
    throw new WorkflowWorldError(
      'An in-band batch requires the expected sequence and event count',
      {
        status: 400,
      },
    );
  }
  if (requests.length > MAX_BATCH_ITEMS) {
    throw new WorkflowWorldError(`Event batches support up to ${MAX_BATCH_ITEMS} items`, {
      status: 400,
    });
  }
  const groups: BatchGroup[] = [];
  const seen = new Set<string>();
  let startedRates = false;
  for (const [index, request] of requests.entries()) {
    const { event } = request;
    if (!BATCHABLE.has(event.eventType) || !CreateEventSchema.safeParse(event).success) {
      throw new WorkflowWorldError(`Unsupported batch event "${event.eventType}"`, { status: 400 });
    }
    if (
      !params?.inBand &&
      event.eventType === 'step_started' &&
      event.eventData?.input !== undefined
    ) {
      throw new WorkflowWorldError('A batch step start cannot carry step input', { status: 400 });
    }
    const isRate = event.eventType === 'rate_created' || event.eventType === 'rate_acquired';
    if (startedRates && !isRate) {
      throw new WorkflowWorldError('Rate events must end the batch', { status: 400 });
    }
    startedRates ||= isRate;

    const key = event.correlationId ?? '';
    if (seen.has(key)) {
      const prior = groups.at(-1);
      const first = prior?.items[0]?.request.event;
      if (
        prior?.items.length === 1 &&
        first?.eventType === 'step_created' &&
        event.eventType === 'step_started' &&
        first.correlationId === event.correlationId
      ) {
        if (event.eventData?.input !== undefined) {
          throw new WorkflowWorldError('A paired step start cannot carry step input', {
            status: 400,
          });
        }
        prior.items.push({ index, request });
        continue;
      }
      // Before spec 9 one write per entity is all a batch can express.
      if (!params?.inBand) {
        throw new WorkflowWorldError('A batch cannot update one entity twice', { status: 400 });
      }
    }
    seen.add(key);
    groups.push({ key, items: [{ index, request }] });
  }
  return groups;
}

function isCount(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

const REFUSAL_STATUS: Readonly<Record<string, number>> = {
  AttributeValidationError: 400,
  EntityConflictError: 409,
  HookNotFoundError: 404,
  RunNotSupportedError: 400,
  TooEarlyError: 425,
  WorkflowRunNotFoundError: 404,
};

/**
 * The result an item gets for the error its single write would have thrown.
 * Anything without a client status (or a 5xx) is the World's own failure and
 * fails the whole batch.
 */
export function refusedItem(error: unknown): BatchEventItemResult & { status: number } {
  if (!(error instanceof Error)) throw error;
  const worldError = WorkflowWorldError.is(error) ? error : undefined;
  const status = worldError?.status ?? REFUSAL_STATUS[error.name];
  if (status === undefined || status >= 500) throw error;
  const code = worldError?.code ?? (error.name === 'EntityConflictError' ? 'conflict' : error.name);
  return { status, error: code, message: error.message };
}

/** An item behind a refused item of the same entity. */
export const EARLIER_POSITION_FAILED = {
  status: 409,
  error: 'batch-earlier-position-failed',
  message: 'An earlier write for this entity was refused',
} as const satisfies BatchEventItemResult;

/** A rate item the batch gave up deciding; it reserved nothing. */
export const RATE_DEFERRED = {
  status: 503,
  error: 'rate-batch-deferred',
  message: 'The batch kept losing this rate limit key to other calls and reserved nothing',
} as const satisfies BatchEventItemResult;
