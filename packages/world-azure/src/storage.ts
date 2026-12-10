import type { Container, JSONObject, OperationInput, SqlQuerySpec } from '@azure/cosmos';
import { BulkOperationType, ChangeFeedStartFrom } from '@azure/cosmos';
import {
  EntityConflictError,
  HookConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  InBandSupersededError,
  RunExpiredError,
  RunNotSupportedError,
  START_HOOK_CANDIDATE_CANCELLED,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  AttributeChange,
  BatchEventItemResult,
  CreateEventParams,
  CreateEventRequest,
  Event,
  EventsSubscribeOptions,
  EventResult,
  DeleteRunDataResult,
  DeleteRunsDataRequest,
  DeleteRunsDataResult,
  EventListResponse,
  EventsResolveData,
  GetEventParams,
  GetHookParams,
  GetStepParams,
  GetWorkflowRunParams,
  SnapshotMetadata,
  Hook,
  ListEventsByCorrelationIdParams,
  ListEventsParams,
  ListHooksParams,
  ListWorkflowRunStepsParams,
  ListWorkflowRunsParams,
  PaginatedResponse,
  RunCreatedEventRequest,
  Step,
  StepWithoutData,
  Storage,
  Wait,
  WaitForTerminalRunStatusParams,
  WorkflowRun,
  WorkflowRunWithoutData,
} from '@workflow/world';
import {
  applyAttributeChanges,
  decideRateWake,
  entityResolveData,
  EventSchema,
  eventIdToSlot,
  DeleteRunsDataRequestSchema,
  FIRST_EVENT_SLOT,
  getEventDataRefFields,
  RATE_MAX_LATE_WAKES,
  HookSchema,
  IN_BAND_SEQ_AT_RUN_CREATION,
  isChildEntityCreationEvent,
  isHookEventRequiringExistence,
  isStartHookId,
  decodeSnapshotEnvelope,
  encodeSnapshotEnvelope,
  isLegacySpecVersion,
  isStepEventType,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  MAX_EVENT_SLOT,
  purgesUserDataOnFinish,
  requiresNewerWorld,
  START_HOOK_ADMISSION_REJECTED_CODE,
  START_HOOK_CANDIDATE_MAX_AGE_MS,
  StartHookSchema,
  startHookId,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  slotToEventId,
  stripEventDataRefs,
  ulidToDate,
  validateAttributeChanges,
  validateAttributeEventDataSize,
  WaitSchema,
} from '@workflow/world';
import { AsyncLocalStorage } from 'node:async_hooks';
import { monotonicFactory } from 'ulid';
import { assertFitsOneBatch, BatchPlan, LIVE_RUN_CONDITION } from './batch-plan.js';
import { groupBatch, isRateItem, MAX_RATE_DECISIONS_PER_BATCH } from './batch.js';
import { encodeCbor, decodeCbor } from './cbor.js';
import {
  createRateLedger,
  rateCallDocId,
  rateMarkerDocId,
  type CommittedRateEvent,
  type RateReceipt,
} from './rate-limits.js';
import {
  assertBatchCommitted,
  BatchOperationError,
  compact,
  debug,
  isConflictError,
  isNotFoundError,
  isPreconditionFailedError,
  isWrappedBatchError,
  withCosmosRetry,
} from './util.js';

/**
 * Document type discriminators for the single-container model.
 * All documents in `workflow_runs` container share a partition key of /runId
 * and are distinguished by their `type` field.
 */
type DocType =
  | 'run'
  | 'event'
  | 'step'
  | 'hook'
  | 'wait'
  | 'waitdone'
  | 'attrclaim'
  | 'resume'
  | 'startdecision'
  | 'fence'
  | 'ratecall'
  | 'ratemark'
  | 'snapshot'
  | 'snapchunk';

type CosmosDoc = Record<string, unknown>;

/**
 * Maximum optimistic-concurrency retries for etag-guarded entity transitions.
 */
const MAX_TRANSITION_ATTEMPTS = 5;
const DEFAULT_RATE_LEASE_MS = 60_000;

/** Maximum retries for a contended event slot. A lost attempt means another
 * writer committed, so N concurrent writers need at most N-1 retries; the
 * bound covers a fan-out of that size and only trips under sustained same-run
 * write pressure. */
const MAX_SLOT_ATTEMPTS = 64;

/** The in-band write in flight: its run and the count its writer expects. */
const inBandWrite = new AsyncLocalStorage<{ runId: string; expected: number }>();

/** The batch being planned: handlers read and commit into it, not the container. */
const batchPlan = new AsyncLocalStorage<BatchPlan>();

/** The plan a handler of `runId` writes into, when a batch is being planned. */
function activePlan(runId: string): BatchPlan | undefined {
  const plan = batchPlan.getStore();
  return plan?.runId === runId ? plan : undefined;
}

/** Jitter ceiling in ms per lost slot attempt, so a large fan-out spreads out. */
const SLOT_RETRY_JITTER_MS = 4;

/** Default per-run event ceiling. Mirrors `@workflow/world-local`. */
const DEFAULT_MAX_EVENTS_PER_RUN = 25_000;

interface CosmosStorageConfig {
  /** Main container for runs, events, steps, hooks (partition key: /runId) */
  container: Container;
  /** Secondary container for O(1) hook lookup by token (partition key: /token) */
  hooksByTokenContainer: Container;
  deploymentId: string;
  /** Per-run event ceiling reported as `EventResult.maxEvents`. Defaults to
   * `WORKFLOW_MAX_EVENTS` or {@link DEFAULT_MAX_EVENTS_PER_RUN}. */
  maxEventsPerRun?: number;
  /** Drops a run's stream chunks when its data is purged. */
  purgeStreams?: (runId: string) => Promise<void>;
  /** How often `events.subscribe` reads the run's change feed. Defaults to 250 ms. */
  eventFeedPollIntervalMs?: number;
  /** Namespace for rate limit keys, so worlds sharing a database keep separate limits. Defaults to `workflow`. */
  rateLimitScope?: string;
  /** How long a rate reservation may wait for its event before another writer reclaims it. Defaults to 60 s. */
  rateLeaseMs?: number;
}

/** Event document fields minus identity; the slot allocator assigns the id. */
interface EventBody {
  runId: string;
  eventType: string;
  correlationId?: string;
  /** CBOR-encoded eventData, omitted when the event stores none. */
  eventData?: Uint8Array;
  specVersion: number;
  createdAt: string;
  /** Hook resume dedup key, round-tripped on hook_received events. */
  resumeId?: string;
  /** Set when the event's user data was scrubbed at write or by a purge. */
  purged?: boolean;
}

/** Resolve the per-run event ceiling: explicit config, then
 * `WORKFLOW_MAX_EVENTS`, then the default. An explicit value must be a
 * positive integer. */
function resolveMaxEventsPerRun(configured: number | undefined): number {
  if (configured !== undefined) {
    if (!Number.isInteger(configured) || configured <= 0) {
      throw new WorkflowWorldError(
        `maxEventsPerRun must be a positive integer, received ${configured}`,
        { status: 500 },
      );
    }
    return configured;
  }
  const raw = process.env.WORKFLOW_MAX_EVENTS;
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_EVENTS_PER_RUN;
}

/**
 * Cosmos DB stores dates as ISO strings. Convert them back to Date objects.
 */
function decodeStored(value: unknown): unknown {
  if (!value) return undefined;
  return decodeCbor(value) ?? undefined;
}

function fromCosmosTimestamp(value: unknown): Date | undefined {
  if (!value) return undefined;
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    return new Date(value);
  }
  return undefined;
}

/**
 * Filter data based on EventsResolveData parameter.
 * When resolveData is 'none', strips specified keys to reduce data transfer.
 */
function filterData<T extends object>(
  data: T,
  resolveData: EventsResolveData | undefined,
  keysToStrip: (keyof T)[],
): T {
  if (entityResolveData(resolveData) === 'none') {
    const newData = { ...data };
    for (const key of keysToStrip) {
      if (key in newData) {
        delete newData[key];
      }
    }
    return newData;
  }
  return data;
}

/**
 * A force claim in flight, owned by the token document. It holds everything
 * needed to finish the takeover, so any process that meets it can apply the
 * remaining steps: each step is idempotent and the token document is
 * re-pointed last, behind its etag.
 */
interface TokenTransfer {
  victim: { runId: string; hookId: string };
  claimerHookDoc: CosmosDoc;
  claimerEvent: EventBody;
}

type HookCreateResult = { hook?: Hook; conflictEventDoc?: CosmosDoc; eventDoc?: CosmosDoc };

/** Dynamic workflow code lives on the run document, never in the event log. */
function withoutDynamicCode(eventData: Record<string, unknown>): Record<string, unknown> {
  const { dynamicWorkflowCode: _code, dynamicWorkflowCodeRef: _ref, ...rest } = eventData;
  return rest;
}

function filterRunData<T extends WorkflowRun>(
  run: T,
  resolveData: EventsResolveData | undefined,
): T {
  return filterData(run, resolveData, ['input', 'output', 'dynamicWorkflowCode']);
}

/**
 * Filter hook data based on resolveData parameter
 */
function filterHookData(hook: Hook, resolveData: EventsResolveData | undefined): Hook {
  if (entityResolveData(resolveData) === 'none' && 'metadata' in hook) {
    const { metadata: _, ...rest } = hook;
    return { metadata: undefined, ...rest };
  }
  return hook;
}

/**
 * Strip Cosmos DB system properties (_rid, _self, _etag, _attachments, _ts, type, id)
 * from a document before returning it to callers.
 */
function stripCosmosMetadata(doc: Record<string, unknown>): Record<string, unknown> {
  const { _rid, _self, _etag, _attachments, _ts, type: _type, id: _id, ...rest } = doc;
  return rest;
}

/**
 * The Cosmos SDK types batch resourceBody as JSONObject, but our documents
 * carry Uint8Array/Buffer CBOR fields that the SDK JSON-serializes on the
 * wire (and that decodeCbor reconstructs on read). Centralize the boundary
 * cast here.
 */
function toResourceBody(doc: CosmosDoc): JSONObject {
  return doc as unknown as JSONObject;
}

/**
 * Deserialize a run document from Cosmos DB.
 */
function deserializeRun(doc: Record<string, unknown>): WorkflowRun {
  const data = stripCosmosMetadata(doc);
  const { startHook, dynamicWorkflowCode, purgePending: _purgePending, ...rest } = data;
  return {
    ...rest,
    input: decodeStored(data.input),
    output: decodeStored(data.output),
    error: decodeStored(data.error),
    dynamicWorkflowCode: decodeStored(dynamicWorkflowCode),
    startHook: decodeStored(startHook),
    createdAt: fromCosmosTimestamp(data.createdAt),
    updatedAt: fromCosmosTimestamp(data.updatedAt),
    startedAt: fromCosmosTimestamp(data.startedAt),
    completedAt: fromCosmosTimestamp(data.completedAt),
    expiredAt: fromCosmosTimestamp(data.expiredAt),
  } as WorkflowRun;
}

/**
 * Deserialize a step document from Cosmos DB.
 */
function deserializeStep(doc: Record<string, unknown>): Step {
  const data = stripCosmosMetadata(doc);
  return {
    ...data,
    input: decodeStored(data.input),
    output: decodeStored(data.output),
    error: decodeStored(data.error),
    createdAt: fromCosmosTimestamp(data.createdAt),
    updatedAt: fromCosmosTimestamp(data.updatedAt),
    startedAt: fromCosmosTimestamp(data.startedAt),
    completedAt: fromCosmosTimestamp(data.completedAt),
    retryAfter: fromCosmosTimestamp(data.retryAfter),
  } as Step;
}

/**
 * Deserialize an event document from Cosmos DB.
 */
function deserializeEvent(doc: Record<string, unknown>): Event {
  const { purged: _purged, ...data } = stripCosmosMetadata(doc);
  return {
    ...data,
    eventData: data.eventData ? decodeCbor(data.eventData) : undefined,
    createdAt: fromCosmosTimestamp(data.createdAt),
  } as Event;
}

/**
 * Deserialize a hook document from Cosmos DB.
 */
function deserializeHook(doc: Record<string, unknown>): Hook {
  const data = stripCosmosMetadata(doc);
  // encodeCbor maps an absent metadata to CBOR null, so decoding it back must
  // return undefined: core hydrates any defined hook.metadata through devalue
  // and a null there throws `Invalid input` in getHookByToken.
  const metadata = data.metadata ? (decodeCbor(data.metadata) ?? undefined) : undefined;
  return HookSchema.parse({
    runId: data.runId,
    hookId: data.hookId,
    token: data.token,
    ownerId: data.ownerId || '',
    projectId: data.projectId || '',
    environment: data.environment || '',
    specVersion: data.specVersion,
    createdAt: fromCosmosTimestamp(data.createdAt) || new Date(),
    metadata,
    isWebhook: data.isWebhook,
    isSystem: data.isSystem,
    tokenRetentionUntil: fromCosmosTimestamp(data.tokenRetentionUntil),
    claimedFrom: data.claimedFrom,
  });
}

/**
 * Deserialize a wait document from Cosmos DB.
 */
function deserializeWait(doc: Record<string, unknown>): Wait {
  return WaitSchema.parse(
    compact({
      waitId: doc.waitId,
      runId: doc.runId,
      status: doc.status,
      resumeAt: doc.resumeAt ?? undefined,
      completedAt: doc.completedAt ?? undefined,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      specVersion: doc.specVersion ?? undefined,
    }),
  );
}

/** A terminal run whose user data is gone, so a late write must not restore it.
 * A future `expiredAt` is a retention deadline, not a deletion. */
function runDataPurged(runDoc: CosmosDoc | undefined): boolean {
  if (!runDoc || !isTerminalWorkflowRunStatus(runDoc.status as string)) {
    return false;
  }
  if (purgesUserDataOnFinish(runDoc.attributes as Record<string, string> | undefined)) {
    return true;
  }
  const expiredAt = fromCosmosTimestamp(runDoc.expiredAt);
  return expiredAt !== undefined && expiredAt.getTime() <= Date.now();
}

/** Drop the user payloads an event carries; the envelope stays parseable. */
function scrubEventData(
  eventType: string,
  eventData: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (eventData === undefined) return undefined;
  const scrubbed = { ...eventData };
  for (const field of getEventDataRefFields(eventType)) {
    delete scrubbed[field];
  }
  if (eventType === 'run_created' || eventType === 'run_started') {
    delete scrubbed.dynamicWorkflowCode;
    delete scrubbed.dynamicWorkflowCodeRef;
    const { startHook } = scrubbed;
    if (typeof startHook === 'object' && startHook !== null) {
      const { metadata: _metadata, ...rest } = startHook as Record<string, unknown>;
      scrubbed.startHook = rest;
    }
  }
  return scrubbed;
}

function withoutStartHookMetadata(encoded: unknown): unknown {
  const startHook = decodeStored(encoded) as Record<string, unknown> | undefined;
  if (startHook === undefined) return undefined;
  const { metadata: _metadata, ...rest } = startHook;
  return encodeCbor(rest);
}

/** Remove a run document's own user payloads and stamp `expiredAt`. */
function purgeRunDocPayloads(doc: CosmosDoc, purgedAt: Date): void {
  delete doc.input;
  delete doc.output;
  delete doc.error;
  delete doc.dynamicWorkflowCode;
  if (doc.startHook !== undefined) {
    doc.startHook = withoutStartHookMetadata(doc.startHook);
  }
  doc.expiredAt = purgedAt.toISOString();
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The longest hook token retention this world accepts, in milliseconds. */
function readHookRetentionLimitMs(): number {
  const raw = process.env.WORKFLOW_AZURE_HOOK_RETENTION_LIMIT_DAYS;
  if (raw === undefined || raw.trim() === '') return 30 * DAY_MS;
  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0) {
    throw new WorkflowWorldError(
      'WORKFLOW_AZURE_HOOK_RETENTION_LIMIT_DAYS must be a positive number',
      { status: 500 },
    );
  }
  return days * DAY_MS;
}

/** Runs read at once by getMany. */
const GET_MANY_CONCURRENCY = 25;
/** Re-read interval of waitForTerminalStatus. */
const RUN_STATUS_POLL_INTERVAL_MS = 250;

/** Whether a token retention still runs at `now`. */
function retentionActive(until: unknown, now: number): boolean {
  const at = fromCosmosTimestamp(until);
  return at !== undefined && at.getTime() > now;
}

export function createStorage(
  config: CosmosStorageConfig,
): Storage & { resumePendingPurges(): Promise<number> } {
  const { container, hooksByTokenContainer } = config;
  const ulid = monotonicFactory();
  const maxEventsPerRun = resolveMaxEventsPerRun(config.maxEventsPerRun);
  const hookRetentionLimitMs = readHookRetentionLimitMs();
  const rateLedger = createRateLedger({
    container,
    scope: config.rateLimitScope ?? 'workflow',
    leaseMs: config.rateLeaseMs ?? DEFAULT_RATE_LEASE_MS,
    async runCanCommit(runId) {
      const doc = await getRunDoc(runId);
      return doc !== undefined && !isTerminalWorkflowRunStatus(doc.status as string);
    },
  });

  /** Parse a requested token retention; it must be a date within the world limit. */
  function parseTokenRetention(raw: unknown): Date | undefined {
    if (raw === undefined || raw === null) return undefined;
    const until = raw instanceof Date ? raw : new Date(String(raw));
    if (Number.isNaN(until.getTime())) {
      throw new WorkflowWorldError('Hook tokenRetentionUntil is not a valid date', { status: 400 });
    }
    if (until.getTime() > Date.now() + hookRetentionLimitMs) {
      throw new WorkflowWorldError(
        `Hook minimum retention cannot exceed ${hookRetentionLimitMs / DAY_MS} days in the Azure World.`,
        { status: 400 },
      );
    }
    return until;
  }

  /**
   * A hook is readable while its owner runs or its retention still runs. A
   * retention-ended hook of a finished run is a leftover awaiting reclaim.
   */
  async function hookAvailable(doc: Record<string, unknown>): Promise<boolean> {
    // A start claim reserves the token before its run exists; it resolves
    // only once the run does.
    if (doc.startClaim === true && !(await getRunDoc(doc.runId as string))) return false;
    if (doc.tokenRetentionUntil === undefined || doc.tokenRetentionUntil === null) return true;
    if (retentionActive(doc.tokenRetentionUntil, Date.now())) return true;
    const owner = await getRunDoc(doc.runId as string);
    return owner !== undefined && !isTerminalWorkflowRunStatus(owner.status as string);
  }

  /** Execute a same-partition transactional batch with 429 retry. All event +
   * entity mutations go through here. */
  async function commitBatch(operations: OperationInput[], partitionKey: string) {
    return withCosmosRetry(async () => {
      // batch() resolves even when the transaction was rejected, so the
      // per-operation statuses have to be inspected explicitly.
      const response = await container.items.batch(operations, partitionKey);
      assertBatchCommitted(response);
      return response;
    });
  }

  /** Build the full event document for a slot-numbered id. */
  function eventDocAt(body: EventBody, eventId: string): CosmosDoc {
    return {
      id: `event:${body.runId}:${eventId}`,
      type: 'event' as DocType,
      runId: body.runId,
      eventId,
      eventType: body.eventType,
      specVersion: body.specVersion,
      createdAt: body.createdAt,
      ...(body.correlationId !== undefined && { correlationId: body.correlationId }),
      ...(body.eventData !== undefined && { eventData: body.eventData }),
      ...(body.resumeId !== undefined && { resumeId: body.resumeId }),
      ...(body.purged && { purged: true }),
    };
  }

  /** Next free slot of a run's log: the stored maximum plus one. Slot ids are
   * fixed-width decimals, so the lexicographic maximum is the positional one. */
  async function nextEventSlot(runId: string): Promise<number> {
    const querySpec: SqlQuerySpec = {
      query:
        'SELECT TOP 1 c.eventId FROM c WHERE c.type = "event" AND c.runId = @runId ' +
        'ORDER BY c.eventId DESC',
      parameters: [{ name: '@runId', value: runId }],
    };
    const { resources } = await withCosmosRetry(() =>
      container.items.query<{ eventId: string }>(querySpec, { partitionKey: runId }).fetchAll(),
    );
    const top = resources[0]?.eventId;
    if (top === undefined) {
      return FIRST_EVENT_SLOT;
    }
    const slot = eventIdToSlot(top);
    if (slot === null) {
      throw new WorkflowWorldError(
        `Run "${runId}" holds a non-slot event id "${top}"; its log cannot be extended`,
        { status: 500 },
      );
    }
    return slot + 1;
  }

  /**
   * The run's in-band count when the current write is fenced: refuses a stale
   * writer, and returns undefined for out-of-band writes and runs without a
   * count.
   */
  async function readFenceForWrite(
    runId: string,
  ): Promise<{ doc: CosmosDoc; etag: string; seqInBand: number } | undefined> {
    const write = inBandWrite.getStore();
    if (write?.runId !== runId) return undefined;
    const plan = activePlan(runId);
    if (plan) return plan.fence;
    const doc = await readRunPartitionDoc(runId, `fence:${runId}`);
    if (!doc) return undefined;
    const seqInBand = doc.seqInBand;
    if (typeof seqInBand !== 'number' || typeof doc._etag !== 'string') {
      throw new WorkflowWorldError(`Run "${runId}" holds a malformed in-band count`, {
        status: 500,
      });
    }
    if (seqInBand !== write.expected) {
      throw new InBandSupersededError(
        `In-band write on run ${runId} expected seqInBand ${write.expected}, but the run is at ${seqInBand}. Another orchestrator wrote in-band events this one has not seen; stop writing and redeliver.`,
        { seqInBand },
      );
    }
    return { doc, etag: doc._etag, seqInBand };
  }

  /** The fence snapshot of a run with a count, or undefined for any other. */
  async function readFenceSnapshot(
    runId: string,
  ): Promise<{ seq: number; seqInBand: number } | undefined> {
    const doc = await readRunPartitionDoc(runId, `fence:${runId}`);
    if (typeof doc?.seqInBand !== 'number') return undefined;
    return { seq: (await nextEventSlot(runId)) - 1, seqInBand: doc.seqInBand };
  }

  /**
   * Commit an event (plus same-partition entity operations) at the next free
   * slot. The slot is proposed from the store's current maximum and taken by
   * the batch Create of the slot-keyed document: Cosmos rejects a duplicate id
   * within the partition, so the Create is the conditional write that settles
   * a race at the commit. A loser re-reads the maximum, which the winner has
   * advanced, and retries at the new tail (the bump). Entity-operation
   * failures propagate to the caller for classification; the event Create is
   * always operation 0.
   */
  async function commitEventsAtNextSlots(
    bodies: EventBody[],
    extraOps: (eventDocs: CosmosDoc[]) => OperationInput[] = () => [],
  ): Promise<CosmosDoc[]> {
    const runId = bodies[0].runId;
    const plan = activePlan(runId);
    if (plan) {
      // Planned, not committed: the batch commits the whole block at once.
      const eventDocs = bodies.map((body, i) => eventDocAt(body, slotToEventId(plan.cursor + i)));
      const creates: OperationInput[] = eventDocs.map((eventDoc) => ({
        operationType: BulkOperationType.Create,
        resourceBody: toResourceBody(eventDoc),
      }));
      await plan.apply([...creates, ...extraOps(eventDocs)], eventDocs.length);
      plan.cursor += eventDocs.length;
      return eventDocs;
    }
    for (let attempt = 0; attempt < MAX_SLOT_ATTEMPTS; attempt++) {
      if (attempt > 2) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.random() * SLOT_RETRY_JITTER_MS * attempt),
        );
      }
      const first = await nextEventSlot(runId);
      const eventDocs = bodies.map((body, i) => eventDocAt(body, slotToEventId(first + i)));
      // The count is read per attempt and advanced by the batch itself, so
      // of writers holding one count only the first to commit moves it.
      const fence = await readFenceForWrite(runId);
      const operations: OperationInput[] = [
        ...eventDocs.map((eventDoc) => ({
          operationType: BulkOperationType.Create,
          resourceBody: toResourceBody(eventDoc),
        })),
        ...extraOps(eventDocs),
      ];
      const fenceIndex = fence ? operations.length : -1;
      if (fence) {
        operations.push({
          operationType: BulkOperationType.Replace,
          id: fence.doc.id as string,
          ifMatch: fence.etag,
          resourceBody: toResourceBody({ ...fence.doc, seqInBand: fence.seqInBand + 1 }),
        });
      }
      try {
        await commitBatch(operations, runId);
        return eventDocs;
      } catch (error: unknown) {
        // A lost count race re-reads next attempt and is refused there.
        if (error instanceof BatchOperationError && error.index === fenceIndex) {
          continue;
        }
        if (
          error instanceof BatchOperationError &&
          error.index < eventDocs.length &&
          error.code === 409
        ) {
          continue;
        }
        if (isWrappedBatchError(error) && !(error instanceof BatchOperationError)) {
          // Transport-wrapped batch failure with no per-operation status:
          // an occupied slot means this writer lost the race.
          const taken = await readRunPartitionDoc(runId, eventDocs[0].id as string);
          if (taken) {
            continue;
          }
        }
        throw error;
      }
    }
    throw new WorkflowWorldError(
      `Event slot contention on run "${runId}" exceeded ${MAX_SLOT_ATTEMPTS} attempts`,
      { status: 500 },
    );
  }

  async function commitEventAtNextSlot(
    body: EventBody,
    extraOps: (eventDoc: CosmosDoc) => OperationInput[] = () => [],
  ): Promise<CosmosDoc> {
    const [eventDoc] = await commitEventsAtNextSlots([body], (docs) => extraOps(docs[0]));
    return eventDoc;
  }

  /** Event-log pages: 'skip-step-inputs' drops step inputs, which 5.4.1's helper treats as 'all'. */
  function resolvePageEvent(event: Event, mode: EventsResolveData): Event {
    if (
      mode === 'skip-step-inputs' &&
      (event.eventType === 'step_created' || event.eventType === 'step_started') &&
      event.eventData
    ) {
      const { input: _input, ...eventData } = event.eventData;
      return { ...event, eventData } as Event;
    }
    return stripEventDataRefs(event, mode);
  }

  /** Parse a committed event document into the contract Event. */
  function toEvent(eventDoc: CosmosDoc, resolveData: EventsResolveData): Event {
    const event = deserializeEvent(eventDoc);
    // A scrubbed event lost its payload fields on purpose, so the full
    // schema (which requires them) no longer applies.
    if (eventDoc.purged === true) {
      return stripEventDataRefs(event, resolveData);
    }
    return stripEventDataRefs(EventSchema.parse(compact(event)), resolveData);
  }

  /**
   * Internal helper to get the raw run document (with Cosmos system fields).
   */
  function getRunDoc(runId: string): Promise<CosmosDoc | undefined> {
    return readRunPartitionDoc(runId, `run:${runId}`);
  }

  /**
   * Internal helper to get a run from Cosmos DB.
   */
  async function getRun(runId: string): Promise<WorkflowRun> {
    const doc = await getRunDoc(runId);
    if (!doc) {
      throw new WorkflowRunNotFoundError(runId);
    }
    return deserializeRun(doc);
  }

  /**
   * Internal helper to get the raw step document (with Cosmos system fields).
   */
  function getStepDoc(runId: string, stepId: string): Promise<CosmosDoc | undefined> {
    return readRunPartitionDoc(runId, `step:${runId}:${stepId}`);
  }

  /**
   * Internal helper to get a step from Cosmos DB.
   */
  async function getStep(runId: string, stepId: string): Promise<Step> {
    const doc = await getStepDoc(runId, stepId);
    if (!doc) {
      throw new WorkflowWorldError(`Step not found: ${stepId}`, {
        status: 404,
      });
    }
    return deserializeStep(doc);
  }

  /**
   * Internal helper to read a document by id within a run partition.
   * Returns undefined when the document does not exist.
   */
  async function readRunPartitionDoc(runId: string, docId: string): Promise<CosmosDoc | undefined> {
    const plan = activePlan(runId);
    if (plan) return plan.read(docId);
    return readStoredDoc(runId, docId);
  }

  async function readStoredDoc(runId: string, docId: string): Promise<CosmosDoc | undefined> {
    try {
      const { resource } = await withCosmosRetry(() => container.item(docId, runId).read());
      return (resource as CosmosDoc | undefined) ?? undefined;
    } catch (error: unknown) {
      if (isNotFoundError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  /** Build a fresh run document from run_created / bootstrap event data. */
  function buildRunDoc(
    runId: string,
    data: RunCreatedEventRequest['eventData'],
    specVersion: number,
    now: Date,
  ): CosmosDoc {
    if (data.dynamicWorkflowCodeRef !== undefined) {
      throw new WorkflowWorldError(
        'dynamicWorkflowCodeRef is not supported: this world stores dynamic workflow code inline',
        { status: 400 },
      );
    }
    validateAttributeChanges(
      Object.entries(data.attributes ?? {}).map(([key, value]) => ({ key, value })),
      { allowReservedAttributes: data.allowReservedAttributes === true },
    );
    return {
      id: `run:${runId}`,
      type: 'run' as DocType,
      runId,
      workflowName: data.workflowName,
      specVersion,
      status: 'pending',
      input: encodeCbor(data.input),
      executionContext: data.executionContext as Record<string, unknown> | undefined,
      deploymentId: data.deploymentId,
      attributes: data.attributes ?? {},
      ...(data.encryptionPublicKey !== undefined && {
        encryptionPublicKey: data.encryptionPublicKey,
      }),
      ...(data.dynamicWorkflowCode !== undefined && {
        dynamicWorkflowCode: encodeCbor(data.dynamicWorkflowCode),
      }),
      ...(data.startHook !== undefined && { startHook: encodeCbor(data.startHook) }),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
  }

  function rejectStartHook(
    message: string,
    reason: 'invalid' | 'expired' | 'token_mismatch' | 'ordinary_run',
  ): WorkflowWorldError {
    return new WorkflowWorldError(message, {
      status: 400,
      code: START_HOOK_ADMISSION_REJECTED_CODE,
      reason,
    });
  }

  /** A candidate older than the bound can never be created, so it is never admitted. */
  function assertCandidateFresh(runId: string): void {
    const minted = ulidToDate(runId.replace(/^wrun_/, ''));
    if (!minted || Date.now() - minted.getTime() > START_HOOK_CANDIDATE_MAX_AGE_MS) {
      throw rejectStartHook(`Start hook candidate "${runId}" is too old to be admitted`, 'expired');
    }
  }

  function parseStartHook(raw: unknown) {
    const parsed = StartHookSchema.safeParse(raw);
    if (!parsed.success || parsed.data.token.length === 0) {
      throw rejectStartHook('startHook needs a non-empty token', 'invalid');
    }
    try {
      return {
        data: parsed.data,
        retentionUntil: parseTokenRetention(parsed.data.tokenRetentionUntil),
      };
    } catch (error: unknown) {
      throw rejectStartHook(error instanceof Error ? error.message : String(error), 'invalid');
    }
  }

  /** Passes a claim may lose to concurrent candidates before giving up. */
  const START_CLAIM_PASSES = 25;

  type StartAdmission =
    | { kind: 'replay' }
    | { kind: 'create'; startHook: Record<string, unknown>; companionDocs: CosmosDoc[] };

  /** A decided candidate answers the same way every time, whichever copy asks. */
  function settleStartDecision(decision: CosmosDoc, token: string): StartAdmission {
    if (decision.cancelled === true) throw candidateCancelled(String(decision.runId));
    if (decision.token !== token) {
      throw rejectStartHook(
        `Start hook candidate "${decision.runId as string}" was already decided under another token`,
        'token_mismatch',
      );
    }
    if (decision.accepted === true) return { kind: 'replay' };
    throw new HookConflictError(token, String(decision.conflictingRunId), { kind: 'start' });
  }

  function candidateCancelled(runId: string): WorkflowWorldError {
    return new WorkflowWorldError(`Start hook candidate "${runId}" was cancelled before it ran`, {
      status: 409,
      code: START_HOOK_CANDIDATE_CANCELLED,
    });
  }

  /**
   * A cancel that reaches a candidate holding a token claim but no run fences
   * it: the decision doc stops every copy from creating the run, and the claim
   * is freed. Returns when there is nothing to fence (no claim, or the run won).
   */
  async function fenceStartCandidate(runId: string): Promise<void> {
    const decisionId = `startdecision:${runId}`;
    let decision = await readRunPartitionDoc(runId, decisionId);
    if (!decision) {
      const { resources } = await withCosmosRetry(() =>
        hooksByTokenContainer.items
          .query<{ id: string; hookId: string }>({
            query: 'SELECT c.id, c.hookId FROM c WHERE c.runId = @runId AND c.startClaim = true',
            parameters: [{ name: '@runId', value: runId }],
          })
          .fetchAll(),
      );
      const claim = resources[0];
      if (!claim) return;
      const fence: CosmosDoc = {
        id: decisionId,
        type: 'startdecision' as DocType,
        runId,
        token: claim.id,
        accepted: false,
        cancelled: true,
        createdAt: new Date().toISOString(),
      };
      try {
        await withCosmosRetry(() => container.items.create(fence));
        decision = fence;
      } catch (error: unknown) {
        if (!isConflictError(error)) throw error;
        decision = await readRunPartitionDoc(runId, decisionId);
      }
      if (decision?.cancelled === true) {
        await releaseTokenClaim(claim.id, runId, claim.hookId);
      }
    }
    if (decision?.cancelled === true) throw candidateCancelled(runId);
  }

  /** Record a refusal; a decision another copy wrote first stands instead. */
  async function refuseStartHook(
    runId: string,
    token: string,
    conflictingRunId: string,
  ): Promise<StartAdmission> {
    const decision: CosmosDoc = {
      id: `startdecision:${runId}`,
      type: 'startdecision' as DocType,
      runId,
      token,
      accepted: false,
      conflictingRunId,
      createdAt: new Date().toISOString(),
    };
    try {
      await withCosmosRetry(() => container.items.create(decision));
    } catch (error: unknown) {
      if (!isConflictError(error)) throw error;
      const settled = await readRunPartitionDoc(runId, decision.id as string);
      if (!settled) throw error;
      return settleStartDecision(settled, token);
    }
    return settleStartDecision(decision, token);
  }

  /** Whether a held token may be taken by a start candidate. */
  async function startClaimTakeable(held: CosmosDoc): Promise<boolean> {
    const owner = await getRunDoc(held.runId as string);
    if (owner) {
      return (
        isTerminalWorkflowRunStatus(owner.status as string) &&
        !retentionActive(held.tokenRetentionUntil, Date.now())
      );
    }
    // No run: only an unacknowledged start claim, and only past the bound.
    if (held.startClaim !== true) return false;
    const minted = ulidToDate((held.runId as string).replace(/^wrun_/, ''));
    return !minted || Date.now() - minted.getTime() > START_HOOK_CANDIDATE_MAX_AGE_MS;
  }

  /**
   * Decide a start-hook candidate. The token claim is the uniqueness anchor;
   * the run, its start hook and the accepted decision then commit in one
   * batch in the run's partition, so a crash between the two leaves only a
   * reservation the same candidate completes on retry.
   */
  async function admitStartHook(
    runId: string,
    rawStartHook: unknown,
    specVersion: number,
  ): Promise<StartAdmission> {
    assertCandidateFresh(runId);
    const { data: request, retentionUntil } = parseStartHook(rawStartHook);
    const token = request.token;
    const hookId = startHookId(runId);

    const decided = await readRunPartitionDoc(runId, `startdecision:${runId}`);
    if (decided) return settleStartDecision(decided, token);
    if (await getRunDoc(runId)) {
      throw rejectStartHook(`Run "${runId}" was created without a start hook`, 'ordinary_run');
    }

    const now = new Date().toISOString();
    const hookDoc: CosmosDoc = {
      id: `hook:${runId}:${hookId}`,
      type: 'hook' as DocType,
      runId,
      hookId,
      token,
      ownerId: '',
      projectId: '',
      environment: '',
      specVersion,
      createdAt: now,
      metadata: encodeCbor(request.metadata),
      isWebhook: false,
      ...(retentionUntil && { tokenRetentionUntil: retentionUntil.toISOString() }),
    };
    const { id: _id, type: _type, ...claimFields } = hookDoc;
    const claimDoc: CosmosDoc = { id: token, ...claimFields, startClaim: true };

    let claimed = false;
    for (let pass = 0; pass < START_CLAIM_PASSES && !claimed; pass++) {
      const held = await readHookTokenDoc(token);
      if (!held) {
        try {
          await withCosmosRetry(() => hooksByTokenContainer.items.create(claimDoc));
          claimed = true;
        } catch (error: unknown) {
          if (!isConflictError(error)) throw error;
        }
        continue;
      }
      if (held.transfer) {
        await completeTokenTransfer(held);
        continue;
      }
      if (held.runId === runId && held.hookId === hookId) {
        claimed = true;
        continue;
      }
      if (!(await startClaimTakeable(held))) {
        return refuseStartHook(runId, token, held.runId as string);
      }
      if ((await replaceTokenDoc(claimDoc, held._etag)).replaced) {
        try {
          await withCosmosRetry(() =>
            container
              .item(`hook:${held.runId as string}:${held.hookId as string}`, held.runId as string)
              .delete(),
          );
        } catch (error: unknown) {
          if (!isNotFoundError(error)) throw error;
        }
        claimed = true;
      }
    }
    if (!claimed) {
      throw new WorkflowWorldError(`Hook token contention on "${token}"`, { status: 500 });
    }

    return {
      kind: 'create',
      startHook: { ...request, hookId },
      companionDocs: [
        hookDoc,
        {
          id: `startdecision:${runId}`,
          type: 'startdecision' as DocType,
          runId,
          token,
          accepted: true,
          createdAt: now,
        },
      ],
    };
  }

  /** The run and event an accepted candidate was created with. */
  async function replayStartCandidate(
    runId: string,
  ): Promise<{ run: WorkflowRun; eventDoc: CosmosDoc }> {
    const [runDoc, eventDoc] = await Promise.all([
      getRunDoc(runId),
      readRunPartitionDoc(runId, `event:${runId}:${slotToEventId(FIRST_EVENT_SLOT)}`),
    ]);
    if (!runDoc || !eventDoc) throw new WorkflowRunNotFoundError(runId);
    return { run: deserializeRun(runDoc), eventDoc };
  }

  /**
   * Commit an admitted candidate. Losing the batch means another copy decided
   * first: its decision answers, and a refusal frees the claim taken here.
   */
  async function createStartCandidate(
    runId: string,
    data: RunCreatedEventRequest['eventData'],
    specVersion: number,
    body: EventBody,
    admission: Extract<StartAdmission, { kind: 'create' }>,
  ): Promise<{ run: WorkflowRun; eventDoc: CosmosDoc }> {
    const echoed = {
      ...data,
      startHook: admission.startHook,
    } as RunCreatedEventRequest['eventData'];
    try {
      return await createRunWithEvent(
        runId,
        echoed,
        specVersion,
        { ...body, eventData: encodeCbor(withoutDynamicCode(echoed as Record<string, unknown>)) },
        admission.companionDocs,
      );
    } catch (error: unknown) {
      if (!(error instanceof EntityConflictError) && !isWrappedBatchError(error)) throw error;
      const decision = await readRunPartitionDoc(runId, `startdecision:${runId}`);
      if (!decision) throw error;
      const token = String(admission.startHook.token);
      if (decision.accepted === true) return replayStartCandidate(runId);
      await releaseTokenClaim(token, runId, startHookId(runId));
      settleStartDecision(decision, token);
      throw error;
    }
  }

  /**
   * Internal: create a run entity (called from events.create for run_created
   * and the resilient-start bootstrap). The run_created event and the run
   * document commit in one same-partition transactional batch, with the slot
   * allocated at that commit.
   */
  async function createRunWithEvent(
    runId: string,
    data: RunCreatedEventRequest['eventData'],
    specVersion: number,
    body: EventBody,
    companionDocs: CosmosDoc[] = [],
  ): Promise<{ run: WorkflowRun; eventDoc: CosmosDoc }> {
    const run = buildRunDoc(runId, data, specVersion, new Date(body.createdAt));

    let eventDoc: CosmosDoc;
    try {
      eventDoc = await commitEventAtNextSlot(body, () => [
        { operationType: BulkOperationType.Create, resourceBody: toResourceBody(run) },
        ...companionDocs.map((doc) => ({
          operationType: BulkOperationType.Create,
          resourceBody: toResourceBody(doc),
        })),
        {
          operationType: BulkOperationType.Create,
          resourceBody: toResourceBody({
            id: `fence:${runId}`,
            type: 'fence' as DocType,
            runId,
            seqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
          }),
        },
      ]);
    } catch (error: unknown) {
      // Classify by re-reading the entity: if the run exists, this was a
      // duplicate/concurrent run_created. The runtime swallows
      // EntityConflictError on the raced start() path.
      if (isConflictError(error) || isWrappedBatchError(error)) {
        const existing = await getRunDoc(runId);
        if (existing) {
          throw new EntityConflictError(`Workflow run "${runId}" already exists`);
        }
      }
      throw error;
    }
    return { run: deserializeRun(run), eventDoc };
  }

  /**
   * Internal: transition a run entity (called from events.create for
   * run_started/run_completed/run_failed/run_cancelled).
   *
   * The event document and the entity replace are committed in a single
   * same-partition transactional batch, with the replace guarded by the
   * document etag. On a concurrent write the read-guard-write cycle retries,
   * so a run that raced into a terminal state surfaces as the proper
   * contract error instead of being resurrected, and a terminal event can
   * never be appended without its entity transition.
   */
  async function updateRunFromEvent(
    runId: string,
    eventType: string,
    eventData: Record<string, unknown> | undefined,
    body: EventBody,
  ): Promise<{ run: WorkflowRun; eventDoc?: CosmosDoc }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const doc = await getRunDoc(runId);
      if (!doc) {
        throw new WorkflowRunNotFoundError(runId);
      }

      const status = doc.status as string;
      const runIsTerminal = isTerminalWorkflowRunStatus(status);
      if (eventType === 'run_started') {
        if (runIsTerminal) {
          throw new RunExpiredError(
            `Workflow run "${runId}" is already in terminal state "${status}"`,
          );
        }
        // Idempotency: run_started on an already running run is a replay.
        // Return existing run state without appending a duplicate event.
        if (status === 'running') {
          return { run: deserializeRun(doc) };
        }
      } else if (runIsTerminal) {
        throw new EntityConflictError(`Cannot transition run from terminal state "${status}"`);
      }

      const now = new Date();
      doc.updatedAt = now.toISOString();

      switch (eventType) {
        case 'run_started': {
          doc.status = 'running';
          if (!doc.startedAt) {
            doc.startedAt = now.toISOString();
          }
          // WorkflowRunSchema forbids terminal-only fields on running runs.
          delete doc.error;
          delete doc.output;
          delete doc.completedAt;
          if (eventData?.input !== undefined) {
            doc.input = encodeCbor(eventData.input);
          }
          if (eventData?.deploymentId !== undefined) {
            doc.deploymentId = eventData.deploymentId;
          }
          break;
        }
        case 'run_completed': {
          doc.status = 'completed';
          doc.completedAt = now.toISOString();
          if (eventData?.output !== undefined) {
            doc.output = encodeCbor(eventData.output);
          }
          break;
        }
        case 'run_failed': {
          doc.status = 'failed';
          doc.completedAt = now.toISOString();
          if (eventData?.error !== undefined) {
            doc.error = encodeCbor(eventData.error);
          }
          // WorkflowRun carries the machine-readable code top-level too.
          if (typeof eventData?.errorCode === 'string') {
            doc.errorCode = eventData.errorCode;
          }
          break;
        }
        case 'run_cancelled': {
          doc.status = 'cancelled';
          doc.completedAt = now.toISOString();
          break;
        }
      }

      // Zero retention: the terminal write itself drops the run's payloads and
      // scrubs its own event; the rest of the run's data is purged right after.
      const purges =
        isTerminalWorkflowRunStatus(doc.status as string) &&
        purgesUserDataOnFinish(doc.attributes as Record<string, string> | undefined);
      if (purges) {
        purgeRunDocPayloads(doc, now);
        doc.purgePending = true;
      }
      const commitBody: EventBody = purges
        ? {
            ...body,
            ...(body.eventData !== undefined && {
              eventData: encodeCbor(scrubEventData(eventType, eventData)),
            }),
            purged: true,
          }
        : body;

      let eventDoc: CosmosDoc;
      try {
        eventDoc = await commitEventAtNextSlot(commitBody, () => [
          {
            operationType: BulkOperationType.Replace,
            id: doc.id as string,
            ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
            resourceBody: toResourceBody(doc),
          },
        ]);
      } catch (error: unknown) {
        // Etag mismatch (412 inside the batch) or another wrapped failure:
        // nothing was committed (the batch is atomic), so re-read and re-run
        // the guard. A run that became terminal meanwhile throws above.
        if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
          lastError = error;
          continue;
        }
        throw error;
      }

      // Cleanup hooks/waits when run reaches terminal state so tokens are
      // released for reuse by future workflows.
      const finishRun = async () => {
        if (
          eventType === 'run_completed' ||
          eventType === 'run_failed' ||
          eventType === 'run_cancelled'
        ) {
          await cleanupRunScopedEntities(runId, true);
        }
        if (purges) {
          await purgeRunData(runId);
        }
      };
      const plan = activePlan(runId);
      if (plan) plan.afterCommit.push(finishRun);
      else await finishRun();

      return { run: deserializeRun(doc), eventDoc };
    }

    throw lastError ?? new WorkflowWorldError(`Failed to transition run "${runId}"`);
  }

  /**
   * Internal: create a step entity (called from events.create for
   * step_created and the lazy step_started create). The creation event and
   * the step document commit in one transactional batch.
   */
  async function createStepFromEvent(
    runId: string,
    stepId: string,
    data: { stepName: string; input: unknown },
    specVersion: number,
    body: EventBody,
  ): Promise<{ step: Step; eventDoc: CosmosDoc }> {
    const now = new Date(body.createdAt);
    const step: CosmosDoc = {
      id: `step:${runId}:${stepId}`,
      type: 'step' as DocType,
      runId,
      stepId,
      stepName: data.stepName,
      status: 'pending',
      input: encodeCbor(data.input),
      attempt: 0,
      specVersion,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    let eventDoc: CosmosDoc;
    try {
      eventDoc = await commitEventAtNextSlot(body, () => [
        { operationType: BulkOperationType.Create, resourceBody: toResourceBody(step) },
      ]);
    } catch (error: unknown) {
      // Batch errors are opaque, so re-read to classify. Duplicate
      // step_created -> EntityConflictError, which the runtime's
      // concurrent-replay catch path swallows (and the owned-inline path
      // maps to `skipped`).
      if (isConflictError(error) || isWrappedBatchError(error)) {
        const existing = await getStepDoc(runId, stepId);
        if (existing) {
          throw new EntityConflictError(
            `step_created for correlationId "${stepId}" already exists in run "${runId}"`,
          );
        }
      }
      throw error;
    }
    return { step: deserializeStep(step), eventDoc };
  }

  /**
   * Lazy step start: one batch carries the synthetic step_created, the
   * step_started, the step document (already running) and a no-op replace of
   * the run document that fences a racing terminal write. The step Create is
   * the exactly-once claim: a second starter gets EntityConflictError.
   */
  async function startStepLazily(
    runId: string,
    stepId: string,
    eventData: Record<string, unknown>,
    specVersion: number,
    startedBody: EventBody,
    initialRunDoc: CosmosDoc | undefined,
  ): Promise<{ step: Step; eventDoc: CosmosDoc }> {
    const { input, ...startedData } = eventData;
    const stepName = eventData.stepName as string;
    // A single-orchestrator run records an inline step's creation on its
    // step_started alone, which keeps the input.
    const creationOnStart =
      Number(initialRunDoc?.specVersion ?? specVersion) >= SPEC_VERSION_SINGLE_ORCHESTRATOR;
    const createdBody: EventBody = {
      ...startedBody,
      eventType: 'step_created',
      eventData: encodeCbor({ stepName, input }),
    };
    const bodies = creationOnStart
      ? [startedBody]
      : [createdBody, { ...startedBody, eventData: encodeCbor(startedData) }];
    const startedAt = new Date(startedBody.createdAt).toISOString();
    const step: CosmosDoc = {
      id: `step:${runId}:${stepId}`,
      type: 'step' as DocType,
      runId,
      stepId,
      stepName,
      status: 'running',
      input: encodeCbor(input),
      attempt: 1,
      specVersion,
      startedAt,
      createdAt: startedAt,
      updatedAt: startedAt,
    };
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const runDoc = attempt === 0 ? initialRunDoc : await getRunDoc(runId);
      if (!runDoc) throw new WorkflowRunNotFoundError(runId);
      if (isTerminalWorkflowRunStatus(runDoc.status as string)) {
        throw new RunExpiredError(`Cannot start step on run in terminal state "${runDoc.status}"`);
      }
      try {
        const eventDocs = await commitEventsAtNextSlots(bodies, () => [
          { operationType: BulkOperationType.Create, resourceBody: toResourceBody(step) },
          {
            operationType: BulkOperationType.Replace,
            id: runDoc.id as string,
            ...(typeof runDoc._etag === 'string' && { ifMatch: runDoc._etag }),
            resourceBody: toResourceBody(runDoc),
          },
        ]);
        return { step: deserializeStep(step), eventDoc: eventDocs[eventDocs.length - 1] };
      } catch (error: unknown) {
        if (
          error instanceof BatchOperationError &&
          error.index === bodies.length &&
          error.code === 409
        ) {
          throw new EntityConflictError(`Step "${stepId}" already created`);
        }
        if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
          if (await getStepDoc(runId, stepId)) {
            throw new EntityConflictError(`Step "${stepId}" already created`);
          }
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    throw (
      lastError ??
      new WorkflowWorldError(`Concurrent update contention on run "${runId}"`, { status: 500 })
    );
  }

  /**
   * Internal: transition a step entity (called from events.create for
   * step_started/step_completed/step_failed/step_retrying).
   *
   * Same atomic event + etag-guarded replace pattern as updateRunFromEvent.
   */
  async function updateStepFromEvent(
    runId: string,
    stepId: string,
    eventType: string,
    eventData: Record<string, unknown> | undefined,
    body: EventBody,
  ): Promise<{ step: Step; eventDoc: CosmosDoc }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const doc = await getStepDoc(runId, stepId);
      if (!doc) {
        throw new WorkflowWorldError(`Step not found: ${stepId}`, { status: 404 });
      }

      const status = doc.status as string;
      if (isTerminalStepStatus(status)) {
        throw new EntityConflictError(`Cannot modify step in terminal state "${status}"`);
      }

      // A step that settles after its run purged must not restore the data.
      const purged = runDataPurged(await getRunDoc(runId));

      // Retried steps may be scheduled for later; defer early deliveries.
      // Re-checked inside the retry loop so a concurrent step_retrying
      // cannot slip a premature start past the pre-validation.
      if (eventType === 'step_started') {
        const retryAfter = fromCosmosTimestamp(doc.retryAfter);
        if (retryAfter && retryAfter.getTime() > Date.now()) {
          throw new TooEarlyError(
            `Cannot start step "${stepId}": retryAfter timestamp has not been reached yet`,
            {
              retryAfter: Math.ceil((retryAfter.getTime() - Date.now()) / 1000),
            },
          );
        }
      }

      const now = new Date();
      doc.updatedAt = now.toISOString();

      switch (eventType) {
        case 'step_started': {
          doc.status = 'running';
          if (!doc.startedAt) {
            doc.startedAt = now.toISOString();
          }
          // The step is running now; clear any pending retry schedule.
          delete doc.retryAfter;
          doc.attempt = (typeof doc.attempt === 'number' ? doc.attempt : 0) + 1;
          break;
        }
        case 'step_completed': {
          doc.status = 'completed';
          doc.completedAt = now.toISOString();
          if (eventData?.result !== undefined && !purged) {
            doc.output = encodeCbor(eventData.result);
          }
          break;
        }
        case 'step_failed': {
          doc.status = 'failed';
          doc.completedAt = now.toISOString();
          if (eventData?.error !== undefined && !purged) {
            doc.error = encodeCbor(eventData.error);
          }
          break;
        }
        case 'step_retrying': {
          doc.status = 'pending';
          if (eventData?.error !== undefined && !purged) {
            doc.error = encodeCbor(eventData.error);
          }
          if (eventData?.retryAfter !== undefined) {
            doc.retryAfter = new Date(eventData.retryAfter as string | number | Date).toISOString();
          }
          break;
        }
      }

      if (purged) doc.purged = true;
      const commitBody: EventBody = purged
        ? {
            ...body,
            ...(body.eventData !== undefined && {
              eventData: encodeCbor(scrubEventData(eventType, eventData)),
            }),
            purged: true,
          }
        : body;

      let eventDoc: CosmosDoc;
      try {
        eventDoc = await commitEventAtNextSlot(commitBody, () => [
          {
            operationType: BulkOperationType.Replace,
            id: doc.id as string,
            ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
            resourceBody: toResourceBody(doc),
          },
        ]);
      } catch (error: unknown) {
        if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
          lastError = error;
          continue;
        }
        throw error;
      }

      return { step: deserializeStep(doc), eventDoc };
    }

    throw lastError ?? new WorkflowWorldError(`Failed to transition step "${stepId}"`);
  }

  /**
   * A batch operation that fails (412) unless the run is still live. It
   * rewrites one field with its own value, so it conflicts with no concurrent
   * writer, only with a terminal transition that came first.
   */
  function liveRunGuard(runDoc: CosmosDoc): OperationInput {
    return {
      operationType: BulkOperationType.Patch,
      id: runDoc.id as string,
      resourceBody: {
        operations: [{ op: 'set', path: '/specVersion', value: runDoc.specVersion as number }],
        condition: LIVE_RUN_CONDITION,
      },
    };
  }

  /**
   * Internal: create a wait entity (called from events.create for wait_created).
   * Duplicate wait_created for the same correlationId -> EntityConflictError,
   * which the runtime's suspended-replay catch path swallows. The run document
   * rides the batch behind its etag, so a terminal transition that lands after
   * the caller's guard 412s the commit and is refused on the re-read.
   */
  async function createWaitFromEvent(
    runId: string,
    correlationId: string,
    eventData: Record<string, unknown> | undefined,
    specVersion: number,
    body: EventBody,
    initialRunDoc?: CosmosDoc,
  ): Promise<{ wait: Wait; eventDoc: CosmosDoc }> {
    const now = new Date(body.createdAt);
    const waitDoc: CosmosDoc = {
      id: `wait:${runId}:${correlationId}`,
      type: 'wait' as DocType,
      runId,
      waitId: `${runId}-${correlationId}`,
      correlationId,
      status: 'waiting',
      resumeAt: fromCosmosTimestamp(eventData?.resumeAt)?.toISOString(),
      specVersion,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const runDoc = attempt === 0 && initialRunDoc ? initialRunDoc : await getRunDoc(runId);
      if (!runDoc) throw new WorkflowRunNotFoundError(runId);
      if (isTerminalWorkflowRunStatus(runDoc.status as string)) {
        throw new EntityConflictError(
          `Cannot create new entities on run in terminal state "${runDoc.status}"`,
        );
      }
      try {
        const eventDoc = await commitEventAtNextSlot(body, () => [
          { operationType: BulkOperationType.Create, resourceBody: toResourceBody(waitDoc) },
          liveRunGuard(runDoc),
        ]);
        return { wait: deserializeWait(waitDoc), eventDoc };
      } catch (error: unknown) {
        if (
          isConflictError(error) ||
          isWrappedBatchError(error) ||
          isPreconditionFailedError(error)
        ) {
          if (await readRunPartitionDoc(runId, waitDoc.id as string)) {
            throw new EntityConflictError(`Wait "${correlationId}" already exists`);
          }
          if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
            lastError = error;
            continue;
          }
        }
        throw error;
      }
    }
    throw lastError ?? new WorkflowWorldError(`Failed to create wait "${correlationId}"`);
  }

  /**
   * Internal: transition a wait entity to completed (called from events.create
   * for wait_completed). Duplicate completions -> EntityConflictError so
   * at-least-once wake-up deliveries never append duplicate wait events. A
   * `waitdone` marker created in the same batch decides duplicates, because
   * terminal cleanup deletes the wait entity.
   *
   * While the run is live the run doc rides the batch behind its etag so a
   * racing terminal transition 412s; the re-read then refuses or, for a
   * `lateInBand` completion on a spec 9+ run, appends without the entity
   * (the contract keeps a valid in-band completion accepted after the run
   * ended; the fence in commitEventsAtNextSlots still refuses a stale
   * writer). Any other terminal arrival is EntityConflictError, not
   * RunExpiredError: core's wakeUpRun counts only EntityConflictError as a
   * benign refusal.
   */
  async function completeWaitFromEvent(
    runId: string,
    correlationId: string,
    body: EventBody,
    initialRunDoc: CosmosDoc | undefined,
    inBand: boolean,
  ): Promise<{ wait?: Wait; eventDoc: CosmosDoc }> {
    const waitId = `wait:${runId}:${correlationId}`;
    const markerId = `waitdone:${runId}:${correlationId}`;
    const marker = (): OperationInput => ({
      operationType: BulkOperationType.Create,
      resourceBody: toResourceBody({
        id: markerId,
        type: 'waitdone' as DocType,
        runId,
        correlationId,
      }),
    });
    const duplicate = () => new EntityConflictError(`Wait "${correlationId}" already completed`);

    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      // Fence before the wait read: terminal cleanup deletes wait docs, so a
      // post-terminal arrival must not read as wait-not-found.
      const fencedRunDoc = attempt === 0 && initialRunDoc ? initialRunDoc : await getRunDoc(runId);
      if (!fencedRunDoc) {
        throw new WorkflowRunNotFoundError(runId);
      }

      if (isTerminalWorkflowRunStatus(fencedRunDoc.status as string)) {
        const late =
          inBand && Number(fencedRunDoc.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR;
        if (!late) {
          throw new EntityConflictError(
            `Cannot complete wait on run in terminal state "${fencedRunDoc.status}"`,
          );
        }
        if (await readRunPartitionDoc(runId, markerId)) throw duplicate();
        try {
          const eventDoc = await commitEventAtNextSlot(
            runDataPurged(fencedRunDoc)
              ? {
                  ...body,
                  ...(body.eventData !== undefined && { eventData: encodeCbor({}) }),
                  purged: true,
                }
              : body,
            () => [marker()],
          );
          return { eventDoc };
        } catch (error: unknown) {
          if (isConflictError(error) || isWrappedBatchError(error)) {
            if (await readRunPartitionDoc(runId, markerId)) throw duplicate();
          }
          throw error;
        }
      }

      const doc = await readRunPartitionDoc(runId, waitId);
      if (!doc) {
        // A miss can mean terminal cleanup deleted the wait since the read.
        const recheck = await getRunDoc(runId);
        if (recheck && isTerminalWorkflowRunStatus(recheck.status as string)) continue;
        throw new WorkflowWorldError(`Wait "${correlationId}" not found`, { status: 404 });
      }
      if (doc.status === 'completed') throw duplicate();

      const now = new Date();
      doc.status = 'completed';
      doc.completedAt = now.toISOString();
      doc.updatedAt = now.toISOString();

      let eventDoc: CosmosDoc;
      try {
        eventDoc = await commitEventAtNextSlot(body, () => [
          {
            operationType: BulkOperationType.Replace,
            id: doc.id as string,
            ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
            resourceBody: toResourceBody(doc),
          },
          {
            operationType: BulkOperationType.Replace,
            id: fencedRunDoc.id as string,
            ...(typeof fencedRunDoc._etag === 'string' && { ifMatch: fencedRunDoc._etag }),
            resourceBody: toResourceBody(fencedRunDoc),
          },
          marker(),
        ]);
      } catch (error: unknown) {
        if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
          if (await readRunPartitionDoc(runId, markerId)) throw duplicate();
          lastError = error;
          continue;
        }
        throw error;
      }

      return { wait: deserializeWait(doc), eventDoc };
    }

    throw lastError ?? new WorkflowWorldError(`Failed to complete wait "${correlationId}"`);
  }

  /**
   * Internal: dispose a hook (called from events.create for hook_disposed).
   * Deletes the hook document atomically with the hook_disposed event and
   * releases the token claim so future workflows can reuse the token before
   * the run completes. A concurrent dispose -> EntityConflictError (matching
   * the postgres DELETE ... RETURNING semantics).
   */
  async function disposeHookFromEvent(
    runId: string,
    hookId: string,
    hookDoc: CosmosDoc,
    body: EventBody,
  ): Promise<{ eventDoc: CosmosDoc }> {
    let eventDoc: CosmosDoc;
    try {
      eventDoc = await commitEventAtNextSlot(body, () => [
        { operationType: BulkOperationType.Delete, id: hookDoc.id as string },
      ]);
    } catch (error: unknown) {
      if (isWrappedBatchError(error) || isNotFoundError(error)) {
        const still = await readRunPartitionDoc(runId, hookDoc.id as string);
        if (!still) {
          throw new EntityConflictError(`Hook "${hookId}" already disposed`);
        }
      }
      throw error;
    }

    // Release the token claim, but only while it still points at this hook.
    const token = hookDoc.token;
    if (typeof token === 'string') {
      await releaseTokenClaim(token, runId, hookId);
    }
    return { eventDoc };
  }

  /** Replace the token document behind its etag; false when another writer moved it. */
  async function replaceTokenDoc(
    doc: Record<string, unknown>,
    etag: unknown,
  ): Promise<{ replaced: boolean; etag?: string }> {
    const token = doc.token as string;
    try {
      const { resource } = await withCosmosRetry(() =>
        hooksByTokenContainer.item(token, token).replace(doc, {
          accessCondition: { type: 'IfMatch', condition: String(etag) },
        }),
      );
      return { replaced: true, etag: resource?._etag };
    } catch (error: unknown) {
      if (isPreconditionFailedError(error) || isNotFoundError(error)) return { replaced: false };
      throw error;
    }
  }

  /** Dispose the taken hook in its run's log, atomically with refusing later deliveries. */
  async function disposeTransferVictim(transfer: TokenTransfer, token: string): Promise<void> {
    const { runId, hookId } = transfer.victim;
    const claimer = transfer.claimerHookDoc;
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const hookDoc = await readRunPartitionDoc(runId, `hook:${runId}:${hookId}`);
      if (!hookDoc) return;
      const runDoc = await getRunDoc(runId);
      try {
        if (!runDoc || isTerminalWorkflowRunStatus(runDoc.status as string)) {
          await withCosmosRetry(() => container.item(hookDoc.id as string, runId).delete());
          return;
        }
        // The run document rides the batch behind its etag, so a delivery that
        // read the run before this commit loses its own commit and re-reads.
        await commitEventAtNextSlot(
          {
            runId,
            eventType: 'hook_disposed',
            correlationId: hookId,
            eventData: encodeCbor({
              token,
              forceClaimedBy: { runId: claimer.runId, hookId: claimer.hookId },
            }),
            specVersion: (runDoc.specVersion as number | undefined) ?? SPEC_VERSION_CURRENT,
            createdAt: new Date().toISOString(),
          },
          () => [
            {
              operationType: BulkOperationType.Replace,
              id: runDoc.id as string,
              ...(typeof runDoc._etag === 'string' && { ifMatch: runDoc._etag }),
              resourceBody: toResourceBody(runDoc),
            },
            { operationType: BulkOperationType.Delete, id: hookDoc.id as string },
          ],
        );
        return;
      } catch (error: unknown) {
        if (
          isWrappedBatchError(error) ||
          isPreconditionFailedError(error) ||
          isNotFoundError(error)
        ) {
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  /** The claimer's hook document and hook_created event commit as one batch. */
  async function createTransferClaimerHook(transfer: TokenTransfer): Promise<void> {
    try {
      await commitEventAtNextSlot(transfer.claimerEvent, () => [
        {
          operationType: BulkOperationType.Create,
          resourceBody: toResourceBody(transfer.claimerHookDoc),
        },
      ]);
    } catch (error: unknown) {
      // A helper already committed the pair.
      if (error instanceof BatchOperationError && error.index === 1 && error.code === 409) return;
      throw error;
    }
  }

  /**
   * Finish a force claim recorded on a token document. Order: dispose the
   * victim's hook, create the claimer's hook, re-point the token. Every step
   * tolerates having been applied already, so a crash anywhere converges the
   * next time any process touches the token.
   */
  async function completeTokenTransfer(claim: Record<string, unknown>): Promise<void> {
    const transfer = claim.transfer as TokenTransfer | undefined;
    if (!transfer) return;
    const token = claim.token as string;
    await disposeTransferVictim(transfer, token);
    await createTransferClaimerHook(transfer);
    const { id: _id, type: _type, ...fields } = transfer.claimerHookDoc;
    await replaceTokenDoc({ id: token, ...fields }, claim._etag);
  }

  /** Release a hook's token claim, finishing a pending takeover instead of dropping it. */
  async function releaseTokenClaim(token: string, runId: string, hookId: string): Promise<void> {
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const claim = await readHookTokenDoc(token);
      if (!claim) return;
      if (claim.transfer) {
        await completeTokenTransfer(claim);
        return;
      }
      if (claim.runId !== runId || claim.hookId !== hookId) return;
      // Behind the etag: a claim another run just took must survive this release.
      if (await deleteTokenDoc(token, claim._etag)) return;
    }
    throw new WorkflowWorldError(`Hook token contention on "${token}"`, { status: 500 });
  }

  /** Delete the token document behind its etag; false when another writer moved it. */
  async function deleteTokenDoc(token: string, etag: unknown): Promise<boolean> {
    try {
      await withCosmosRetry(() =>
        hooksByTokenContainer.item(token, token).delete({
          accessCondition: { type: 'IfMatch', condition: String(etag) },
        }),
      );
      return true;
    } catch (error: unknown) {
      if (isNotFoundError(error)) return true;
      if (isPreconditionFailedError(error)) return false;
      throw error;
    }
  }

  /** What a delivery to a hook missing from its run's log means. */
  async function missingHookError(runId: string, hookId: string): Promise<Error> {
    const { resources } = await withCosmosRetry(() =>
      container.items
        .query(
          {
            query:
              'SELECT TOP 1 * FROM c WHERE c.type = "event" AND c.runId = @runId ' +
              'AND c.correlationId = @hookId AND c.eventType = "hook_disposed"',
            parameters: [
              { name: '@runId', value: runId },
              { name: '@hookId', value: hookId },
            ],
          },
          { partitionKey: runId },
        )
        .fetchAll(),
    );
    const disposed = resources[0]
      ? (decodeCbor(resources[0].eventData) as
          | { token?: string; forceClaimedBy?: { runId?: string; hookId?: string } }
          | undefined)
      : undefined;
    const by = disposed?.forceClaimedBy;
    if (typeof disposed?.token !== 'string' || typeof by?.runId !== 'string') {
      return new HookNotFoundError(hookId);
    }
    let owner = await readHookTokenDoc(disposed.token);
    if (owner?.transfer) {
      await completeTokenTransfer(owner);
      owner = await readHookTokenDoc(disposed.token);
    }
    return new HookForceClaimedError(
      disposed.token,
      typeof owner?.runId === 'string' ? owner.runId : by.runId,
      typeof owner?.hookId === 'string' ? owner.hookId : by.hookId,
    );
  }

  /**
   * Internal: read the token-lookup document for a hook token, or undefined if unclaimed.
   */
  async function readHookTokenDoc(token: string): Promise<Record<string, unknown> | undefined> {
    try {
      const { resource } = await withCosmosRetry(() =>
        hooksByTokenContainer.item(token, token).read(),
      );
      return resource ?? undefined;
    } catch (error: unknown) {
      if (isNotFoundError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async function readHookCreatedEvent(
    runId: string,
    hookId: string,
  ): Promise<CosmosDoc | undefined> {
    const { resources } = await withCosmosRetry(() =>
      container.items
        .query<CosmosDoc>(
          {
            query:
              'SELECT TOP 1 * FROM c WHERE c.type = "event" AND c.runId = @runId ' +
              'AND c.correlationId = @hookId AND c.eventType = "hook_created"',
            parameters: [
              { name: '@runId', value: runId },
              { name: '@hookId', value: hookId },
            ],
          },
          { partitionKey: runId },
        )
        .fetchAll(),
    );
    return resources[0];
  }

  /**
   * Internal: check whether a hook_created event for (runId, hookId) is already
   * in the event log. Used to distinguish a real same-hook duplicate from a
   * crash-orphaned hook document (hook docs written but the hook_created event
   * write never landed).
   */
  async function hasHookCreatedEvent(runId: string, hookId: string): Promise<boolean> {
    const querySpec: SqlQuerySpec = {
      query:
        'SELECT TOP 1 c.eventId FROM c WHERE c.type = "event" AND c.runId = @runId ' +
        'AND c.correlationId = @correlationId AND c.eventType = "hook_created"',
      parameters: [
        { name: '@runId', value: runId },
        { name: '@correlationId', value: hookId },
      ],
    };

    const { resources } = await withCosmosRetry(() =>
      container.items.query(querySpec, { partitionKey: runId }).fetchAll(),
    );
    return resources.length > 0;
  }

  /**
   * Internal: create a hook entity in Cosmos DB (called from events.create for hook_created).
   *
   * Writes the hook documents first and the hook_created event last, so a crash
   * mid-way leaves recoverable orphaned hook docs (no event). Semantics match the
   * reference worlds:
   * - Same-entity duplicate (event already in the log) -> EntityConflictError, so
   *   the runtime's concurrent-replay catch path swallows it (matching step_created).
   * - Crash-orphaned hook docs (no event in the log) -> complete the partial write
   *   by emitting the missing hook_created event.
   * - A different run/hook already holding the token -> store a hook_conflict event
   *   (with conflictingRunId) instead, letting the workflow fail gracefully when
   *   the hook is awaited.
   */
  async function createHookFromEvent(
    runId: string,
    hookId: string,
    data: {
      token: string;
      metadata?: unknown;
      isWebhook?: boolean;
      isSystem?: boolean;
      force?: boolean;
      tokenRetentionUntil?: unknown;
    },
    specVersion: number,
    body: EventBody,
  ): Promise<HookCreateResult> {
    const now = new Date(body.createdAt);
    const tokenRetentionUntil = parseTokenRetention(data.tokenRetentionUntil);

    const hookDoc: CosmosDoc = {
      id: `hook:${runId}:${hookId}`,
      type: 'hook' as DocType,
      runId,
      hookId,
      token: data.token,
      ownerId: '',
      projectId: '',
      environment: '',
      specVersion,
      createdAt: now.toISOString(),
      metadata: encodeCbor(data.metadata),
      isWebhook: data.isWebhook,
      ...(data.isSystem !== undefined && { isSystem: data.isSystem }),
      ...(tokenRetentionUntil && { tokenRetentionUntil: tokenRetentionUntil.toISOString() }),
    };

    const tokenDoc: CosmosDoc = {
      id: data.token,
      token: data.token,
      runId,
      hookId,
      ownerId: '',
      projectId: '',
      environment: '',
      specVersion,
      createdAt: now.toISOString(),
      metadata: encodeCbor(data.metadata),
      isWebhook: data.isWebhook,
      ...(data.isSystem !== undefined && { isSystem: data.isSystem }),
      ...(tokenRetentionUntil && { tokenRetentionUntil: tokenRetentionUntil.toISOString() }),
    };

    /**
     * The token is already claimed: classify as same-entity duplicate,
     * crash-orphaned partial write, or cross-run conflict.
     */
    async function handleClaimedToken(claim: Record<string, unknown>): Promise<HookCreateResult> {
      if (++claimPasses > MAX_TRANSITION_ATTEMPTS) {
        throw new WorkflowWorldError(`Hook token contention on "${data.token}"`, { status: 500 });
      }
      if (claim.transfer) {
        await completeTokenTransfer(claim);
        const settled = await readHookTokenDoc(data.token);
        if (settled) return handleClaimedToken(settled);
        const outcome = await claimToken();
        return outcome ?? completeHookWrite();
      }
      if (claim.runId === runId && claim.hookId === hookId) {
        if (await hasHookCreatedEvent(runId, hookId)) {
          // Real duplicate: the entity and its event are both committed.
          throw new EntityConflictError(`Hook "${hookId}" already created`);
        }
        // Orphaned hook docs (crash between hook writes and the event write):
        // complete the partial write. The main hook doc may or may not have
        // landed, so tolerate a 409 on re-creating it.
        try {
          await withCosmosRetry(() => container.items.create(hookDoc));
        } catch (error: unknown) {
          if (!isConflictError(error)) throw error;
        }
        const eventDoc = await commitEventAtNextSlot(body);
        return { hook: deserializeHook(claim), eventDoc };
      }

      // A claim owned by a terminal run is stale (its post-commit release
      // may have crashed): drop it and claim the token afresh.
      if (!reclaimed && (await releaseStaleClaim(claim))) {
        reclaimed = true;
        const outcome = await claimToken();
        if (outcome) return outcome;
        return completeHookWrite();
      }

      let forceRefusedReason: string | undefined;
      // A start claim whose run does not exist yet is a reservation, not a hook.
      const reservedClaim = claim.startClaim === true && !(await getRunDoc(claim.runId as string));
      if (data.force === true && !reservedClaim) {
        // A replayed create must not take the token back from a later claimer.
        if (await hasHookCreatedEvent(runId, hookId)) {
          throw new EntityConflictError(`Hook "${hookId}" already created`);
        }
        const taken = await forceTakeOver(claim);
        if ('refused' in taken) forceRefusedReason = taken.refused;
        else return taken.result;
      }

      // Cross-run conflict: a different (runId, hookId) holds this token.
      // Store a hook_conflict event instead of throwing.
      const conflictEventDoc = await commitEventAtNextSlot({
        runId,
        eventType: 'hook_conflict',
        correlationId: hookId,
        eventData: encodeCbor({
          token: data.token,
          conflictingRunId: claim.runId as string,
          ...(forceRefusedReason !== undefined && { forceRefusedReason }),
        }),
        specVersion,
        createdAt: body.createdAt,
      });
      return { conflictEventDoc };
    }

    let reclaimed = false;
    let claimPasses = 0;

    /**
     * `createHook({ experimental_force: true })`. The token document is the
     * commit point: one etag-conditioned write records the transfer, and the
     * rest is idempotent work any process can finish.
     */
    async function forceTakeOver(
      claim: Record<string, unknown>,
    ): Promise<{ result: HookCreateResult } | { refused: string }> {
      const victimRunId = claim.runId as string;
      const victimHookId = claim.hookId as string;
      const victimRun = await getRunDoc(victimRunId);
      const victimRunning =
        victimRun !== undefined && !isTerminalWorkflowRunStatus(victimRun.status as string);
      // A victim whose runtime cannot read a force-claim disposal would hang
      // on it, so it is never taken from.
      if (
        victimRunning &&
        ((victimRun.specVersion as number | undefined) ?? 0) <
          SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM
      ) {
        return { refused: 'victim-spec-version' };
      }
      const claimedFrom = compact({
        runId: victimRunId,
        hookId: victimHookId,
        ...(victimRunning && {
          workflowName: victimRun.workflowName,
          deploymentId: victimRun.deploymentId,
          runSpecVersion: victimRun.specVersion,
        }),
      });
      const claimerEvent: EventBody = {
        ...body,
        eventData: encodeCbor({
          ...(decodeCbor(body.eventData) as Record<string, unknown>),
          forceClaimedFrom: claimedFrom,
        }),
      };
      const transfer: TokenTransfer = {
        victim: { runId: victimRunId, hookId: victimHookId },
        claimerHookDoc: { ...hookDoc, claimedFrom },
        claimerEvent,
      };
      const { _rid, _self, _attachments, _ts, _etag, ...stored } = claim;
      const recorded = await replaceTokenDoc({ ...stored, transfer }, _etag);
      if (!recorded.replaced) {
        // Someone moved the token first: classify it again.
        const fresh = await readHookTokenDoc(data.token);
        const outcome = fresh
          ? await handleClaimedToken(fresh)
          : ((await claimToken()) ?? (await completeHookWrite()));
        return { result: outcome };
      }
      await completeTokenTransfer({ ...stored, transfer, _etag: recorded.etag });
      const eventDoc = await readHookCreatedEvent(runId, hookId);
      return {
        result: { hook: deserializeHook(transfer.claimerHookDoc), ...(eventDoc && { eventDoc }) },
      };
    }

    async function releaseStaleClaim(claim: Record<string, unknown>): Promise<boolean> {
      const ownerRunId = claim.runId as string;
      const ownerRun = await getRunDoc(ownerRunId);
      if (!ownerRun || !isTerminalWorkflowRunStatus(ownerRun.status as string)) return false;
      if (retentionActive(claim.tokenRetentionUntil, Date.now())) return false;
      const ownerHookId = claim.hookId as string;
      try {
        await withCosmosRetry(() =>
          container.item(`hook:${ownerRunId}:${ownerHookId}`, ownerRunId).delete(),
        );
      } catch (error: unknown) {
        if (!isNotFoundError(error)) throw error;
      }
      // A lost etag means another run already reclaimed it; claimToken re-reads.
      await deleteTokenDoc(data.token, claim._etag);
      return true;
    }

    /**
     * Claim the token first; it is the uniqueness anchor. A 409 means a
     * concurrent writer won the race; re-read and classify.
     * Note: Can't use upsert() due to emulator bug - it throws 409 instead of upserting
     */
    async function claimToken(): Promise<HookCreateResult | null> {
      const existingClaim = await readHookTokenDoc(data.token);
      if (existingClaim) {
        return handleClaimedToken(existingClaim);
      }
      try {
        await withCosmosRetry(() => hooksByTokenContainer.items.create(tokenDoc));
      } catch (error: unknown) {
        if (isConflictError(error)) {
          const racedClaim = await readHookTokenDoc(data.token);
          if (racedClaim) {
            return handleClaimedToken(racedClaim);
          }
        }
        throw error;
      }
      return null;
    }

    async function completeHookWrite(): Promise<HookCreateResult> {
      // The main hook doc may already exist from a prior partial write with
      // identical content.
      try {
        await withCosmosRetry(() => container.items.create(hookDoc));
      } catch (error: unknown) {
        if (!isConflictError(error)) throw error;
      }

      // Commit the hook_created event last so a crash above leaves orphaned hook
      // docs that the recovery path can complete instead of an event without entity.
      const eventDoc = await commitEventAtNextSlot(body);

      const parsed = HookSchema.parse(
        compact({
          runId,
          hookId,
          token: data.token,
          ownerId: '',
          projectId: '',
          environment: '',
          specVersion,
          createdAt: now,
          metadata: data.metadata,
          isWebhook: data.isWebhook,
          isSystem: data.isSystem,
          tokenRetentionUntil,
        }),
      );
      return { hook: parsed, eventDoc };
    }

    const claimOutcome = await claimToken();
    if (claimOutcome) return claimOutcome;
    return completeHookWrite();
  }

  /**
   * The committed hook_received for a (runId, resumeId), if any. A reused
   * resumeId aimed at another hook or carrying another payload is a conflict.
   */
  async function readCommittedResume(
    runId: string,
    resumeId: string,
    hookId: string,
    digest: string | undefined,
  ): Promise<CosmosDoc | undefined> {
    const claim = await readRunPartitionDoc(runId, `resume:${runId}:${resumeId}`);
    if (!claim) return undefined;
    if (claim.hookId !== hookId) {
      throw new EntityConflictError(
        `hook_received resumeId "${resumeId}" already recorded for a different hook`,
      );
    }
    if (digest !== undefined && typeof claim.digest === 'string' && claim.digest !== digest) {
      throw new EntityConflictError(
        `hook_received resumeId "${resumeId}" already recorded with a different payload`,
      );
    }
    return readRunPartitionDoc(runId, `event:${runId}:${claim.eventId as string}`);
  }

  /** Raw bytes per snapshot chunk document; base64 keeps it well under the 2 MB item cap. */
  const SNAPSHOT_CHUNK_BYTES = 512 * 1024;
  const SNAPSHOT_WRITE_CONCURRENCY = 4;
  const SNAPSHOT_FLIP_ATTEMPTS = 10;

  const snapshotManifestId = (runId: string) => `snapshot:${runId}`;
  const snapshotChunkId = (runId: string, generation: string, index: number) =>
    `snapchunk:${runId}:${generation}:${String(index).padStart(6, '0')}`;

  async function deleteDocQuietly(runId: string, id: string): Promise<void> {
    try {
      await withCosmosRetry(() => container.item(id, runId).delete());
    } catch (error: unknown) {
      if (!isNotFoundError(error)) throw error;
    }
  }

  async function deleteSnapshotChunks(
    runId: string,
    generation: string,
    count: number,
  ): Promise<void> {
    for (let from = 0; from < count; from += SNAPSHOT_WRITE_CONCURRENCY) {
      await Promise.all(
        Array.from({ length: Math.min(SNAPSHOT_WRITE_CONCURRENCY, count - from) }, (_, i) =>
          deleteDocQuietly(runId, snapshotChunkId(runId, generation, from + i)),
        ),
      );
    }
  }

  /** Drop the manifest first so a reader sees a miss, then every chunk document. */
  async function deleteSnapshot(runId: string): Promise<void> {
    await deleteDocQuietly(runId, snapshotManifestId(runId));
    const { resources } = await withCosmosRetry(() =>
      container.items
        .query<{ id: string }>(
          {
            query: 'SELECT c.id FROM c WHERE c.type = "snapchunk" AND c.runId = @runId',
            parameters: [{ name: '@runId', value: runId }],
          },
          { partitionKey: runId },
        )
        .fetchAll(),
    );
    for (let from = 0; from < resources.length; from += SNAPSHOT_WRITE_CONCURRENCY) {
      await Promise.all(
        resources
          .slice(from, from + SNAPSHOT_WRITE_CONCURRENCY)
          .map(({ id }) => deleteDocQuietly(runId, id)),
      );
    }
  }

  /**
   * Chunks are written under a fresh generation, then one batch replaces the
   * run document behind its etag and publishes the manifest. A run that ends
   * in between changes that etag, so the publish fails and the chunks are
   * dropped instead of outliving the run.
   */
  async function saveSnapshot(
    runId: string,
    data: Uint8Array,
    metadata: SnapshotMetadata,
  ): Promise<void> {
    const first = await getRunDoc(runId);
    if (!first) throw new WorkflowRunNotFoundError(runId);
    if (isTerminalWorkflowRunStatus(first.status as string)) return;

    const envelope = encodeSnapshotEnvelope(metadata, data);
    const generation = ulid();
    const count = Math.max(1, Math.ceil(envelope.byteLength / SNAPSHOT_CHUNK_BYTES));
    for (let from = 0; from < count; from += SNAPSHOT_WRITE_CONCURRENCY) {
      await Promise.all(
        Array.from({ length: Math.min(SNAPSHOT_WRITE_CONCURRENCY, count - from) }, (_, i) => {
          const index = from + i;
          const slice = envelope.subarray(
            index * SNAPSHOT_CHUNK_BYTES,
            (index + 1) * SNAPSHOT_CHUNK_BYTES,
          );
          return withCosmosRetry(() =>
            container.items.upsert({
              id: snapshotChunkId(runId, generation, index),
              type: 'snapchunk' as DocType,
              runId,
              data: Buffer.from(slice).toString('base64'),
            }),
          );
        }),
      );
    }

    for (let attempt = 0; attempt < SNAPSHOT_FLIP_ATTEMPTS; attempt++) {
      const runDoc = await getRunDoc(runId);
      if (!runDoc || isTerminalWorkflowRunStatus(runDoc.status as string)) {
        await deleteSnapshotChunks(runId, generation, count);
        return;
      }
      const current = await readRunPartitionDoc(runId, snapshotManifestId(runId));
      const manifest = {
        id: snapshotManifestId(runId),
        type: 'snapshot' as DocType,
        runId,
        generation,
        chunks: count,
        bytes: envelope.byteLength,
      };
      try {
        await commitBatch(
          [
            {
              operationType: BulkOperationType.Replace,
              id: runDoc.id as string,
              ...(typeof runDoc._etag === 'string' && { ifMatch: runDoc._etag }),
              resourceBody: toResourceBody(runDoc),
            },
            current
              ? {
                  operationType: BulkOperationType.Replace,
                  id: manifest.id,
                  ...(typeof current._etag === 'string' && { ifMatch: current._etag }),
                  resourceBody: toResourceBody(manifest),
                }
              : { operationType: BulkOperationType.Create, resourceBody: toResourceBody(manifest) },
          ],
          runId,
        );
      } catch (error: unknown) {
        if (isWrappedBatchError(error) || isPreconditionFailedError(error)) continue;
        throw error;
      }
      if (current && typeof current.generation === 'string') {
        await deleteSnapshotChunks(runId, current.generation, Number(current.chunks));
      }
      return;
    }
    await deleteSnapshotChunks(runId, generation, count);
    throw new WorkflowWorldError(`Snapshot save for run "${runId}" kept losing its race`);
  }

  async function loadSnapshot(
    runId: string,
  ): Promise<{ data: Uint8Array; metadata: SnapshotMetadata } | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const manifest = await readRunPartitionDoc(runId, snapshotManifestId(runId));
      if (!manifest) return null;
      const generation = String(manifest.generation);
      const count = Number(manifest.chunks);
      const parts: Buffer[] = [];
      let complete = true;
      for (let index = 0; index < count && complete; index++) {
        const doc = await readRunPartitionDoc(runId, snapshotChunkId(runId, generation, index));
        if (!doc) complete = false;
        else parts.push(Buffer.from(String(doc.data), 'base64'));
      }
      // A chunk missing under a live manifest means a newer save replaced it.
      if (!complete) continue;
      const decoded = decodeSnapshotEnvelope(Buffer.concat(parts));
      return decoded ? { data: decoded.data, metadata: decoded.metadata } : null;
    }
    throw new WorkflowWorldError(`Snapshot of run "${runId}" kept changing while it was read`);
  }

  /**
   * Internal: cleanup (delete) all hooks and waits for a run when it reaches
   * a terminal state, releasing hook tokens for reuse.
   */
  async function cleanupRunScopedEntities(runId: string, keepRetained = false): Promise<void> {
    const querySpec: SqlQuerySpec = {
      query:
        'SELECT * FROM c WHERE (c.type = "hook" OR c.type = "wait" OR c.type = "snapshot" OR c.type = "snapchunk" OR c.type = "ratecall") AND c.runId = @runId',
      parameters: [{ name: '@runId', value: runId }],
    };

    const { resources } = await withCosmosRetry(() =>
      container.items.query(querySpec, { partitionKey: runId }).fetchAll(),
    );

    const deleteOps: Promise<unknown>[] = [];
    const now = Date.now();
    for (const doc of resources) {
      if (keepRetained && doc.type === 'hook' && retentionActive(doc.tokenRetentionUntil, now)) {
        continue;
      }
      deleteOps.push(
        withCosmosRetry(() => container.item(doc.id, runId).delete()).catch((error: unknown) => {
          // Already deleted by a concurrent cleanup
          if (!isNotFoundError(error)) throw error;
        }),
      );
      if (doc.type === 'hook' && doc.token) {
        deleteOps.push(releaseTokenClaim(doc.token, runId, doc.hookId));
      }
    }
    await Promise.all(deleteOps);
  }

  const PURGE_PAGE_SIZE = 50;

  /**
   * Scrub the user payloads of a purged run's steps and events in small
   * same-partition batches. Each document is replaced behind its etag and
   * marked `purged`, so the pass is idempotent and resumable; a concurrent
   * late step write loses its etag and re-reads the purged run. The run
   * document's `purgePending` flag marks an unfinished pass for the sweep.
   */
  async function purgeRunData(runId: string): Promise<void> {
    for (const type of ['step', 'event'] as const) {
      let stalls = 0;
      for (;;) {
        const { resources } = await withCosmosRetry(() =>
          container.items
            .query<CosmosDoc>(
              {
                query:
                  `SELECT TOP ${PURGE_PAGE_SIZE} * FROM c WHERE c.type = @type ` +
                  'AND c.runId = @runId AND NOT IS_DEFINED(c.purged)',
                parameters: [
                  { name: '@type', value: type },
                  { name: '@runId', value: runId },
                ],
              },
              { partitionKey: runId },
            )
            .fetchAll(),
        );
        if (resources.length === 0) break;
        const operations: OperationInput[] = resources.map((doc) => {
          const scrubbed: CosmosDoc = { ...doc, purged: true };
          if (type === 'step') {
            delete scrubbed.input;
            delete scrubbed.output;
            delete scrubbed.error;
          } else if (doc.eventData !== undefined) {
            const eventData = decodeStored(doc.eventData) as Record<string, unknown> | undefined;
            scrubbed.eventData = encodeCbor(scrubEventData(doc.eventType as string, eventData));
          }
          return {
            operationType: BulkOperationType.Replace,
            id: doc.id as string,
            ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
            resourceBody: toResourceBody(scrubbed),
          };
        });
        try {
          await commitBatch(operations, runId);
          stalls = 0;
        } catch (error: unknown) {
          if (!(isWrappedBatchError(error) || isPreconditionFailedError(error))) throw error;
          if (++stalls >= MAX_TRANSITION_ATTEMPTS) throw error;
        }
      }
    }
    await config.purgeStreams?.(runId);
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const doc = await getRunDoc(runId);
      if (!doc || doc.purgePending !== true) return;
      delete doc.purgePending;
      try {
        await commitBatch(
          [
            {
              operationType: BulkOperationType.Replace,
              id: doc.id as string,
              ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
              resourceBody: toResourceBody(doc),
            },
          ],
          runId,
        );
        return;
      } catch (error: unknown) {
        if (!(isWrappedBatchError(error) || isPreconditionFailedError(error))) throw error;
      }
    }
  }

  /** Finish purges a crash left half-done. Safe to run from any process. */
  async function resumePendingPurges(): Promise<number> {
    const { resources } = await withCosmosRetry(() =>
      container.items
        .query<{ runId: string }>({
          query: 'SELECT c.runId FROM c WHERE c.type = "run" AND c.purgePending = true',
        })
        .fetchAll(),
    );
    for (const { runId } of resources) {
      await cleanupRunScopedEntities(runId);
      await purgeRunData(runId);
    }
    return resources.length;
  }

  async function deleteRunData(runId: string): Promise<DeleteRunDataResult> {
    const doc = await getRunDoc(runId);
    if (!doc) return { runId, outcome: 'not_found' };
    const status = doc.status as WorkflowRun['status'];
    if (!isTerminalWorkflowRunStatus(status)) {
      return { runId, outcome: 'skipped', reason: 'run_not_terminal', status };
    }
    const expiredAt = fromCosmosTimestamp(doc.expiredAt);
    const alreadyDeleted = expiredAt !== undefined && expiredAt.getTime() <= Date.now();
    if (!alreadyDeleted) {
      for (let attempt = 0; ; attempt++) {
        const current = attempt === 0 ? doc : await getRunDoc(runId);
        if (!current) return { runId, outcome: 'not_found' };
        purgeRunDocPayloads(current, new Date());
        current.purgePending = true;
        try {
          await commitBatch(
            [
              {
                operationType: BulkOperationType.Replace,
                id: current.id as string,
                ...(typeof current._etag === 'string' && { ifMatch: current._etag }),
                resourceBody: toResourceBody(current),
              },
            ],
            runId,
          );
          break;
        } catch (error: unknown) {
          if (!(isWrappedBatchError(error) || isPreconditionFailedError(error))) throw error;
          if (attempt + 1 >= MAX_TRANSITION_ATTEMPTS) throw error;
        }
      }
    }
    await cleanupRunScopedEntities(runId);
    await purgeRunData(runId);
    return { runId, outcome: alreadyDeleted ? 'already_deleted' : 'deleted' };
  }

  /** Load a run's full event log for the run_started preload, in slot order. */
  async function preloadAllEvents(
    runId: string,
    resolveData: EventsResolveData,
  ): Promise<{ events: Event[]; cursor: string | null; hasMore: false }> {
    const eventsQuery: SqlQuerySpec = {
      query: 'SELECT * FROM c WHERE c.type = "event" AND c.runId = @runId ORDER BY c.eventId ASC',
      parameters: [{ name: '@runId', value: runId }],
    };
    const { resources } = await withCosmosRetry(() =>
      container.items.query(eventsQuery, { partitionKey: runId }).fetchAll(),
    );
    const events = resources.map((doc: Record<string, unknown>) =>
      resolvePageEvent(deserializeEvent(doc), resolveData),
    );
    return { events, cursor: events.at(-1)?.eventId ?? null, hasMore: false };
  }

  /** Read one page of a run's event log, `events.list` semantics. */
  async function listEventsImpl(params: ListEventsParams): Promise<EventListResponse> {
    const { runId } = params;
    const resolveData = params?.resolveData ?? 'all';
    const limit = params?.pagination?.limit ?? 100;
    const sortOrder = params.pagination?.sortOrder || 'asc';
    const orderDir = sortOrder === 'asc' ? 'ASC' : 'DESC';

    // Order and paginate by eventId: slot ids are fixed-width decimals, so
    // lexicographic order is positional order, and the cursor predicate can
    // never skip events sharing a boundary timestamp.
    const conditions: string[] = ['c.type = "event"', 'c.runId = @runId'];
    const parameters: { name: string; value: string | number }[] = [
      { name: '@runId', value: runId },
    ];

    if (params?.pagination?.cursor) {
      const op = sortOrder === 'asc' ? '>' : '<';
      conditions.push(`c.eventId ${op} @cursor`);
      parameters.push({ name: '@cursor', value: params.pagination.cursor });
    }

    const querySpec: SqlQuerySpec = {
      query: `SELECT * FROM c WHERE ${conditions.join(' AND ')} ORDER BY c.eventId ${orderDir} OFFSET 0 LIMIT @limit`,
      parameters: [...parameters, { name: '@limit', value: limit + 1 }],
    };

    // Count first, then the page: every in-band write the count includes
    // committed with it, so the page that follows holds it.
    const fenceSnapshot = await readFenceSnapshot(runId);
    const { resources } = await withCosmosRetry(() =>
      container.items
        .query(querySpec, {
          partitionKey: runId,
          ...(params.signal && { abortSignal: params.signal }),
        })
        .fetchAll(),
    );

    const values = resources.slice(0, limit);
    const hasMore = resources.length > limit;

    return {
      ...(fenceSnapshot && { snapshot: fenceSnapshot }),
      data: values.map((doc: Record<string, unknown>) =>
        resolvePageEvent(deserializeEvent(doc), resolveData),
      ),
      cursor:
        values.length > 0
          ? ((values[values.length - 1] as Record<string, unknown>).eventId as string)
          : null,
      hasMore,
      maxEvents: maxEventsPerRun,
    };
  }

  /**
   * The report half of bump-and-report: when the committed slot exceeds
   * `eventCount + 1`, return the events occupying the skipped span so the
   * writer learns its snapshot was stale without the write being rejected.
   * `cursor` stays null: the report is a lower bound, not a read position.
   */
  async function reportSkippedSlots(
    result: EventResult,
    askedForRaw: number,
    resolveData: EventsResolveData,
  ): Promise<EventResult> {
    if (!result.event) {
      return result;
    }
    // Deliberate divergence from world-local, which suppresses the report for
    // eventCount 0: an empty snapshot still deserves the full span. Negatives clamp to 0.
    const askedFor = Math.max(askedForRaw, FIRST_EVENT_SLOT - 1);
    const committedSlot = eventIdToSlot(result.event.eventId);
    if (committedSlot === null || committedSlot <= askedFor + 1) {
      return result;
    }
    const span = committedSlot - askedFor - 1;
    const runId = result.event.runId;
    const querySpec: SqlQuerySpec = {
      query:
        'SELECT * FROM c WHERE c.type = "event" AND c.runId = @runId ' +
        'AND c.eventId >= @from AND c.eventId <= @to ORDER BY c.eventId ASC',
      parameters: [
        { name: '@runId', value: runId },
        { name: '@from', value: slotToEventId(askedFor + 1) },
        { name: '@to', value: slotToEventId(committedSlot - 1) },
      ],
    };
    const { resources } = await withCosmosRetry(() =>
      container.items.query(querySpec, { partitionKey: runId }).fetchAll(),
    );
    const events = resources.map((doc: Record<string, unknown>) =>
      resolvePageEvent(deserializeEvent(doc), resolveData),
    );
    return {
      ...result,
      events,
      cursor: null,
      hasMore: events.length < span,
    };
  }

  /**
   * Handle events for legacy runs (pre-event-sourcing, specVersion <= 1).
   * Legacy runs keep ULID event ids so the log's identity scheme stays
   * uniform within one run.
   */
  async function handleLegacyEvent(
    runId: string,
    data: CreateEventRequest | RunCreatedEventRequest,
    resolveData: EventsResolveData,
  ): Promise<EventResult> {
    switch (data.eventType) {
      case 'run_cancelled': {
        // Legacy: no event storage; transition the run entity directly.
        let lastError: unknown;
        for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
          const doc = await getRunDoc(runId);
          if (!doc) return {};
          if (doc.status === 'cancelled') {
            return { run: filterRunData(deserializeRun(doc), resolveData) };
          }
          const now = new Date();
          doc.status = 'cancelled';
          doc.completedAt = now.toISOString();
          doc.updatedAt = now.toISOString();
          try {
            await commitBatch(
              [
                {
                  operationType: BulkOperationType.Replace,
                  id: doc.id as string,
                  ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
                  resourceBody: toResourceBody(doc),
                },
              ],
              runId,
            );
          } catch (error: unknown) {
            if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
              lastError = error;
              continue;
            }
            throw error;
          }
          await cleanupRunScopedEntities(runId);
          return { run: filterRunData(deserializeRun(doc), resolveData) };
        }
        throw lastError ?? new WorkflowWorldError(`Failed to cancel legacy run "${runId}"`);
      }

      case 'wait_completed':
      case 'hook_received': {
        const eventId = `wevt_${ulid()}`;
        const now = new Date();
        const eventData =
          'eventData' in data ? (data.eventData as Record<string, unknown> | undefined) : undefined;
        const eventDoc: CosmosDoc = {
          id: `event:${runId}:${eventId}`,
          type: 'event' as DocType,
          runId,
          eventId,
          eventType: data.eventType,
          eventData: encodeCbor(eventData ?? {}),
          specVersion: SPEC_VERSION_CURRENT,
          createdAt: now.toISOString(),
          ...('correlationId' in data &&
            data.correlationId !== undefined && { correlationId: data.correlationId }),
        };
        await withCosmosRetry(() => container.items.create(eventDoc));
        return { event: toEvent(eventDoc, resolveData) };
      }

      default:
        throw new WorkflowWorldError(
          `Event type '${data.eventType}' not supported for legacy runs. ` +
            'Please upgrade @workflow packages.',
          { status: 400 },
        );
    }
  }

  /** The in-band fence a create carries, or undefined for an out-of-band write. */
  function parseFence(
    runId: string | null,
    eventType: string,
    params: CreateEventParams | undefined,
  ): { runId: string; expected: number } | undefined {
    // run_created opens the count and is never fenced itself.
    if (params?.inBand !== true || eventType === 'run_created' || !runId) return undefined;
    const expected = params.expectedSeqInBand;
    if (expected === undefined || !Number.isSafeInteger(expected) || expected < 0) {
      throw new WorkflowWorldError(
        `An in-band write to run ${runId} must carry a nonnegative integer expectedSeqInBand`,
        { status: 400 },
      );
    }
    return { runId, expected };
  }

  async function createImpl(
    runId: string | null,
    data: RunCreatedEventRequest | CreateEventRequest,
    params?: CreateEventParams,
  ): Promise<EventResult> {
    const now = new Date();
    const resolveData = params?.resolveData ?? 'all';

    // For run_created events, generate a runId if null
    const effectiveRunId =
      runId && runId !== '' ? runId : data.eventType === 'run_created' ? `wrun_${ulid()}` : '';
    if (!effectiveRunId) {
      throw new WorkflowWorldError(`runId is required for ${data.eventType} events`, {
        status: 400,
      });
    }

    if (String(data.eventType) === 'rate_failed') {
      throw new WorkflowWorldError('Only the World can write rate_failed', { status: 400 });
    }

    const effectiveSpecVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
    const correlationId = 'correlationId' in data ? data.correlationId : undefined;
    const eventData =
      'eventData' in data ? (data.eventData as Record<string, unknown> | undefined) : undefined;

    /** Event body for the main event of this create. */
    const body: EventBody = {
      runId: effectiveRunId,
      eventType: data.eventType,
      specVersion: effectiveSpecVersion,
      // An in-band write is stored with the time its orchestrator saw.
      createdAt: (params?.inBand === true && params.occurredAt
        ? params.occurredAt
        : now
      ).toISOString(),
      ...(correlationId !== undefined && { correlationId }),
      ...(data.eventType === 'hook_received' &&
        params?.resumeId !== undefined && { resumeId: params.resumeId }),
      // run_started stores no eventData (its payload only bootstraps the run).
      ...(data.eventType !== 'run_started' && {
        eventData: encodeCbor(withoutDynamicCode(eventData ?? {})),
      }),
    };

    // Entity creation: run_created writes the run and its creation event in
    // one batch; a duplicate throws EntityConflictError everywhere.
    if (data.eventType === 'run_created') {
      let created: { run: WorkflowRun; eventDoc: CosmosDoc };
      if (data.eventData.startHook === undefined) {
        created = await createRunWithEvent(
          effectiveRunId,
          data.eventData,
          effectiveSpecVersion,
          body,
        );
      } else {
        const admission = await admitStartHook(
          effectiveRunId,
          data.eventData.startHook,
          effectiveSpecVersion,
        );
        created =
          admission.kind === 'replay'
            ? await replayStartCandidate(effectiveRunId)
            : await createStartCandidate(
                effectiveRunId,
                data.eventData,
                effectiveSpecVersion,
                body,
                admission,
              );
      }
      const { run, eventDoc } = created;
      return {
        event: toEvent(eventDoc, resolveData),
        run: filterRunData(run, resolveData),
        maxEvents: maxEventsPerRun,
      };
    }

    let runDoc = await getRunDoc(effectiveRunId);

    // ============================================================
    // RESILIENT START: Bootstrap run from run_started eventData. The
    // synthetic run_created takes the earlier slot, so it replays first.
    // ============================================================
    if (data.eventType === 'run_started' && !runDoc && eventData) {
      const runInputData = eventData as RunCreatedEventRequest['eventData'];
      if (
        runInputData.deploymentId &&
        runInputData.workflowName &&
        runInputData.input !== undefined
      ) {
        const admission =
          runInputData.startHook === undefined
            ? undefined
            : await admitStartHook(effectiveRunId, runInputData.startHook, effectiveSpecVersion);
        const bootstrapBody: EventBody = {
          runId: effectiveRunId,
          eventType: 'run_created',
          specVersion: effectiveSpecVersion,
          createdAt: now.toISOString(),
          eventData: encodeCbor({
            deploymentId: runInputData.deploymentId,
            workflowName: runInputData.workflowName,
            input: runInputData.input,
            executionContext: runInputData.executionContext,
            ...(runInputData.attributes !== undefined && {
              attributes: runInputData.attributes,
            }),
            ...(runInputData.allowReservedAttributes !== undefined && {
              allowReservedAttributes: runInputData.allowReservedAttributes,
            }),
            ...(runInputData.encryptionPublicKey !== undefined && {
              encryptionPublicKey: runInputData.encryptionPublicKey,
            }),
            ...(runInputData.startHook !== undefined && { startHook: runInputData.startHook }),
          }),
        };
        try {
          if (admission === undefined) {
            await createRunWithEvent(
              effectiveRunId,
              runInputData,
              effectiveSpecVersion,
              bootstrapBody,
            );
          } else if (admission.kind === 'create') {
            await createStartCandidate(
              effectiveRunId,
              runInputData,
              effectiveSpecVersion,
              bootstrapBody,
              admission,
            );
          }
        } catch (error: unknown) {
          // A concurrent run_created won the race; the run exists, which is
          // all the bootstrap needs.
          if (!(error instanceof EntityConflictError)) {
            throw error;
          }
        }
        runDoc = await getRunDoc(effectiveRunId);
      }
    }

    if (!runDoc && data.eventType === 'run_cancelled') await fenceStartCandidate(effectiveRunId);

    // Match the first-party worlds: these events reject on a non-existent run
    // rather than persisting an orphan event.
    if (
      !runDoc &&
      (data.eventType === 'run_failed' ||
        data.eventType === 'attr_set' ||
        data.eventType === 'run_started')
    ) {
      throw new WorkflowRunNotFoundError(effectiveRunId);
    }

    // ============================================================
    // VERSION COMPATIBILITY: Check run spec version
    // ============================================================
    if (runDoc) {
      const runSpecVersion = runDoc.specVersion as number | undefined;
      if (requiresNewerWorld(runSpecVersion)) {
        throw new RunNotSupportedError(runSpecVersion as number, SPEC_VERSION_CURRENT);
      }
      if (isLegacySpecVersion(runSpecVersion)) {
        return handleLegacyEvent(effectiveRunId, data, resolveData);
      }
    }

    // Lazy step start: a step_started carrying step-creation data (stepName +
    // input) may arrive with no prior step_created and creates the step on
    // the fly, mirroring the resilient run_started path.
    const createsChildEntity = isChildEntityCreationEvent(data);
    const lazyStepStart = createsChildEntity && data.eventType === 'step_started';

    // ============================================================
    // VALIDATION: terminal-state and event-ordering guards. These run
    // BEFORE any write so rejected duplicates can never corrupt the log:
    // - RunExpiredError: run already terminal -> skip the message
    // - EntityConflictError: duplicate/terminal entity -> treat as an
    //   idempotent concurrent replay and continue
    // - TooEarlyError: step retryAfter not reached -> defer via queue
    // ============================================================
    const runStatus = runDoc?.status as string | undefined;
    const runIsTerminal = runStatus !== undefined && isTerminalWorkflowRunStatus(runStatus);
    if (runIsTerminal && runDoc) {
      // Idempotent operation: run_cancelled on an already cancelled run
      // records the event without re-transitioning the run.
      if (data.eventType === 'run_cancelled' && runStatus === 'cancelled') {
        const eventDoc = await commitEventAtNextSlot(body);
        return {
          event: toEvent(eventDoc, resolveData),
          run: filterRunData(deserializeRun(runDoc), resolveData),
          maxEvents: maxEventsPerRun,
        };
      }
      // For run_started on terminal runs, use RunExpiredError so the runtime
      // knows to exit without retrying.
      if (data.eventType === 'run_started') {
        throw new RunExpiredError(
          `Workflow run "${effectiveRunId}" is already in terminal state "${runStatus}"`,
        );
      }
      if (isTerminalRunEventType(data.eventType)) {
        throw new EntityConflictError(`Cannot transition run from terminal state "${runStatus}"`);
      }
      if (createsChildEntity) {
        throw new EntityConflictError(
          `Cannot create new entities on run in terminal state "${runStatus}"`,
        );
      }
      if (data.eventType === 'attr_set') {
        throw new EntityConflictError(
          `Cannot set attributes on run in terminal state "${runStatus}"`,
        );
      }
    }

    // Step-related event validation (ordering and terminal state)
    let validatedStepDoc: CosmosDoc | undefined;
    const stepEventNeedsStep = isStepEventType(data.eventType) && data.eventType !== 'step_created';
    if (stepEventNeedsStep && correlationId) {
      validatedStepDoc = await getStepDoc(effectiveRunId, correlationId);
      if (!validatedStepDoc && !lazyStepStart) {
        throw new WorkflowWorldError(`Step not found: ${correlationId}`, { status: 404 });
      }
      // Lazy start exactly-once gate: a lazy step_started always CREATES the
      // step. An existing step means a concurrent handler won the create;
      // EntityConflictError maps to `skipped` in the runtime's executeStep.
      if (lazyStepStart && validatedStepDoc) {
        throw new EntityConflictError(`Step "${correlationId}" already created`);
      }
      if (validatedStepDoc) {
        const stepStatus = validatedStepDoc.status as string;
        if (isTerminalStepStatus(stepStatus)) {
          throw new EntityConflictError(`Cannot modify step in terminal state "${stepStatus}"`);
        }
        // On a terminal run only a running step may still finish; no step may
        // start, not even a redelivered start of one that reads running.
        if (runIsTerminal && (stepStatus !== 'running' || data.eventType === 'step_started')) {
          throw new RunExpiredError(
            `Cannot ${data.eventType === 'step_started' ? 'start' : 'modify non-running'} step on run in terminal state "${runStatus}"`,
          );
        }
      }
    }

    // A resume already committed answers with its event, whatever happened to
    // the hook or run since.
    if (data.eventType === 'hook_received' && params?.resumeId && correlationId) {
      const committed = await readCommittedResume(
        effectiveRunId,
        params.resumeId,
        correlationId,
        params.resumePayloadDigest,
      );
      if (committed) return { event: toEvent(committed, resolveData) };
    }

    // Event ordering: hook_received/hook_disposed require an existing hook.
    let existingHookDoc: CosmosDoc | undefined;
    if (isHookEventRequiringExistence(data.eventType) && correlationId) {
      existingHookDoc = await readRunPartitionDoc(
        effectiveRunId,
        `hook:${effectiveRunId}:${correlationId}`,
      );
      if (!existingHookDoc) {
        throw data.eventType === 'hook_received'
          ? await missingHookError(effectiveRunId, correlationId)
          : new HookNotFoundError(correlationId);
      }
    }

    // Entity side effects. All entity-bearing events commit the event
    // document and the entity mutation in one same-partition transactional
    // batch, with the slot taken at that commit.
    switch (data.eventType) {
      case 'step_created': {
        const { step, eventDoc } = await createStepFromEvent(
          effectiveRunId,
          correlationId as string,
          data.eventData,
          effectiveSpecVersion,
          body,
        );
        return { event: toEvent(eventDoc, resolveData), step };
      }
      case 'hook_created': {
        const hookEventData = eventData as {
          token: string;
          metadata?: unknown;
          isWebhook?: boolean;
          isSystem?: boolean;
          force?: boolean;
          tokenRetentionUntil?: unknown;
        };

        if (correlationId && isStartHookId(effectiveRunId, correlationId)) {
          throw new WorkflowWorldError(
            `Hook id "${correlationId}" belongs to the start hook of run "${effectiveRunId}"`,
            { status: 400 },
          );
        }
        if (!correlationId) {
          console.error('[hook_created] Missing correlationId');
        }
        if (!hookEventData.token) {
          console.error('[hook_created] Missing token in eventData');
        }

        const { hook, conflictEventDoc, eventDoc } = await createHookFromEvent(
          effectiveRunId,
          correlationId as string,
          hookEventData,
          effectiveSpecVersion,
          body,
        );
        if (conflictEventDoc) {
          return { event: toEvent(conflictEventDoc, resolveData) };
        }
        return {
          ...(eventDoc && { event: toEvent(eventDoc, resolveData) }),
          hook,
        };
      }
      case 'hook_disposed': {
        const { eventDoc } = await disposeHookFromEvent(
          effectiveRunId,
          correlationId as string,
          existingHookDoc as CosmosDoc,
          body,
        );
        return { event: toEvent(eventDoc, resolveData) };
      }
      case 'wait_created': {
        const { wait, eventDoc } = await createWaitFromEvent(
          effectiveRunId,
          correlationId as string,
          eventData,
          effectiveSpecVersion,
          body,
          runDoc,
        );
        return { event: toEvent(eventDoc, resolveData), wait };
      }
      case 'wait_completed': {
        // A single-orchestrator run's waits are completed only in-band.
        if (
          params?.inBand !== true &&
          Number(runDoc?.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
        ) {
          throw new WorkflowWorldError(
            "On a single-orchestrator run, wait_completed is written only by the run's orchestrator. Wake the run instead; its orchestrator completes the wait.",
            { status: 409, code: 'wait-completion-in-band-only' },
          );
        }
        const { wait, eventDoc } = await completeWaitFromEvent(
          effectiveRunId,
          correlationId as string,
          body,
          runDoc,
          params?.inBand === true,
        );
        return { event: toEvent(eventDoc, resolveData), ...(wait && { wait }) };
      }
      case 'attr_set': {
        // Merge the changes onto the run entity, committed atomically with
        // the event. A workflow-writer attr_set with a correlationId carries
        // a claim document in the same batch, so a replayed event cannot
        // apply (or log) twice.
        validateAttributeEventDataSize(data.eventData);
        const changes = data.eventData.changes;
        const needsClaim = data.eventData.writer.type === 'workflow' && correlationId !== undefined;
        let lastError: unknown;
        for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
          const doc = await getRunDoc(effectiveRunId);
          if (!doc) {
            throw new WorkflowRunNotFoundError(effectiveRunId);
          }
          const existingAttributes = (doc.attributes ?? {}) as Record<string, string>;
          validateAttributeChanges(changes, {
            existingKeys: Object.keys(existingAttributes),
            allowReservedAttributes: data.eventData.allowReservedAttributes === true,
          });
          doc.attributes = applyAttributeChanges(existingAttributes, changes);
          doc.updatedAt = now.toISOString();
          try {
            const eventDoc = await commitEventAtNextSlot(body, () => [
              {
                operationType: BulkOperationType.Replace,
                id: doc.id as string,
                ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
                resourceBody: toResourceBody(doc),
              },
              ...(needsClaim
                ? [
                    {
                      operationType: BulkOperationType.Create,
                      resourceBody: toResourceBody({
                        id: `attrclaim:${effectiveRunId}:${correlationId}`,
                        type: 'attrclaim' as DocType,
                        runId: effectiveRunId,
                      }),
                    },
                  ]
                : []),
            ]);
            return {
              event: toEvent(eventDoc, resolveData),
              run: filterRunData(deserializeRun(doc), resolveData),
            };
          } catch (error: unknown) {
            // The claim Create is the batch's last operation; its 409 means
            // this attr_set already applied on a previous delivery.
            if (
              error instanceof BatchOperationError &&
              error.index === (needsClaim ? 2 : -1) &&
              error.code === 409
            ) {
              throw new EntityConflictError(`Attribute event "${correlationId}" already exists`);
            }
            if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
              lastError = error;
              continue;
            }
            throw error;
          }
        }
        throw (
          lastError ??
          new WorkflowWorldError(`Concurrent update contention on run "${effectiveRunId}"`, {
            status: 500,
          })
        );
      }
      case 'run_started': {
        // Idempotency: run_started on an already running run is a replay;
        // return the run without appending a duplicate event. Core reads the
        // per-run event ceiling only from the run_started response, so it
        // must be present on this path too.
        if (runStatus === 'running' && runDoc) {
          const run = filterRunData(deserializeRun(runDoc), resolveData);
          if (params?.skipPreload) {
            return { run, maxEvents: maxEventsPerRun };
          }
          const preloaded = await preloadAllEvents(effectiveRunId, resolveData);
          return {
            run,
            events: preloaded.events,
            cursor: preloaded.cursor,
            hasMore: preloaded.hasMore,
            maxEvents: maxEventsPerRun,
          };
        }
        const { run, eventDoc } = await updateRunFromEvent(
          effectiveRunId,
          data.eventType,
          eventData,
          body,
        );
        const filtered = filterRunData(run, resolveData) as WorkflowRun;
        if (params?.skipPreload) {
          return {
            ...(eventDoc && { event: toEvent(eventDoc, resolveData) }),
            run: filtered,
            maxEvents: maxEventsPerRun,
          };
        }
        // Preload all events for run_started to reduce TTFB, in slot order.
        const preloaded = await preloadAllEvents(effectiveRunId, resolveData);
        return {
          ...(eventDoc && { event: toEvent(eventDoc, resolveData) }),
          run: filtered,
          events: preloaded.events,
          cursor: preloaded.cursor,
          hasMore: preloaded.hasMore,
          maxEvents: maxEventsPerRun,
        };
      }
      case 'run_completed':
      case 'run_failed':
      case 'run_cancelled': {
        const { run, eventDoc } = await updateRunFromEvent(
          effectiveRunId,
          data.eventType,
          eventData,
          body,
        );
        return {
          ...(eventDoc && { event: toEvent(eventDoc, resolveData) }),
          run: filterRunData(run, resolveData),
          maxEvents: maxEventsPerRun,
        };
      }
      case 'step_started': {
        if (lazyStepStart && !validatedStepDoc) {
          const { step, eventDoc } = await startStepLazily(
            effectiveRunId,
            correlationId as string,
            data.eventData as Record<string, unknown>,
            effectiveSpecVersion,
            body,
            runDoc,
          );
          return { event: toEvent(eventDoc, resolveData), step, stepCreated: true as const };
        }
        const { step, eventDoc } = await updateStepFromEvent(
          effectiveRunId,
          correlationId as string,
          data.eventType,
          eventData,
          body,
        );
        return { event: toEvent(eventDoc, resolveData), step };
      }
      case 'step_completed':
      case 'step_failed':
      case 'step_retrying': {
        const { step, eventDoc } = await updateStepFromEvent(
          effectiveRunId,
          correlationId as string,
          data.eventType,
          eventData,
          body,
        );
        return { event: toEvent(eventDoc, resolveData), step };
      }
      case 'hook_received': {
        // Delivery fence: the run doc rides the batch behind its etag, so a
        // run racing into a terminal state 412s the commit instead of letting
        // the delivery land behind the terminal event. The re-read then
        // refuses with RunExpiredError, matching world-postgres.
        let lastError: unknown;
        for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
          const doc = attempt === 0 ? runDoc : await getRunDoc(effectiveRunId);
          if (!doc) {
            throw new WorkflowRunNotFoundError(effectiveRunId);
          }
          if (isTerminalWorkflowRunStatus(doc.status as string)) {
            throw new RunExpiredError(
              `Cannot deliver hook on run in terminal state "${doc.status}"`,
            );
          }
          // Read after the run document: a takeover commits behind that
          // document's etag, so either this sees the disposal or the commit
          // below loses to it.
          if (
            !(await readRunPartitionDoc(effectiveRunId, `hook:${effectiveRunId}:${correlationId}`))
          ) {
            throw await missingHookError(effectiveRunId, correlationId as string);
          }
          try {
            const resumeId = params?.resumeId;
            const eventDoc = await commitEventAtNextSlot(body, (slot) => [
              {
                operationType: BulkOperationType.Replace,
                id: doc.id as string,
                ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
                resourceBody: toResourceBody(doc),
              },
              ...(resumeId !== undefined
                ? [
                    {
                      operationType: BulkOperationType.Create,
                      resourceBody: toResourceBody({
                        id: `resume:${effectiveRunId}:${resumeId}`,
                        type: 'resume' as DocType,
                        runId: effectiveRunId,
                        hookId: correlationId,
                        eventId: slot.eventId,
                        digest: params?.resumePayloadDigest,
                      }),
                    },
                  ]
                : []),
            ]);
            return { event: toEvent(eventDoc, resolveData) };
          } catch (error: unknown) {
            if (
              params?.resumeId !== undefined &&
              error instanceof BatchOperationError &&
              error.index === 2 &&
              error.code === 409
            ) {
              // A concurrent delivery of the same resume won the claim.
              const committed = await readCommittedResume(
                effectiveRunId,
                params.resumeId,
                correlationId as string,
                params.resumePayloadDigest,
              );
              if (committed) return { event: toEvent(committed, resolveData) };
            }
            if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
              lastError = error;
              continue;
            }
            throw error;
          }
        }
        throw (
          lastError ??
          new WorkflowWorldError(`Concurrent update contention on run "${effectiveRunId}"`, {
            status: 500,
          })
        );
      }
      case 'rate_created':
      case 'rate_acquired': {
        if (!correlationId) {
          throw new WorkflowWorldError(`correlationId is required for ${data.eventType}`, {
            status: 400,
          });
        }
        const eventDoc = await writeRateEvent(effectiveRunId, data, body, params);
        return { event: toEvent(eventDoc, resolveData) };
      }
      default: {
        // Any future event-only types: store the event; no entity mutation
        // needed at the storage level.
        const eventDoc = await commitEventAtNextSlot(body);
        return { event: toEvent(eventDoc, resolveData) };
      }
    }
  }

  /**
   * Commit a rate_created or rate_acquired request. The key's time is
   * reserved first, in the key's own partition, and the event, the call's
   * record and a committed marker land together in the run's partition. A
   * failure after the reservation releases it, and a crash leaves a receipt
   * for the ledger to reclaim.
   */
  async function writeRateEvent(
    runId: string,
    data: Extract<CreateEventRequest, { eventType: 'rate_created' | 'rate_acquired' }>,
    body: EventBody,
    params: CreateEventParams | undefined,
  ): Promise<CosmosDoc> {
    const correlationId = data.correlationId;
    const callId = rateCallDocId(runId, correlationId);
    const createdAt = new Date(body.createdAt);
    let lastError: unknown;
    for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
      const runDoc = await getRunDoc(runId);
      if (!runDoc) throw new WorkflowRunNotFoundError(runId);
      if (requiresNewerWorld(runDoc.specVersion as number | undefined)) {
        throw new RunNotSupportedError(runDoc.specVersion as number, SPEC_VERSION_CURRENT);
      }
      const runStatus = runDoc.status as string;
      if (isTerminalWorkflowRunStatus(runStatus)) {
        throw new EntityConflictError(
          data.eventType === 'rate_created'
            ? `Cannot create new entities on run in terminal state "${runStatus}"`
            : `Cannot acquire a rate limit slot on run in terminal state "${runStatus}"`,
        );
      }
      if (
        params?.inBand !== true ||
        inBandWrite.getStore()?.runId !== runId ||
        Number(runDoc.specVersion ?? 0) < SPEC_VERSION_RATE_LIMITS
      ) {
        throw new WorkflowWorldError('Rate events require an in-band write on a spec 10 run', {
          status: 400,
        });
      }
      // A stale writer is refused before it reserves anything.
      await readFenceForWrite(runId);

      const callDoc = await readRunPartitionDoc(runId, callId);
      const decision = await decideRateEvent(runId, data, callDoc, createdAt);
      const { committed, receipt } = decision;
      const committedBody: EventBody = {
        ...body,
        eventType: committed.eventType,
        eventData: encodeCbor(committed.eventData),
      };
      const callIndex = 1;
      const markerIndex = receipt ? 2 : -1;
      const runIndex = receipt ? 3 : 2;
      try {
        const eventDoc = await commitEventAtNextSlot(committedBody, (slot) => [
          data.eventType === 'rate_created'
            ? {
                operationType: BulkOperationType.Create,
                resourceBody: toResourceBody({
                  id: callId,
                  type: 'ratecall' as DocType,
                  runId,
                  lastSlot: eventIdToSlot(slot.eventId as string),
                  settled: committed.eventType !== 'rate_created',
                }),
              }
            : {
                operationType: BulkOperationType.Replace,
                id: callId,
                ifMatch: callDoc?._etag as string,
                resourceBody: toResourceBody({
                  id: callId,
                  type: 'ratecall' as DocType,
                  runId,
                  lastSlot: eventIdToSlot(slot.eventId as string),
                  settled: committed.eventType !== 'rate_created',
                }),
              },
          ...(receipt
            ? [
                {
                  operationType: BulkOperationType.Create,
                  resourceBody: toResourceBody({
                    id: rateMarkerDocId(receipt),
                    type: 'ratemark' as DocType,
                    runId,
                    state: 'committed',
                  }),
                },
              ]
            : []),
          {
            operationType: BulkOperationType.Replace,
            id: runDoc.id as string,
            ifMatch: runDoc._etag as string,
            resourceBody: toResourceBody(runDoc),
          },
        ]);
        if (receipt) {
          const plan = activePlan(runId);
          if (plan) plan.receipts.push(receipt);
          else await rateLedger.settle(receipt);
        }
        return eventDoc;
      } catch (error: unknown) {
        if (receipt) {
          await rateLedger.release(receipt).catch((releaseError) => {
            debug('rate reservation left for reclaim', { releaseError });
          });
        }
        if (error instanceof BatchOperationError) {
          if (error.index === callIndex && error.code === 409) {
            throw new EntityConflictError(`Rate limit call "${correlationId}" already exists`);
          }
          if (
            error.index === callIndex ||
            error.index === markerIndex ||
            error.index === runIndex
          ) {
            lastError = error;
            continue;
          }
        }
        if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
          lastError = error;
          continue;
        }
        throw error;
      }
    }
    throw (
      lastError ??
      new WorkflowWorldError(`Concurrent update contention on run "${runId}"`, { status: 500 })
    );
  }

  /** Decide what a rate request commits, reserving the key's time when it needs one. */
  async function decideRateEvent(
    runId: string,
    data: Extract<CreateEventRequest, { eventType: 'rate_created' | 'rate_acquired' }>,
    callDoc: CosmosDoc | undefined,
    createdAt: Date,
  ): Promise<{ committed: CommittedRateEvent; receipt?: RateReceipt }> {
    const correlationId = data.correlationId;
    if (data.eventType === 'rate_created') {
      if (callDoc) {
        throw new EntityConflictError(`Rate limit call "${correlationId}" already exists`);
      }
      return rateLedger.reserve({
        runId,
        correlationId,
        request: data.eventData,
        afterSlot: 0,
        lateWakes: 0,
        createdAt,
      });
    }

    const { createdSlot } = data.eventData;
    if (
      createdSlot === undefined ||
      !Number.isSafeInteger(createdSlot) ||
      createdSlot < 1 ||
      createdSlot > MAX_EVENT_SLOT
    ) {
      throw new WorkflowWorldError(
        'rate_acquired requires eventData.createdSlot as a positive integer',
        { status: 400 },
      );
    }
    const createdDoc = await readRunPartitionDoc(
      runId,
      `event:${runId}:${slotToEventId(createdSlot)}`,
    );
    const created = createdDoc ? toEvent(createdDoc, 'all') : undefined;
    if (
      created?.eventType !== 'rate_created' ||
      created.correlationId !== correlationId ||
      !callDoc ||
      created.eventData.acquireAt === undefined
    ) {
      throw new EntityConflictError(
        `Slot ${createdSlot} does not hold the rate_created of ${correlationId}`,
      );
    }
    if (callDoc.lastSlot !== createdSlot || callDoc.settled === true) {
      throw new EntityConflictError(`${correlationId} was already acquired`);
    }

    const reservation = created.eventData;
    const acquireAt = new Date(created.eventData.acquireAt);
    const nowMs = Date.now();
    if (nowMs < acquireAt.getTime()) {
      throw new TooEarlyError(`Cannot acquire ${correlationId} before ${acquireAt.toISOString()}`, {
        retryAfter: Math.ceil((acquireAt.getTime() - nowMs) / 1000),
      });
    }
    const { lateWakes = 0, key, limit, periodMs, burst, expiresAt } = reservation;
    const wake = decideRateWake({ acquireAt, nowMs, periodMs, lateWakes, expiresAt });
    if (wake === 'reserve_again') {
      return rateLedger.reserve({
        runId,
        correlationId,
        request: reservation,
        afterSlot: createdSlot,
        lateWakes: Math.min(lateWakes + 1, RATE_MAX_LATE_WAKES),
        createdAt,
      });
    }
    const call = {
      key,
      limit,
      periodMs,
      ...(burst !== undefined ? { burst } : {}),
      expiresAt,
      acquireAt,
    };
    return {
      committed:
        wake === 'fail'
          ? {
              eventType: 'rate_failed',
              eventData: { ...call, reason: 'max_wait', ...(lateWakes > 0 ? { lateWakes } : {}) },
            }
          : { eventType: 'rate_acquired', eventData: { ...call, createdSlot } },
    };
  }

  const create = (async (
    runId: string | null,
    data: RunCreatedEventRequest | CreateEventRequest,
    params?: CreateEventParams,
  ): Promise<EventResult> => {
    const fence = parseFence(runId, data.eventType, params);
    const result = fence
      ? await inBandWrite.run(fence, () => createImpl(runId, data, params))
      : await createImpl(runId, data, params);
    const resolveData = params?.resolveData ?? 'all';

    // Inline-delta optimization: the delta of events strictly after
    // `sinceCursor`, exactly what `events.list` would return right now. It
    // wins over the skipped-slot report (a strict superset, and the only one
    // of the two that advances the caller's cursor), and applies to the
    // hook_conflict a claimed-token create commits instead.
    if (typeof params?.sinceCursor === 'string' && result.event) {
      const page = await listEventsImpl({
        runId: result.event.runId,
        pagination: { cursor: params.sinceCursor, sortOrder: 'asc' },
        resolveData,
      });
      return { ...result, events: page.data, cursor: page.cursor, hasMore: page.hasMore };
    }

    if (params?.eventCount !== undefined && result.event && result.events === undefined) {
      return reportSkippedSlots(result, params.eventCount, resolveData);
    }

    return result;
  }) as Storage['events']['create'];

  const batchErrorStatus: Readonly<Record<string, number>> = {
    AttributeValidationError: 400,
    EntityConflictError: 409,
    HookNotFoundError: 404,
    RunNotSupportedError: 400,
    TooEarlyError: 425,
    WorkflowRunNotFoundError: 404,
  };

  /**
   * Plan every item against one in-memory view of the run and commit it as a
   * single transactional batch in the run's partition, so the block takes
   * consecutive slots with no writer between its items. The handlers are the
   * single-write ones, reading and committing into the plan. A refused item
   * rolls back its own writes, and later items of the same entity are refused
   * too. A lost race on a slot, the count or an entity replans from scratch.
   */
  const createBatch: NonNullable<Storage['events']['createBatch']> = async (
    runId,
    requests,
    params,
  ) => {
    const groups = groupBatch(requests, params);
    const inBand = params?.inBand === true;
    const expected = params?.expectedSeqInBand ?? 0;
    const resolveData = params?.resolveData ?? 'all';

    for (let attempt = 0; attempt < MAX_SLOT_ATTEMPTS; attempt++) {
      if (attempt > 2) {
        await new Promise((resolve) =>
          setTimeout(resolve, Math.random() * SLOT_RETRY_JITTER_MS * attempt),
        );
      }
      const plan = new BatchPlan(runId, await nextEventSlot(runId), (docId) =>
        readStoredDoc(runId, docId),
      );
      const release = async (receipts: readonly RateReceipt[]) => {
        for (const receipt of receipts) {
          await rateLedger.release(receipt).catch((releaseError) => {
            debug('rate reservation left for reclaim', { releaseError });
          });
        }
      };
      try {
        const runDoc = await plan.read(`run:${runId}`);
        if (!runDoc) throw new WorkflowRunNotFoundError(runId);
        const runSpec = runDoc.specVersion as number | undefined;
        if (requiresNewerWorld(runSpec)) {
          throw new RunNotSupportedError(runSpec as number, SPEC_VERSION_CURRENT);
        }
        if (isLegacySpecVersion(runSpec)) {
          throw new WorkflowWorldError('Event batches are not supported on a legacy run', {
            status: 400,
          });
        }
        const fenceDoc = inBand ? await readStoredDoc(runId, `fence:${runId}`) : undefined;
        if (fenceDoc) {
          const seqInBand = fenceDoc.seqInBand;
          if (typeof seqInBand !== 'number' || typeof fenceDoc._etag !== 'string') {
            throw new WorkflowWorldError(`Run "${runId}" holds a malformed in-band count`, {
              status: 500,
            });
          }
          if (seqInBand !== expected) {
            throw new InBandSupersededError(
              `In-band write on run ${runId} expected seqInBand ${expected}, but the run is at ${seqInBand}. Another orchestrator wrote in-band events this one has not seen; stop writing and redeliver.`,
              { seqInBand },
            );
          }
          plan.fence = { doc: fenceDoc, etag: fenceDoc._etag, seqInBand };
        }

        const results: BatchEventItemResult[] = [];
        const refused = new Set<string>();
        let admitted = 0;
        let rateDecisions = 0;
        let deferred = false;
        let firstEvent: Event | undefined;
        for (const group of groups) {
          const key = group[0].event.correlationId ?? '';
          if (refused.has(key)) {
            for (const _ of group) {
              results.push({
                status: 409,
                error: 'batch-earlier-position-failed',
                message: 'An earlier write for this entity was refused',
              });
            }
            continue;
          }
          if (isRateItem(group[0])) {
            deferred ||= rateDecisions >= MAX_RATE_DECISIONS_PER_BATCH;
            rateDecisions += 1;
            if (deferred) {
              results.push({
                status: 503,
                error: 'rate-batch-deferred',
                message: 'The batch reached its rate decision budget; send this item again',
              });
              continue;
            }
          }
          const savepoint = plan.savepoint();
          try {
            const entries: BatchEventItemResult[] = [];
            let groupAdmitted = 0;
            for (const { event, occurredAt, stepCreatedAt, computeInstanceId } of group) {
              const before = plan.cursor;
              const itemParams: CreateEventParams = {
                resolveData: params?.resolveData,
                inBand: params?.inBand,
                expectedSeqInBand: params?.expectedSeqInBand,
                requestId: params?.requestId,
                occurredAt,
                stepCreatedAt,
                computeInstanceId,
              };
              const response = await batchPlan.run(plan, () =>
                inBand
                  ? inBandWrite.run({ runId, expected }, () => createImpl(runId, event, itemParams))
                  : createImpl(runId, event, itemParams),
              );
              if (!response.event) throw new EntityConflictError('Batch event did not append');
              if (plan.cursor > before) {
                groupAdmitted += 1;
                firstEvent ??= response.event;
              }
              entries.push({
                status: 200,
                event: response.event,
                step: response.step,
                run: response.run,
                wait: response.wait,
              });
            }
            results.push(...entries);
            admitted += groupAdmitted;
          } catch (error: unknown) {
            if (!(error instanceof Error)) throw error;
            const worldError = WorkflowWorldError.is(error) ? error : undefined;
            const status = worldError?.status ?? batchErrorStatus[error.name];
            if (status === undefined || status >= 500) throw error;
            await release(plan.rollback(savepoint));
            refused.add(key);
            const code =
              worldError?.code ?? (error.name === 'EntityConflictError' ? 'conflict' : error.name);
            for (const _ of group) results.push({ status, message: error.message, error: code });
          }
        }

        const fence = plan.fence;
        const advanceFence = fence !== undefined && admitted > 0;
        const operations = plan.finalize(
          advanceFence
            ? [
                {
                  operationType: BulkOperationType.Replace,
                  id: fence.doc.id as string,
                  ifMatch: fence.etag,
                  resourceBody: toResourceBody({
                    ...fence.doc,
                    seqInBand: fence.seqInBand + admitted,
                  }),
                },
              ]
            : [],
        );
        assertFitsOneBatch(operations, requests.length);
        if (operations.length > 0) await commitBatch(operations, runId);

        for (const receipt of plan.receipts) {
          await rateLedger.settle(receipt);
        }
        for (const step of plan.afterCommit) await step();
        const report =
          inBand && params?.eventCount !== undefined && firstEvent
            ? await reportSkippedSlots({ event: firstEvent }, params.eventCount, resolveData)
            : undefined;
        return {
          results,
          allocated: admitted,
          ...(report?.events !== undefined && { events: report.events, hasMore: report.hasMore }),
        };
      } catch (error: unknown) {
        await release(plan.receipts);
        const raced = isWrappedBatchError(error) || isPreconditionFailedError(error);
        if (!raced) throw error;
      }
    }
    throw new WorkflowWorldError(
      `Event slot contention on run "${runId}" exceeded ${MAX_SLOT_ATTEMPTS} attempts`,
      { status: 500 },
    );
  };

  return {
    experimental_snapshots: {
      save: saveSnapshot,
      load: loadSnapshot,
      delete: deleteSnapshot,
    },

    runs: {
      async get(runId: string, params?: GetWorkflowRunParams) {
        const run = await getRun(runId);
        return filterRunData(run, params?.resolveData);
      },

      async getMany(ids: readonly string[], params?: GetWorkflowRunParams) {
        const found = new Map<string, WorkflowRun | null>();
        const unique = [...new Set(ids)];
        for (let from = 0; from < unique.length; from += GET_MANY_CONCURRENCY) {
          await Promise.all(
            unique.slice(from, from + GET_MANY_CONCURRENCY).map(async (runId) => {
              try {
                found.set(runId, await getRun(runId));
              } catch (error) {
                if (!WorkflowRunNotFoundError.is(error)) throw error;
                found.set(runId, null);
              }
            }),
          );
        }
        return ids.map((runId) => {
          const run = found.get(runId);
          return run ? filterRunData(run, params?.resolveData) : null;
        });
      },

      async waitForTerminalStatus(id: string, params?: WaitForTerminalRunStatusParams) {
        const deadline = Date.now() + (params?.timeoutMs ?? 0);
        for (;;) {
          const run = await getRun(id);
          const remainingMs = deadline - Date.now();
          if (
            isTerminalWorkflowRunStatus(run.status) ||
            remainingMs <= 0 ||
            params?.signal?.aborted
          ) {
            return filterRunData(run, params?.resolveData);
          }
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(remainingMs, RUN_STATUS_POLL_INTERVAL_MS)),
          );
        }
      },

      async deleteDataMany(request: DeleteRunsDataRequest): Promise<DeleteRunsDataResult> {
        const { runIds } = DeleteRunsDataRequestSchema.parse(request);
        const results: DeleteRunDataResult[] = [];
        for (const runId of runIds) {
          try {
            results.push(await deleteRunData(runId));
          } catch (error: unknown) {
            console.error(`[world-azure] Failed to delete the data of run "${runId}":`, error);
            results.push({ runId, outcome: 'failed', code: 'internal_error', retryable: true });
          }
        }
        const count = (outcome: DeleteRunDataResult['outcome']) =>
          results.filter((result) => result.outcome === outcome).length;
        return {
          summary: {
            requested: runIds.length,
            deleted: count('deleted'),
            alreadyDeleted: count('already_deleted'),
            skipped: count('skipped'),
            notCreated: count('not_created'),
            notFound: count('not_found'),
            failed: count('failed'),
          },
          results,
        };
      },

      async list(
        params?: ListWorkflowRunsParams,
      ): Promise<PaginatedResponse<WorkflowRun | WorkflowRunWithoutData>> {
        const limit = params?.pagination?.limit ?? 20;
        const conditions: string[] = ['c.type = "run"'];
        const parameters: { name: string; value: string | number }[] = [];

        if (params?.workflowName) {
          conditions.push('c.workflowName = @workflowName');
          parameters.push({
            name: '@workflowName',
            value: params.workflowName,
          });
        }

        if (params?.status !== undefined) {
          const statuses = Array.isArray(params.status) ? params.status : [params.status];
          if (statuses.length === 0) {
            return { data: [], cursor: null, hasMore: false };
          }
          conditions.push(`c.status IN (${statuses.map((_, i) => `@status${i}`).join(', ')})`);
          statuses.forEach((status, i) => {
            parameters.push({ name: `@status${i}`, value: status });
          });
        }

        // Order and paginate by runId (monotonic ULID); createdAt has
        // millisecond precision, so cursor pagination on it can skip runs
        // sharing the boundary timestamp.
        if (params?.pagination?.cursor) {
          conditions.push('c.runId < @cursor');
          parameters.push({ name: '@cursor', value: params.pagination.cursor });
        }

        const querySpec: SqlQuerySpec = {
          query: `SELECT * FROM c WHERE ${conditions.join(' AND ')} ORDER BY c.runId DESC OFFSET 0 LIMIT @limit`,
          parameters: [...parameters, { name: '@limit', value: limit + 1 }],
        };

        // Cross-partition query for run listings
        const { resources } = await withCosmosRetry(() =>
          container.items.query(querySpec, { maxItemCount: limit + 1 }).fetchAll(),
        );

        const values = resources.slice(0, limit);
        const hasMore = resources.length > limit;

        return {
          data: values.map((doc: Record<string, unknown>) => {
            const run = deserializeRun(doc);
            return filterRunData(run, params?.resolveData);
          }),
          cursor:
            values.length > 0
              ? ((values[values.length - 1] as Record<string, unknown>).runId as string)
              : null,
          hasMore,
        };
      },

      // Merge attribute changes onto the run entity via an etag-guarded
      // replace, returning the post-merge snapshot.
      async experimentalSetAttributes(
        runId: string,
        changes: AttributeChange[],
        options?: { allowReservedAttributes?: boolean },
      ) {
        let lastError: unknown;
        for (let attempt = 0; attempt < MAX_TRANSITION_ATTEMPTS; attempt++) {
          const doc = await getRunDoc(runId);
          if (!doc) {
            throw new WorkflowRunNotFoundError(runId);
          }
          // Same newer-spec refusal as the event path: this world must not
          // mutate a run it cannot fully read.
          const runSpecVersion = doc.specVersion as number | undefined;
          if (runSpecVersion !== undefined && requiresNewerWorld(runSpecVersion)) {
            throw new RunNotSupportedError(runSpecVersion, SPEC_VERSION_CURRENT);
          }
          const existingAttributes = (doc.attributes ?? {}) as Record<string, string>;
          validateAttributeChanges(changes, {
            existingKeys: Object.keys(existingAttributes),
            allowReservedAttributes: options?.allowReservedAttributes === true,
          });
          const attributes = applyAttributeChanges(existingAttributes, changes);
          doc.attributes = attributes;
          doc.updatedAt = new Date().toISOString();
          try {
            await commitBatch(
              [
                {
                  operationType: BulkOperationType.Replace,
                  id: doc.id as string,
                  ...(typeof doc._etag === 'string' && { ifMatch: doc._etag }),
                  resourceBody: toResourceBody(doc),
                },
              ],
              runId,
            );
          } catch (error: unknown) {
            if (isWrappedBatchError(error) || isPreconditionFailedError(error)) {
              lastError = error;
              continue;
            }
            throw error;
          }
          return { attributes };
        }
        throw (
          lastError ??
          new WorkflowWorldError(`Concurrent update contention on run "${runId}"`, {
            status: 500,
          })
        );
      },
    } as Storage['runs'],

    resumePendingPurges,

    events: {
      create,
      createBatch,

      subscribe(
        runId: string,
        afterSlot: number,
        onEvent: (event: Event) => void,
        options?: EventsSubscribeOptions,
      ): () => void {
        const abort = new AbortController();
        let nextSlot = Math.max(afterSlot + 1, FIRST_EVENT_SLOT);
        const stop = () => abort.abort();
        const fail = (error: unknown) => {
          if (abort.signal.aborted) return;
          stop();
          options?.onError?.(error);
        };
        // A batch of docs is delivered in slot order; a gap or a failing
        // consumer ends the feed, and the runtime's own poll covers the rest.
        const deliver = (batch: Event[]) => {
          const events = [...batch].sort((a, b) =>
            a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0,
          );
          for (const event of events) {
            if (abort.signal.aborted) return;
            const slot = eventIdToSlot(event.eventId);
            if (slot === null || slot < nextSlot) continue;
            if (slot > nextSlot) {
              fail(new Error(`Event feed of ${runId} skipped slot ${nextSlot}`));
              return;
            }
            nextSlot = slot + 1;
            try {
              onEvent(event);
            } catch (error) {
              fail(error);
              return;
            }
          }
        };
        const pollMs = config.eventFeedPollIntervalMs ?? 250;
        void (async () => {
          try {
            // Pin the feed to now, then replay the tail: an event committed in
            // between shows up in both and is dropped by slot.
            const feed = container.items.getChangeFeedIterator<Record<string, unknown>>({
              changeFeedStartFrom: ChangeFeedStartFrom.Now(runId),
            });
            await feed.readNext();
            let cursor = afterSlot >= FIRST_EVENT_SLOT ? slotToEventId(afterSlot) : undefined;
            for (;;) {
              if (abort.signal.aborted) return;
              const page = await listEventsImpl({
                runId,
                resolveData: 'all',
                pagination: { limit: 100, sortOrder: 'asc', ...(cursor && { cursor }) },
              });
              deliver(page.data);
              if (!page.hasMore || !page.cursor) break;
              cursor = page.cursor;
            }
            while (!abort.signal.aborted) {
              const response = await feed.readNext();
              if (abort.signal.aborted) return;
              if (response.result && response.result.length > 0) {
                deliver(
                  response.result
                    .filter((doc) => doc.type === 'event' && typeof doc.eventId === 'string')
                    .map((doc) => deserializeEvent(doc)),
                );
              } else {
                await new Promise((resolve) => setTimeout(resolve, pollMs));
              }
            }
          } catch (error) {
            fail(error);
          }
        })();
        return stop;
      },

      async get(runId: string, eventId: string, params?: GetEventParams): Promise<Event> {
        const doc = await readRunPartitionDoc(runId, `event:${runId}:${eventId}`);
        if (!doc) {
          throw new WorkflowWorldError(`Event not found: ${eventId}`, {
            status: 404,
          });
        }

        return stripEventDataRefs(deserializeEvent(doc), params?.resolveData ?? 'all');
      },

      list: listEventsImpl,

      async listByCorrelationId(params: ListEventsByCorrelationIdParams) {
        const { correlationId, runId } = params;
        const resolveData = params?.resolveData ?? 'all';
        const limit = params?.pagination?.limit ?? 100;
        const sortOrder = params.pagination?.sortOrder || 'asc';
        const orderDir = sortOrder === 'asc' ? 'ASC' : 'DESC';

        // A correlation id is only unique within its run, so the lookup is
        // always run-scoped: the predicate rides the partition key (the
        // container is partitioned on /runId), which also makes the
        // (runId, eventId) pagination cursor unambiguous.
        const conditions: string[] = [
          'c.type = "event"',
          'c.runId = @runId',
          'c.correlationId = @correlationId',
        ];
        const parameters: { name: string; value: string | number }[] = [
          { name: '@runId', value: runId },
          { name: '@correlationId', value: correlationId },
        ];

        // Same cursor predicate events.list uses. Without it the cursor is
        // silently ignored and every page repeats the first one.
        if (params?.pagination?.cursor) {
          const op = sortOrder === 'asc' ? '>' : '<';
          conditions.push(`c.eventId ${op} @cursor`);
          parameters.push({ name: '@cursor', value: params.pagination.cursor });
        }

        const querySpec: SqlQuerySpec = {
          query: `SELECT * FROM c WHERE ${conditions.join(' AND ')} ORDER BY c.eventId ${orderDir} OFFSET 0 LIMIT @limit`,
          parameters: [...parameters, { name: '@limit', value: limit + 1 }],
        };

        const { resources } = await withCosmosRetry(() =>
          container.items
            .query(querySpec, { maxItemCount: limit + 1, partitionKey: runId })
            .fetchAll(),
        );

        const values = resources.slice(0, limit);
        const hasMore = resources.length > limit;

        return {
          data: values.map((doc: Record<string, unknown>) =>
            resolvePageEvent(deserializeEvent(doc), resolveData),
          ),
          cursor:
            values.length > 0
              ? ((values[values.length - 1] as Record<string, unknown>).eventId as string)
              : null,
          hasMore,
        };
      },
    },

    steps: {
      async get(runId: string, stepId: string, params?: GetStepParams) {
        const step = await getStep(runId, stepId);
        return filterData(step, params?.resolveData, ['input', 'output']);
      },

      async list(
        params: ListWorkflowRunStepsParams,
      ): Promise<PaginatedResponse<Step | StepWithoutData>> {
        const { runId } = params;
        const limit = params?.pagination?.limit ?? 20;

        const conditions: string[] = ['c.type = "step"', 'c.runId = @runId'];
        const parameters: { name: string; value: string | number }[] = [
          { name: '@runId', value: runId },
        ];

        // Order and paginate by stepId; createdAt has millisecond precision,
        // so cursor pagination on it can skip steps sharing the boundary
        // timestamp (matches the postgres reference).
        if (params?.pagination?.cursor) {
          conditions.push('c.stepId < @cursor');
          parameters.push({ name: '@cursor', value: params.pagination.cursor });
        }

        const querySpec: SqlQuerySpec = {
          query: `SELECT * FROM c WHERE ${conditions.join(' AND ')} ORDER BY c.stepId DESC OFFSET 0 LIMIT @limit`,
          parameters: [...parameters, { name: '@limit', value: limit + 1 }],
        };

        const { resources } = await withCosmosRetry(() =>
          container.items.query(querySpec, { partitionKey: runId }).fetchAll(),
        );

        const values = resources.slice(0, limit);
        const hasMore = resources.length > limit;

        return {
          data: values.map((doc: Record<string, unknown>) => {
            const step = deserializeStep(doc);
            return filterData(step, params?.resolveData, ['input', 'output']);
          }),
          cursor:
            values.length > 0
              ? ((values[values.length - 1] as Record<string, unknown>).stepId as string)
              : null,
          hasMore,
        };
      },
    } as Storage['steps'],

    hooks: {
      async get(hookId: string, params?: GetHookParams) {
        // Cross-partition query to find hook by hookId
        const querySpec: SqlQuerySpec = {
          query: 'SELECT * FROM c WHERE c.type = "hook" AND c.hookId = @hookId',
          parameters: [{ name: '@hookId', value: hookId }],
        };

        const { resources } = await withCosmosRetry(() =>
          container.items.query(querySpec).fetchAll(),
        );

        if (resources.length === 0 || !(await hookAvailable(resources[0]))) {
          throw new HookNotFoundError(hookId);
        }

        const hook = deserializeHook(resources[0]);
        const resolveData = params?.resolveData ?? 'all';
        return filterHookData(hook, resolveData);
      },

      async getByToken(token: string, params?: GetHookParams) {
        let resource = await readHookTokenDoc(token);
        if (resource?.transfer) {
          await completeTokenTransfer(resource);
          resource = await readHookTokenDoc(token);
        }

        if (!resource || !(await hookAvailable(resource))) {
          throw new HookNotFoundError(token);
        }

        const hook = deserializeHook(resource);
        const resolveData = params?.resolveData ?? 'all';
        return filterHookData(hook, resolveData);
      },

      async list(params: ListHooksParams): Promise<PaginatedResponse<Hook>> {
        if (!params.runId) {
          throw new WorkflowWorldError('runId is required for listing hooks', {
            status: 400,
          });
        }
        const runId = params.runId;
        const limit = params?.pagination?.limit ?? 100;
        const sortOrder = params?.pagination?.sortOrder ?? 'asc';
        const orderDir = sortOrder === 'asc' ? 'ASC' : 'DESC';

        const conditions: string[] = ['c.type = "hook"', 'c.runId = @runId'];
        const parameters: { name: string; value: string | number }[] = [
          { name: '@runId', value: runId },
        ];

        // Order and paginate by hookId; createdAt has millisecond precision,
        // so cursor pagination on it can skip hooks sharing the boundary
        // timestamp (matches the postgres reference).
        if (params?.pagination?.cursor) {
          const op = sortOrder === 'asc' ? '>' : '<';
          conditions.push(`c.hookId ${op} @cursor`);
          parameters.push({ name: '@cursor', value: params.pagination.cursor });
        }

        const querySpec: SqlQuerySpec = {
          query: `SELECT * FROM c WHERE ${conditions.join(' AND ')} ORDER BY c.hookId ${orderDir} OFFSET 0 LIMIT @limit`,
          parameters: [...parameters, { name: '@limit', value: limit + 1 }],
        };

        const { resources } = await withCosmosRetry(() =>
          container.items.query(querySpec, { partitionKey: runId }).fetchAll(),
        );

        const values = resources.slice(0, limit);
        const hasMore = resources.length > limit;
        const availability = await Promise.all(
          values.map((doc: Record<string, unknown>) => hookAvailable(doc)),
        );

        return {
          data: values
            .filter((_: unknown, i: number) => availability[i])
            .map((doc: Record<string, unknown>) =>
              filterHookData(deserializeHook(doc), params?.resolveData ?? 'all'),
            ),
          cursor:
            values.length > 0
              ? ((values[values.length - 1] as Record<string, unknown>).hookId as string)
              : null,
          hasMore,
        };
      },
    },
  };
}
