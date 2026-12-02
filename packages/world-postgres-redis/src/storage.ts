import { decideRateWrite } from './rate-limits.js';
import { capabilities } from './capabilities.js';
import {
  EntityConflictError,
  HookConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  InBandSupersededError,
  RunExpiredError,
  RunNotSupportedError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  CreateEventParams,
  BatchEventItemResult,
  BatchEventRequest,
  CreateEventRequest,
  Event,
  EventResult,
  EventListResponse,
  EventLogSnapshot,
  EventsResolveData,
  BulkCancelWorkflowRunResult,
  DeleteRunDataResult,
  GetWorkflowRunParams,
  Hook,
  ListEventsParams,
  ListHooksParams,
  ResolveData,
  RunCreatedEventRequest,
  Step,
  StepWithoutData,
  StartHook,
  Storage,
  Wait,
  WaitForTerminalRunStatusParams,
  WorkflowRun,
  WorkflowRunWithoutData,
} from '@workflow/world';
import {
  ATTRIBUTE_MAX_PER_RUN,
  BulkCancelWorkflowRunsRequestSchema,
  envNumber,
  AttributeValidationError,
  EVENT_ID_BODY_LENGTH,
  EVENT_ID_PREFIX,
  decodeSnapshotEnvelope,
  DeleteRunsDataRequestSchema,
  encodeSnapshotEnvelope,
  entityResolveData,
  mintedSpecVersion,
  purgesUserDataOnFinish,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  validateAttributeEventDataSize,
  EventSchema,
  CreateEventSchema,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  HookSchema,
  isChildEntityCreationEvent,
  isChildEntityCreationEventType,
  isHookEventRequiringExistence,
  isLegacySpecVersion,
  isStartHookId,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_RATE_LIMITS,
  IN_BAND_SEQ_AT_RUN_CREATION,
  START_HOOK_ADMISSION_REJECTED_CODE,
  START_HOOK_CANDIDATE_MAX_AGE_MS,
  StartHookSchema,
  startHookId,
  ulidToDate,
  slotToEventId,
  StepSchema,
  stripEventDataRefs,
  TERMINAL_STEP_STATUSES,
  TERMINAL_WORKFLOW_RUN_STATUSES,
  validateAttributeChanges,
  validateUlidTimestamp,
  WaitSchema,
  WorkflowRunSchema,
} from '@workflow/world';
import {
  and,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { monotonicFactory } from 'ulid';
import { type Drizzle, Schema } from './drizzle/index.js';
import type { SerializedContent } from './drizzle/schema.js';
import type { RunStatusWaiter } from './notify.js';
import { compact } from './util.js';

// A drizzle client or an open transaction on one; lets the slot-allocating
// event insert run inside entity-guarding transactions as well as standalone.
type Transaction = Parameters<Parameters<Drizzle['transaction']>[0]>[0];
type DrizzleOrTx = Drizzle | Transaction;

/** Per-run event ceiling reported on `run_started`. The runtime fails the run
 * with `MAX_EVENTS_EXCEEDED` once the replay log reaches it. */
const DEFAULT_MAX_EVENTS_PER_RUN = 25_000;

/** Only for legacy (pre-slot) runs; see {@link allocateEventId}. */
const legacyEventUlid = monotonicFactory();

// Each append reads the log after acquiring the slot marker lock.
const SLOT_INSERT_TRANSACTION = { isolationLevel: 'read committed' } as const;

export interface EventsStorageOptions {
  rateLimitScope?: string;
  /** Per-run event ceiling returned as `EventResult.maxEvents`. Defaults to
   * `WORKFLOW_MAX_EVENTS` when positive, else {@link DEFAULT_MAX_EVENTS_PER_RUN}. */
  maxEventsPerRun?: number;
}

function resolveMaxEventsPerRun(configured: number | undefined): number {
  if (configured !== undefined) {
    if (!Number.isInteger(configured) || configured <= 0) {
      throw new TypeError(
        `maxEventsPerRun must be a positive integer, received ${String(configured)}`,
      );
    }
    return configured;
  }
  // Env is an operator escape hatch, so it fails open to the default rather
  // than crashing a deployment over a malformed value.
  const raw = process.env.WORKFLOW_MAX_EVENTS;
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_EVENTS_PER_RUN;
}

/** The pg error behind a drizzle wrapper, or an empty shape if there is none. */
function pgErrorOf(err: unknown): { code?: string; constraint?: string; constraint_name?: string } {
  const direct = err as { code?: string };
  if (direct?.code) {
    return direct;
  }
  return ((err as { cause?: { code?: string } })?.cause ?? {}) as {
    code?: string;
    constraint?: string;
  };
}

function pgConstraintOf(err: unknown): string | undefined {
  const pgErr = pgErrorOf(err);
  return pgErr.constraint_name ?? pgErr.constraint;
}

/**
 * The position a slot-numbered insert takes: one above the highest the run
 * already holds, read inside the INSERT that takes it. Nothing hands out a
 * position ahead of the write that fills it, so a rolled-back writer leaves
 * the numbering untouched and the log stays dense.
 *
 * The subquery is an index-only read of the composite primary key's last row
 * for the run. Ordering is lexicographic, which equals positional order
 * because every body is zero-padded to a fixed width.
 *
 * The substring start is cast via sql.raw of a constant: an untyped parameter
 * would resolve `substring(text from $n)` to the regex overload, which
 * silently returns NULL and hands every writer the first slot.
 */
function nextSlotId(runId: string): SQL<string> {
  const bodyFrom = sql.raw(String(EVENT_ID_PREFIX.length + 1));
  const width = sql.raw(String(EVENT_ID_BODY_LENGTH));
  const noEvents = sql.raw(String(FIRST_EVENT_SLOT - 1));
  return sql<string>`${EVENT_ID_PREFIX} || lpad((coalesce((select cast(substring(prev.id from ${bodyFrom}) as bigint) from ${Schema.events} prev where prev.run_id = ${runId} order by prev.id desc limit 1), ${noEvents}) + 1)::text, ${width}, '0')`;
}

/**
 * The id an insert for `runId` should allocate with: a slot expression for a
 * slot-numbered run, a fresh ULID for one that predates slots. A row in
 * `workflow_event_slots` is the marker for the first case. A legacy run keeps
 * the original `wevt_` prefix: a mid-life change would sort every new event
 * before every old one, since `evnt_` < `wevt_`.
 */
async function allocateEventId(db: DrizzleOrTx, runId: string): Promise<string | SQL<string>> {
  const [row] = await db
    .select({ runId: Schema.eventSlots.runId })
    .from(Schema.eventSlots)
    .where(eq(Schema.eventSlots.runId, runId))
    .limit(1);
  return row ? nextSlotId(runId) : `wevt_${legacyEventUlid()}`;
}

interface EventInsertValues {
  runId: string;
  eventId: string | SQL<string>;
  eventType: Event['eventType'];
  correlationId?: string | null;
  resumeId?: string;
  resumePayloadDigest?: string;
  eventData?: unknown;
  occurredAt?: Date;
  createdAt?: Date;
  specVersion?: number;
}

interface InsertedEventRow {
  eventId: string;
  createdAt: Date;
  occurredAt: Date | null;
}

async function lockSlotMarker(db: DrizzleOrTx, runId: string): Promise<void> {
  const [marker] = await db
    .select({ runId: Schema.eventSlots.runId })
    .from(Schema.eventSlots)
    .where(eq(Schema.eventSlots.runId, runId))
    .for('update');
  if (!marker) throw new Error(`Missing event slot marker for run "${runId}"`);
}

// The marker serializes appends. The log determines the next slot.
async function insertEventRow(
  db: DrizzleOrTx,
  values: EventInsertValues,
): Promise<InsertedEventRow | undefined> {
  if (typeof values.eventId !== 'string') await lockSlotMarker(db, values.runId);
  const [row] = await db
    .insert(Schema.events)
    .values(values)
    .onConflictDoNothing({ target: [Schema.events.runId, Schema.events.eventId] })
    .returning({
      eventId: Schema.events.eventId,
      createdAt: Schema.events.createdAt,
      occurredAt: Schema.events.occurredAt,
    });
  if (!row && typeof values.eventId !== 'string') {
    throw new Error(`Event slot conflict after locking run "${values.runId}"`);
  }
  return row;
}

/**
 * Marks a run being created as slot-numbered and returns its first event id.
 * `DO NOTHING` on conflict because the arbitration that matters is the event
 * insert: two writers racing one run_created both take the first slot, and
 * the composite events primary key rejects the loser.
 */
async function openEventSlots(db: DrizzleOrTx, runId: string): Promise<string> {
  await db.insert(Schema.eventSlots).values({ runId }).onConflictDoNothing();
  return slotToEventId(FIRST_EVENT_SLOT);
}

/**
 * The report half of bump-and-report: the events sitting on the slots between
 * the one the writer asked for and the one its write landed on. Returns
 * `undefined` when there is nothing to report. The set can be short of the
 * span it covers when a concurrent lower-slot writer has not committed yet;
 * `hasMore` marks the report as a lower bound, and it is advisory either way.
 */
async function reportSkippedSlots(
  db: DrizzleOrTx,
  runId: string,
  committedEventId: string,
  askedFor: number,
  resolveData: EventsResolveData,
): Promise<{ events: Event[]; hasMore: boolean } | undefined> {
  // Deliberate divergence from world-local, which drops the report below
  // FIRST_EVENT_SLOT: eventCount 0 is a legitimate empty-log snapshot and
  // must still report the full skipped span. Negatives clamp to 0.
  const asked = Math.max(0, askedFor);
  const committedSlot = eventIdToSlot(committedEventId);
  if (committedSlot === null || committedSlot <= asked + 1) {
    return undefined;
  }
  const rows = await db
    .select()
    .from(Schema.events)
    .where(
      and(
        eq(Schema.events.runId, runId),
        gte(Schema.events.eventId, slotToEventId(asked + 1)),
        lt(Schema.events.eventId, committedEventId),
      ),
    )
    .orderBy(Schema.events.eventId);
  const events = await parseStoredEvents(db, rows, resolveData);
  return {
    events,
    hasMore: events.length < committedSlot - asked - 1,
  };
}

const nullPayload = sql`NULL`;

async function purgeRunData(drizzle: Drizzle, runId: string): Promise<DeleteRunDataResult> {
  return drizzle.transaction(async (tx): Promise<DeleteRunDataResult> => {
    const [run] = await tx
      .select({
        status: Schema.runs.status,
        expiredAt: Schema.runs.expiredAt,
      })
      .from(Schema.runs)
      .where(eq(Schema.runs.runId, runId))
      .for('update');
    if (!run) return { runId, outcome: 'not_found' };
    if (!isTerminalWorkflowRunStatus(run.status)) {
      return { runId, outcome: 'skipped', reason: 'run_not_terminal', status: run.status };
    }
    await tx
      .update(Schema.runs)
      .set({
        expiredAt: run.expiredAt ?? new Date(),
        input: nullPayload,
        inputJson: nullPayload,
        output: nullPayload,
        outputJson: nullPayload,
        error: nullPayload,
        errorJson: nullPayload,
        executionContext: nullPayload,
        executionContextJson: nullPayload,
        dynamicWorkflowCode: nullPayload,
        startHook: nullPayload,
      })
      .where(eq(Schema.runs.runId, runId));
    await tx
      .update(Schema.steps)
      .set({
        input: nullPayload,
        inputJson: nullPayload,
        output: nullPayload,
        outputJson: nullPayload,
        error: nullPayload,
        errorJson: nullPayload,
      })
      .where(eq(Schema.steps.runId, runId));
    await tx
      .update(Schema.events)
      .set({
        eventData: nullPayload,
        eventDataJson: nullPayload,
      })
      .where(eq(Schema.events.runId, runId));
    await tx
      .update(Schema.hooks)
      .set({
        metadata: nullPayload,
        metadataJson: nullPayload,
      })
      .where(eq(Schema.hooks.runId, runId));
    await tx
      .update(Schema.streams)
      .set({ chunkData: Buffer.alloc(0) })
      .where(eq(Schema.streams.runId, runId));
    await tx.delete(Schema.snapshots).where(eq(Schema.snapshots.runId, runId));
    await tx.delete(Schema.streamWriteLocks).where(eq(Schema.streamWriteLocks.runId, runId));
    await tx.delete(Schema.pendingPurges).where(eq(Schema.pendingPurges.runId, runId));
    return { runId, outcome: run.expiredAt ? 'already_deleted' : 'deleted' };
  }, SLOT_INSERT_TRANSACTION);
}

async function purgeFinishedRun(drizzle: Drizzle, runId: string) {
  try {
    await purgeRunData(drizzle, runId);
  } catch (error) {
    console.error(`Could not purge data for run "${runId}"`, error);
  }
}

export function startPurgeBackstop(drizzle: Drizzle): () => Promise<void> {
  let pending: Promise<void> | undefined;
  function tick() {
    if (pending) return;
    pending = (async () => {
      const jobs = await drizzle
        .select({ runId: Schema.pendingPurges.runId })
        .from(Schema.pendingPurges)
        .limit(100);
      for (const job of jobs) await purgeFinishedRun(drizzle, job.runId);
    })()
      .catch((error: unknown) => {
        console.error('Could not load pending Workflow data purges', error);
      })
      .finally(() => {
        pending = undefined;
      });
  }

  const timer = setInterval(tick, 30_000);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}

async function parseStoredEvents(
  drizzle: DrizzleOrTx,
  rows: (typeof Schema.events.$inferSelect)[],
  mode: EventsResolveData,
): Promise<Event[]> {
  const parsed = rows.map((row) =>
    EventSchema.safeParse(
      compact({
        ...row,
        eventData: row.eventData ?? row.eventDataJson,
      }),
    ),
  );
  const missing = rows.filter(
    (row, i) => !parsed[i]?.success && row.eventData == null && row.eventDataJson == null,
  );
  const expired =
    missing.length === 0
      ? []
      : await drizzle
          .select({ runId: Schema.runs.runId })
          .from(Schema.runs)
          .where(
            and(
              inArray(Schema.runs.runId, [...new Set(missing.map((row) => row.runId))]),
              isNotNull(Schema.runs.expiredAt),
            ),
          );
  const expiredIds = new Set(expired.map((row) => row.runId));
  return rows.map((row, i) => {
    const result = parsed[i]!;
    if (result.success) return resolveEventData(result.data, mode);
    if (row.eventData != null || row.eventDataJson != null || !expiredIds.has(row.runId))
      throw result.error;
    const {
      eventData: _payload,
      eventDataJson: _legacy,
      resumePayloadDigest: _digest,
      ...metadata
    } = row;
    // Event reads permit payload-free events once a run expires.
    return compact(metadata) as Event;
  });
}

/** Read the canonical delivery while holding the run row lock. */
async function readCommittedResume(
  tx: DrizzleOrTx,
  runId: string,
  hookId: string,
  resumeId: string,
  digest: string | undefined,
): Promise<Event | undefined> {
  const { events } = Schema;
  const [row] = await tx
    .select()
    .from(events)
    .where(and(eq(events.runId, runId), eq(events.resumeId, resumeId)))
    .limit(1);
  if (!row) return undefined;
  if (row.correlationId !== hookId) {
    throw new EntityConflictError(
      `hook_received resumeId "${resumeId}" already recorded for a different hook`,
    );
  }
  if (
    digest !== undefined &&
    row.resumePayloadDigest !== null &&
    row.resumePayloadDigest !== digest
  ) {
    throw new EntityConflictError(
      `hook_received resumeId "${resumeId}" already recorded with a different payload`,
    );
  }
  const [event] = await parseStoredEvents(tx, [row], 'all');
  return event;
}

function resolveEventData(event: Event, mode: EventsResolveData): Event {
  if (
    mode === 'skip-step-inputs' &&
    (event.eventType === 'step_created' || event.eventType === 'step_started') &&
    event.eventData
  ) {
    // The 5.4.1 helper accepts this mode in its types but treats it as 'all'.
    const { input: _input, ...eventData } = event.eventData;
    return { ...event, eventData } as Event;
  }
  const resolved = stripEventDataRefs(event, mode);
  if (
    mode === 'none' &&
    (resolved.eventType === 'run_created' || resolved.eventType === 'run_started') &&
    resolved.eventData?.dynamicWorkflowCode !== undefined
  ) {
    const { dynamicWorkflowCode: _code, ...eventData } = resolved.eventData;
    return { ...resolved, eventData } as Event;
  }
  return resolved;
}

type RunRow = typeof Schema.runs.$inferSelect;
type StepRow = typeof Schema.steps.$inferSelect;
type HookRow = typeof Schema.hooks.$inferSelect;
type WaitRow = typeof Schema.waits.$inferSelect;

function rowToRun(value: RunRow, resolveData: ResolveData = 'all'): WorkflowRun {
  // Widened copy: CBOR columns fall back to the deprecated JSON columns for
  // rows written before the CBOR migration.
  const raw: Record<string, unknown> = { ...value };
  raw.output ||= value.outputJson;
  raw.input ||= value.inputJson;
  raw.executionContext ||= value.executionContextJson;
  if (resolveData === 'none') {
    delete raw.input;
    delete raw.output;
    delete raw.dynamicWorkflowCode;
  }
  return WorkflowRunSchema.parse(compact(raw));
}

function rowToStep(value: StepRow): Step {
  const raw: Record<string, unknown> = { ...value };
  raw.output ||= value.outputJson;
  raw.input ||= value.inputJson;
  return StepSchema.parse(compact(raw));
}

function rowToHook(value: HookRow): Hook {
  const raw: Record<string, unknown> = { ...value };
  raw.metadata ||= value.metadataJson;
  return HookSchema.parse(compact(raw));
}

function rowToWait(value: WaitRow): Wait {
  return WaitSchema.parse(compact(value));
}

const RUN_STATUS_POLL_INTERVAL_MS = 1_000;

/**
 * Backstop re-read interval for a terminal-status wait, in ms. Override with
 * `WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS`. The NOTIFY wake is what
 * makes the wait fast; this only bounds how long a lost notification can go
 * unnoticed.
 */
function getRunStatusPollIntervalMs(): number {
  return envNumber('WORKFLOW_POSTGRES_RUN_STATUS_POLL_INTERVAL_MS', RUN_STATUS_POLL_INTERVAL_MS, {
    integer: true,
    min: 1,
  });
}

export function createSnapshotsStorage(
  drizzle: Drizzle,
): NonNullable<Storage['experimental_snapshots']> {
  const { runs, snapshots } = Schema;
  return {
    async save(runId, data, metadata) {
      const envelope = Buffer.from(encodeSnapshotEnvelope(metadata, data));
      await drizzle.transaction(async (tx) => {
        const [run] = await tx
          .select({ status: runs.status })
          .from(runs)
          .where(eq(runs.runId, runId))
          .for('share');
        if (!run) throw new WorkflowRunNotFoundError(runId);
        if (isTerminalWorkflowRunStatus(run.status)) return;
        await tx
          .insert(snapshots)
          .values({ runId, data: envelope })
          .onConflictDoUpdate({ target: snapshots.runId, set: { data: envelope } });
      }, SLOT_INSERT_TRANSACTION);
    },
    async load(runId) {
      const [snapshot] = await drizzle
        .select({ data: snapshots.data })
        .from(snapshots)
        .where(eq(snapshots.runId, runId));
      if (!snapshot) return null;
      const { buffer, byteOffset, byteLength } = snapshot.data;
      return decodeSnapshotEnvelope(new Uint8Array(buffer, byteOffset, byteLength));
    },
    async delete(runId) {
      await drizzle.delete(snapshots).where(eq(snapshots.runId, runId));
    },
  };
}

export function createRunsStorage(
  drizzle: Drizzle,
  /** LISTEN-backed wake for `waitForTerminalStatus`. Omit it and the wait
   * still works, purely on its backstop re-read. */
  runStatusWaiter?: RunStatusWaiter,
): Storage['runs'] {
  const { runs } = Schema;
  const get = drizzle
    .select()
    .from(runs)
    .where(eq(runs.runId, sql.placeholder('id')))
    .limit(1)
    .prepare('workflow_runs_get');

  const getRun = (async (id, params) => {
    const [value] = await get.execute({ id });
    if (!value) {
      throw new WorkflowRunNotFoundError(id);
    }
    const parsed = rowToRun(value);
    const resolveData = params?.resolveData ?? 'all';
    return filterRunData(parsed, resolveData);
  }) as Storage['runs']['get'];

  return {
    get: getRun,
    /**
     * Long poll for a terminal run status. Reads the run, and while it is
     * non-terminal parks on the run-update NOTIFY (bounded by the backstop
     * re-read interval) before reading again. Returns the latest snapshot
     * once `timeoutMs` is up, whatever its status, and propagates
     * WorkflowRunNotFoundError exactly as `get` does.
     */
    waitForTerminalStatus: (async (id: string, params?: WaitForTerminalRunStatusParams) => {
      const deadline = Date.now() + (params?.timeoutMs ?? 0);
      while (true) {
        const run = await getRun(id, params);
        if (isTerminalWorkflowRunStatus(run.status)) return run;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0 || params?.signal?.aborted) return run;
        const waitMs = Math.min(remainingMs, getRunStatusPollIntervalMs());
        if (runStatusWaiter) {
          await runStatusWaiter.wait(id, waitMs, params?.signal);
        } else {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
      }
    }) as NonNullable<Storage['runs']['waitForTerminalStatus']>,
    getMany: (async (ids: readonly string[], params?: GetWorkflowRunParams) => {
      const uniqueIds = [...new Set(ids)];
      if (uniqueIds.length === 0) {
        return [];
      }
      const values = await drizzle.select().from(runs).where(inArray(runs.runId, uniqueIds));
      const resolveData = params?.resolveData ?? 'all';
      const runsById = new Map(
        values.map((value) => {
          const parsed = rowToRun(value);
          return [parsed.runId, filterRunData(parsed, resolveData)];
        }),
      );
      return ids.map((id) => runsById.get(id) ?? null);
    }) as NonNullable<Storage['runs']['getMany']>,
    list: (async (params) => {
      const limit = params?.pagination?.limit ?? 20;
      const fromCursor = params?.pagination?.cursor;

      const all = await drizzle
        .select()
        .from(runs)
        .where(
          and(
            map(fromCursor, (c) => lt(runs.runId, c)),
            map(params?.workflowName, (wf) => eq(runs.workflowName, wf)),
            map(params?.status, (status) =>
              inArray(runs.status, Array.isArray(status) ? status : [status]),
            ),
          ),
        )
        .orderBy(desc(runs.runId))
        .limit(limit + 1);
      const values = all.slice(0, limit);
      const hasMore = all.length > limit;

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => filterRunData(rowToRun(v), resolveData)),
        hasMore,
        cursor: values.at(-1)?.runId ?? null,
      };
    }) as Storage['runs']['list'],
    async cancelMany(request) {
      const { runIds, cancelReason } = BulkCancelWorkflowRunsRequestSchema.parse(request);
      const events = createEventsStorage(drizzle);
      const summary = {
        requested: runIds.length,
        cancelled: 0,
        alreadyCancelled: 0,
        notCancellable: 0,
        notFound: 0,
        failed: 0,
      };

      async function cancel(runId: string): Promise<BulkCancelWorkflowRunResult> {
        try {
          try {
            const result = await events.create(
              runId,
              {
                eventType: 'run_cancelled',
                ...(cancelReason === undefined ? {} : { eventData: { cancelReason } }),
              },
              { resolveData: 'none' },
            );
            if (result.event) return { runId, outcome: 'cancelled' };
          } catch (error) {
            if (!EntityConflictError.is(error) && !RunExpiredError.is(error)) throw error;
          }
          const { status } = await getRun(runId, { resolveData: 'none' });
          if (status === 'cancelled') return { runId, outcome: 'already_cancelled' };
          if (isTerminalWorkflowRunStatus(status))
            return { runId, outcome: 'not_cancellable', status };
          return { runId, outcome: 'failed', code: 'run_not_cancelled', retryable: true };
        } catch (error: unknown) {
          if (WorkflowRunNotFoundError.is(error)) return { runId, outcome: 'not_found' };
          if (WorkflowWorldError.is(error) && error.status !== undefined) {
            return {
              runId,
              outcome: 'failed',
              code: error.code ?? 'cancel_failed',
              retryable: error.status >= 500 || error.status === 429,
            };
          }
          return { runId, outcome: 'failed', code: 'cancel_failed', retryable: true };
        }
      }

      const results: BulkCancelWorkflowRunResult[] = [];
      for (const runId of runIds) {
        const result = await cancel(runId);
        results.push(result);
        switch (result.outcome) {
          case 'cancelled':
            summary.cancelled++;
            break;
          case 'already_cancelled':
            summary.alreadyCancelled++;
            break;
          case 'not_cancellable':
            summary.notCancellable++;
            break;
          case 'not_found':
            summary.notFound++;
            break;
          case 'failed':
            summary.failed++;
            break;
        }
      }
      return { summary, results };
    },
    async deleteDataMany(request) {
      const { runIds } = DeleteRunsDataRequestSchema.parse(request);
      const results: DeleteRunDataResult[] = [];
      for (const runId of runIds) {
        try {
          results.push(await purgeRunData(drizzle, runId));
        } catch (error) {
          console.error(`Could not purge data for run "${runId}"`, error);
          results.push({ runId, outcome: 'failed', code: 'internal_error', retryable: true });
        }
      }
      const count = (outcome: DeleteRunDataResult['outcome']) =>
        results.filter((result) => result.outcome === outcome).length;
      return {
        results,
        summary: {
          requested: runIds.length,
          deleted: count('deleted'),
          alreadyDeleted: count('already_deleted'),
          skipped: count('skipped'),
          notCreated: 0,
          notFound: count('not_found'),
          failed: count('failed'),
        },
      };
    },
    experimentalSetAttributes: async (runId, changes, options) => {
      // The read exists so the validator can produce a precise error (cap,
      // duplicate keys, reserved prefix). The authoritative cap enforcement
      // is the guarded UPDATE below, so the read-update race cannot push the
      // row past the per-run cap.
      const [existing] = await drizzle
        .select({ attributes: runs.attributes, specVersion: runs.specVersion })
        .from(runs)
        .where(eq(runs.runId, runId))
        .limit(1);
      if (!existing) {
        throw new WorkflowRunNotFoundError(runId);
      }
      // Same newer-spec refusal as the event path: a run stamped beyond this
      // world's spec must not be mutated by an older build.
      if (
        typeof existing.specVersion === 'number' &&
        existing.specVersion > SPEC_VERSION_SINGLE_ORCHESTRATOR
      ) {
        throw new RunNotSupportedError(existing.specVersion, SPEC_VERSION_SINGLE_ORCHESTRATOR);
      }
      validateAttributeChanges(changes, {
        existingKeys: Object.keys(existing.attributes ?? {}),
        allowReservedAttributes: options?.allowReservedAttributes,
      });
      const expr = attributeMergeExpr(changes);
      const [updated] = await drizzle
        .update(runs)
        .set({ attributes: expr, updatedAt: new Date() })
        .where(
          and(
            eq(runs.runId, runId),
            sql`(SELECT COUNT(*) FROM jsonb_object_keys(${expr})) <= ${ATTRIBUTE_MAX_PER_RUN}`,
          ),
        )
        .returning({ attributes: runs.attributes });
      if (!updated) {
        const [stillExists] = await drizzle
          .select({ runId: runs.runId })
          .from(runs)
          .where(eq(runs.runId, runId))
          .limit(1);
        if (!stillExists) {
          throw new WorkflowRunNotFoundError(runId);
        }
        throw new AttributeValidationError(
          `Run attribute count would exceed limit ${ATTRIBUTE_MAX_PER_RUN} after concurrent write`,
        );
      }
      return { attributes: updated.attributes ?? {} };
    },
  };
}

/** Folds attribute changes into one SQL expression: sets nest `jsonb_set`
 * calls, removes chain the jsonb `-` delete operator. */
function attributeMergeExpr(changes: { key: string; value: string | null }[]): SQL {
  let expr = sql`COALESCE(${Schema.runs.attributes}, '{}'::jsonb)`;
  for (const { key, value } of changes) {
    if (value === null) {
      expr = sql`${expr} - ${key}`;
    } else {
      expr = sql`jsonb_set(${expr}, ARRAY[${key}]::text[], to_jsonb(${value}::text), true)`;
    }
  }
  return expr;
}

function map<T, R>(obj: T | null | undefined, fn: (v: T) => R): undefined | R {
  return obj ? fn(obj) : undefined;
}

/**
 * Handle events for legacy runs (pre-event-sourcing, specVersion < 2), which
 * are ULID-numbered by definition and keep that scheme:
 * - run_cancelled: skip event storage, directly update the run
 * - wait_completed / hook_received: store event only (no entity mutation)
 * - other events: not supported
 */
async function handleLegacyEvent(
  drizzle: DrizzleOrTx,
  runId: string,
  eventId: string,
  data: CreateEventRequest,
  params: CreateEventParams | undefined,
): Promise<EventResult> {
  const resolveData = params?.resolveData ?? 'all';
  switch (data.eventType) {
    case 'run_cancelled': {
      const now = new Date();
      await drizzle
        .update(Schema.runs)
        .set({ status: 'cancelled', completedAt: now, updatedAt: now })
        .where(eq(Schema.runs.runId, runId));
      await Promise.all([
        drizzle.delete(Schema.hooks).where(eq(Schema.hooks.runId, runId)),
        drizzle.delete(Schema.waits).where(eq(Schema.waits.runId, runId)),
      ]);
      const [updatedRun] = await drizzle
        .select()
        .from(Schema.runs)
        .where(eq(Schema.runs.runId, runId))
        .limit(1);
      // Legacy behavior skips event storage and returns without an event.
      return {
        run: updatedRun ? rowToRun(updatedRun, entityResolveData(resolveData)) : undefined,
      };
    }
    case 'wait_completed':
    case 'hook_received': {
      return drizzle.transaction(async (tx) => {
        const [runRow] = await tx
          .select({ status: Schema.runs.status })
          .from(Schema.runs)
          .where(eq(Schema.runs.runId, runId))
          .limit(1)
          .for('update');
        if (!runRow) throw new WorkflowRunNotFoundError(runId);
        const resumeId = data.eventType === 'hook_received' ? params?.resumeId : undefined;
        if (resumeId !== undefined) {
          const committed = await readCommittedResume(
            tx,
            runId,
            data.correlationId,
            resumeId,
            params?.resumePayloadDigest,
          );
          if (committed) return { event: resolveEventData(committed, resolveData) };
        }
        if (isTerminalWorkflowRunStatus(runRow.status)) {
          if (data.eventType === 'wait_completed') {
            throw new EntityConflictError(
              `Cannot complete wait "${data.correlationId}" on run in terminal state "${runRow.status}"`,
            );
          }
          throw new RunExpiredError(
            `Workflow run "${runId}" is already in terminal state "${runRow.status}"`,
          );
        }
        const inserted = await insertEventRow(tx, {
          runId,
          eventId,
          correlationId: data.correlationId,
          eventType: data.eventType,
          eventData: 'eventData' in data ? data.eventData : undefined,
          resumeId,
          resumePayloadDigest: resumeId !== undefined ? params?.resumePayloadDigest : undefined,
          specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
        });
        if (!inserted) throw new EntityConflictError(`Event ${eventId} could not be created`);
        const event = EventSchema.parse({
          ...data,
          ...compact(inserted),
          runId,
          eventId,
          ...(resumeId !== undefined && {
            resumeId,
            specVersion: SPEC_VERSION_SINGLE_ORCHESTRATOR,
          }),
        });
        return { event: resolveEventData(event, resolveData) };
      }, SLOT_INSERT_TRANSACTION);
    }
    default:
      throw new WorkflowWorldError(
        `Event type "${data.eventType}" is not supported for legacy workflow runs`,
        { status: 400 },
      );
  }
}

async function lockHookToken(tx: DrizzleOrTx, token: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${token}, 0))`);
}

type StartHookAdmission =
  | { decision: 'accepted' }
  | { decision: 'replayed' }
  | { decision: 'rejected'; conflictingRunId: string };

async function admitStartHook(
  tx: DrizzleOrTx,
  runId: string,
  request: StartHook,
  specVersion: number,
): Promise<StartHookAdmission> {
  const { startHookAdmissions: admissions, hooks, runs } = Schema;
  await tx
    .insert(admissions)
    .values({ runId, token: request.token, decision: 'pending' })
    .onConflictDoNothing({ target: admissions.runId });
  const [record] = await tx
    .select()
    .from(admissions)
    .where(eq(admissions.runId, runId))
    .for('update');
  if (!record) throw new Error(`Missing start Hook admission for run "${runId}"`);
  if (record.token !== request.token) {
    throw new WorkflowWorldError('Candidate was already decided for a different token', {
      status: 400,
      code: START_HOOK_ADMISSION_REJECTED_CODE,
      reason: 'token_mismatch',
    });
  }
  if (record.decision === 'rejected') {
    if (!record.conflictingRunId) throw new Error(`Missing conflicting owner for run "${runId}"`);
    return { decision: 'rejected', conflictingRunId: record.conflictingRunId };
  }
  if (record.decision === 'accepted') return { decision: 'replayed' };

  const oldDecisions = await tx
    .select({ runId: admissions.runId })
    .from(admissions)
    .where(
      lt(admissions.createdAt, new Date(Date.now() - START_HOOK_CANDIDATE_MAX_AGE_MS - 3_600_000)),
    )
    .limit(100)
    .for('update', { skipLocked: true });
  if (oldDecisions.length) {
    await tx.delete(admissions).where(
      inArray(
        admissions.runId,
        oldDecisions.map((row) => row.runId),
      ),
    );
  }

  await lockHookToken(tx, request.token);
  const [run] = await tx.select({ runId: runs.runId }).from(runs).where(eq(runs.runId, runId));
  if (run) {
    throw new WorkflowWorldError('Candidate already exists without a start Hook admission', {
      status: 400,
      code: START_HOOK_ADMISSION_REJECTED_CODE,
      reason: 'ordinary_run',
    });
  }

  const ownerIsTerminal = tx
    .select({ id: runs.runId })
    .from(runs)
    .where(and(eq(runs.runId, hooks.runId), inArray(runs.status, TERMINAL_WORKFLOW_RUN_STATUSES)));
  const [owner] = await tx
    .select({ runId: hooks.runId })
    .from(hooks)
    .where(
      and(
        eq(hooks.token, request.token),
        or(gt(hooks.tokenRetentionUntil, sql`clock_timestamp()`), notExists(ownerIsTerminal)),
      ),
    )
    .orderBy(hooks.createdAt, hooks.hookId)
    .limit(1);
  if (owner) {
    await tx
      .update(admissions)
      .set({
        decision: 'rejected',
        conflictingRunId: owner.runId,
      })
      .where(eq(admissions.runId, runId));
    return { decision: 'rejected', conflictingRunId: owner.runId };
  }
  await tx
    .delete(hooks)
    .where(
      and(
        eq(hooks.token, request.token),
        exists(ownerIsTerminal),
        or(
          isNull(hooks.tokenRetentionUntil),
          lte(hooks.tokenRetentionUntil, sql`clock_timestamp()`),
        ),
      ),
    );
  await tx.insert(hooks).values({
    hookId: startHookId(runId),
    runId,
    token: request.token,
    metadata: request.metadata,
    tokenRetentionUntil: request.tokenRetentionUntil,
    specVersion,
    ownerId: '',
    projectId: '',
    environment: '',
    isWebhook: false,
    isSystem: false,
  });
  await tx.update(admissions).set({ decision: 'accepted' }).where(eq(admissions.runId, runId));
  return { decision: 'accepted' };
}

export function createEventsStorage(
  drizzle: Drizzle,
  options: EventsStorageOptions = {},
): Storage['events'] {
  const hookRetentionLimitMs =
    envNumber('WORKFLOW_POSTGRES_HOOK_RETENTION_LIMIT_DAYS', 30) * 86_400_000;
  const ulid = monotonicFactory();
  const events = Schema.events;
  const maxEvents = resolveMaxEventsPerRun(options.maxEventsPerRun);

  const terminalStepStatuses = [...TERMINAL_STEP_STATUSES];
  const hookRetentionEnded = or(
    isNull(Schema.hooks.tokenRetentionUntil),
    lte(Schema.hooks.tokenRetentionUntil, sql`NOW()`),
  );

  async function fetchRun(
    db: DrizzleOrTx,
    runId: string,
    resolveData: ResolveData = 'all',
  ): Promise<WorkflowRun | undefined> {
    const [value] = await db
      .select()
      .from(Schema.runs)
      .where(eq(Schema.runs.runId, runId))
      .limit(1);
    if (!value) return undefined;
    return rowToRun(value, resolveData);
  }

  async function fetchStep(
    db: DrizzleOrTx,
    runId: string,
    stepId: string,
    resolveData: ResolveData = 'all',
  ): Promise<Step | undefined> {
    const [value] = await db
      .select()
      .from(Schema.steps)
      .where(and(eq(Schema.steps.runId, runId), eq(Schema.steps.stepId, stepId)))
      .limit(1);
    if (!value) return undefined;
    return filterStepData(rowToStep(value), resolveData);
  }

  /** Root-level event append: opens its own READ COMMITTED transaction so the
   * allocation loop and its read-back share one pinned connection. */
  const createInternal = async (
    runId: string | null,
    data: RunCreatedEventRequest | CreateEventRequest,
    params?: CreateEventParams,
    fence?: { tx: Transaction; allocated: number; purge: boolean },
  ): Promise<EventResult> => {
    // The id this call's event took, known only once its insert committed:
    // on a slot-numbered run the position is chosen inside the INSERT.
    const db = fence?.tx ?? drizzle;
    const transact = <T>(write: (tx: Transaction) => Promise<T>) =>
      fence ? write(fence.tx) : drizzle.transaction(write, SLOT_INSERT_TRANSACTION);

    let eventId: string | undefined;

    // For run_created events, generate runId server-side if null or empty
    let effectiveRunId: string;
    if (data.eventType === 'run_created' && (!runId || runId === '')) {
      effectiveRunId = `wrun_${ulid()}`;
    } else if (!runId) {
      throw new Error('runId is required for non-run_created events');
    } else {
      effectiveRunId = runId;
    }

    async function append(tx: DrizzleOrTx, row: EventInsertValues) {
      const forThisRun = fence && row.runId === effectiveRunId;
      const inserted = await insertEventRow(tx, {
        ...row,
        createdAt: forThisRun ? params?.occurredAt : undefined,
      });
      if (inserted && forThisRun) fence.allocated++;
      return inserted;
    }

    function appendEvent(values: EventInsertValues) {
      return transact((tx) => append(tx, values));
    }

    // Lazy: a legacy run mints a ULID, a slot run gets the slot expression.
    const getEventId = async (conn: DrizzleOrTx = db): Promise<string | SQL<string>> =>
      eventId ?? (await allocateEventId(conn, effectiveRunId));

    // specVersion is always sent by the runtime; the fallback is the same
    // minted value the world declares, so an env-pinned world (see
    // WORKFLOW_SEALED_LOG) never stamps a run above what it advertises.
    let effectiveSpecVersion: number =
      data.specVersion ?? mintedSpecVersion(process.env, capabilities);
    if (effectiveSpecVersion > SPEC_VERSION_RATE_LIMITS) {
      throw new RunNotSupportedError(effectiveSpecVersion, SPEC_VERSION_RATE_LIMITS);
    }
    if (
      (data.eventType === 'run_created' || data.eventType === 'run_started') &&
      data.eventData?.dynamicWorkflowCodeRef !== undefined
    ) {
      throw new WorkflowWorldError('This World cannot resolve external workflow code', {
        status: 400,
      });
    }
    const resolveData = params?.resolveData ?? 'all';
    const now = new Date();

    if (
      data.eventType === 'hook_created' &&
      data.correlationId &&
      isStartHookId(effectiveRunId, data.correlationId)
    ) {
      throw new WorkflowWorldError('The start Hook id is reserved', { status: 400 });
    }
    let admittedHook: StartHook | undefined;
    if (data.eventType === 'run_created' || data.eventType === 'run_started') {
      const request = data.eventData?.startHook;
      if (request !== undefined) {
        const parsed = StartHookSchema.safeParse(request);
        if (
          !parsed.success ||
          !parsed.data.token ||
          (parsed.data.tokenRetentionUntil?.getTime() ?? 0) > Date.now() + hookRetentionLimitMs
        ) {
          throw new WorkflowWorldError('Invalid start Hook or retention beyond the limit', {
            status: 400,
            code: START_HOOK_ADMISSION_REJECTED_CODE,
            reason: 'invalid',
          });
        }
        const candidateTime = ulidToDate(effectiveRunId.replace(/^wrun_/, ''));
        const candidateExpired =
          candidateTime && Date.now() - candidateTime.getTime() > START_HOOK_CANDIDATE_MAX_AGE_MS;
        if (
          candidateExpired &&
          (data.eventType === 'run_created' || !(await fetchRun(db, effectiveRunId, 'none')))
        ) {
          throw new WorkflowWorldError('Start Hook candidate is too old', {
            status: 400,
            code: START_HOOK_ADMISSION_REJECTED_CODE,
            reason: 'expired',
          });
        }
        admittedHook = parsed.data;
        if (data.eventType === 'run_started' && (candidateExpired || fence)) {
          const admitted = await fetchRun(db, effectiveRunId);
          if (admitted?.startHook?.token !== parsed.data.token) {
            throw new WorkflowWorldError('No matching start Hook admission', {
              status: 400,
              code: START_HOOK_ADMISSION_REJECTED_CODE,
              reason: candidateExpired ? 'expired' : 'token_mismatch',
            });
          }
        }
        if (data.eventType === 'run_started' && !candidateExpired && !fence) {
          const input = data.eventData;
          if (!input?.deploymentId || !input.workflowName || input.input === undefined) {
            throw new WorkflowWorldError('Start Hook admission requires complete run input', {
              status: 400,
              code: START_HOOK_ADMISSION_REJECTED_CODE,
              reason: 'invalid',
            });
          }
          await create(effectiveRunId, {
            eventType: 'run_created',
            specVersion: effectiveSpecVersion,
            eventData: {
              ...input,
              deploymentId: input.deploymentId,
              workflowName: input.workflowName,
              input: input.input,
            },
          });
        }
      }
    }

    if (data.eventType === 'run_created' && runId && runId !== '') {
      const validationError = validateUlidTimestamp(effectiveRunId, 'wrun_');
      if (validationError) {
        throw new WorkflowWorldError(validationError);
      }
    }

    let run: WorkflowRun | undefined;
    let step: Step | undefined;
    let hook: Hook | undefined;
    let wait: Wait | undefined;
    // Lazy step start: true when this step_started atomically created the
    // step. Surfaced as EventResult.stepCreated, the runtime's exactly-once
    // inline-ownership signal.
    let stepCreatedLazily = false;

    // ============================================================
    // VALIDATION: Terminal state and event ordering checks
    // ============================================================

    const [currentRun] =
      data.eventType === 'run_created'
        ? []
        : await db
            .select({
              status: Schema.runs.status,
              specVersion: Schema.runs.specVersion,
              attributes: Schema.runs.attributes,
              expiredAt: Schema.runs.expiredAt,
            })
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, effectiveRunId))
            .limit(1);

    // ============================================================
    // VERSION COMPATIBILITY
    // ============================================================
    const rateRequest = data.eventType === 'rate_created' || data.eventType === 'rate_acquired';
    if (
      rateRequest &&
      (!params?.inBand || !fence || (currentRun?.specVersion ?? 0) < SPEC_VERSION_RATE_LIMITS)
    ) {
      throw new WorkflowWorldError('Rate events require an in-band write on a spec 10 run', {
        status: 400,
      });
    }
    if (currentRun) {
      const runSpecVersion = currentRun.specVersion;
      if (runSpecVersion !== null && runSpecVersion > SPEC_VERSION_RATE_LIMITS) {
        throw new RunNotSupportedError(runSpecVersion, SPEC_VERSION_RATE_LIMITS);
      }
      if (isLegacySpecVersion(currentRun.specVersion ?? undefined)) {
        return handleLegacyEvent(
          db,
          effectiveRunId,
          `wevt_${legacyEventUlid()}`,
          data as CreateEventRequest,
          params,
        );
      }
    }

    if (!currentRun && data.eventType === 'attr_set') {
      throw new WorkflowRunNotFoundError(effectiveRunId);
    }

    // Lazy step start: a step_started carrying step-creation data may arrive
    // with no prior step_created; it creates the step on the fly.
    if (data.specVersion === undefined && currentRun?.specVersion != null) {
      effectiveSpecVersion = currentRun.specVersion;
    }
    const runSpecVersion = currentRun?.specVersion ?? effectiveSpecVersion;
    if (
      data.eventType === 'wait_completed' &&
      runSpecVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR &&
      params?.inBand !== true
    ) {
      throw new WorkflowWorldError('Only the run orchestrator can complete this wait', {
        status: 409,
        code: 'wait-completion-in-band-only',
      });
    }

    const createsChildEntity = isChildEntityCreationEvent(data);
    const lazyStepStart = createsChildEntity && data.eventType === 'step_started';
    const creationOnStart = lazyStepStart && runSpecVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR;

    // Run terminal state validation
    if (currentRun && isTerminalWorkflowRunStatus(currentRun.status)) {
      if (
        isTerminalRunEventType(data.eventType) &&
        purgesUserDataOnFinish(currentRun.attributes) &&
        !currentRun.expiredAt
      ) {
        if (fence) fence.purge = true;
        else await purgeFinishedRun(drizzle, effectiveRunId);
      }
      if (data.eventType === 'run_cancelled' && currentRun.status === 'cancelled') {
        return { run: await fetchRun(db, effectiveRunId, entityResolveData(resolveData)) };
      }

      // For run_started on terminal runs, RunExpiredError tells the runtime
      // to exit without retrying.
      if (data.eventType === 'run_started' || data.eventType === 'step_started') {
        throw new RunExpiredError(
          `Workflow run "${effectiveRunId}" is already in terminal state "${currentRun.status}"`,
        );
      }
      if (isTerminalRunEventType(data.eventType)) {
        throw new EntityConflictError(
          `Cannot transition run from terminal state "${currentRun.status}"`,
        );
      }
      // Creating new entities on terminal runs is not allowed. A lazy
      // step_started creates a step, so it is rejected here too; a bare
      // step_started falls through to the step-validation block below.
      if (createsChildEntity) {
        throw new EntityConflictError(
          `Cannot create new entities on run in terminal state "${currentRun.status}"`,
        );
      }
      if (data.eventType === 'attr_set') {
        throw new EntityConflictError(
          `Cannot set attributes on run in terminal state "${currentRun.status}"`,
        );
      }
    }

    // Step-related event validation (ordering and terminal state)
    let validatedStep: {
      status: string;
      startedAt: Date | null;
      retryAfter: Date | null;
    } | null = null;
    const stepEventsNeedingValidation = ['step_started', 'step_retrying'];
    if (stepEventsNeedingValidation.includes(data.eventType) && data.correlationId) {
      const [existingStep] = await db
        .select({
          status: Schema.steps.status,
          startedAt: Schema.steps.startedAt,
          retryAfter: Schema.steps.retryAfter,
        })
        .from(Schema.steps)
        .where(
          and(eq(Schema.steps.runId, effectiveRunId), eq(Schema.steps.stepId, data.correlationId)),
        )
        .limit(1);

      validatedStep = existingStep ?? null;

      if (!validatedStep && !lazyStepStart) {
        throw new WorkflowWorldError(`Step "${data.correlationId}" not found`, { status: 404 });
      }
      // Lazy start exactly-once gate: a lazy step_started always CREATES the
      // step. If it already exists, a concurrent handler won the create; the
      // loser must not start or run the step (the start UPDATE below permits
      // re-starting a non-terminal step, which retries rely on).
      if (lazyStepStart && validatedStep) {
        throw new EntityConflictError(`Step "${data.correlationId}" already created`);
      }
      if (validatedStep) {
        if (isTerminalStepStatus(validatedStep.status as Step['status'])) {
          throw new EntityConflictError(
            `Cannot modify step in terminal state "${validatedStep.status}"`,
          );
        }
        // On terminal runs: only allow completing/failing in-progress steps
        if (currentRun && isTerminalWorkflowRunStatus(currentRun.status)) {
          if (validatedStep.status !== 'running') {
            throw new RunExpiredError(
              `Cannot modify non-running step on run in terminal state "${currentRun.status}"`,
            );
          }
        }
      }
    }

    async function missingHook(db: DrizzleOrTx, hookId: string): Promise<never> {
      if (data.eventType === 'hook_received') {
        const [row] = await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.runId, effectiveRunId),
              eq(events.correlationId, hookId),
              eq(events.eventType, 'hook_disposed'),
            ),
          )
          .orderBy(desc(events.eventId))
          .limit(1);
        if (row) {
          const [disposal] = await parseStoredEvents(db, [row], 'all');
          if (disposal?.eventType === 'hook_disposed' && disposal.eventData?.forceClaimedBy) {
            const { forceClaimedBy, token } = disposal.eventData;
            const [successor] = token
              ? await db
                  .select({ runId: Schema.hooks.runId, hookId: Schema.hooks.hookId })
                  .from(Schema.hooks)
                  .where(eq(Schema.hooks.token, token))
                  .limit(1)
              : [];
            throw new HookForceClaimedError(
              token ?? '',
              successor?.runId ?? forceClaimedBy.runId,
              successor?.hookId ?? forceClaimedBy.hookId,
            );
          }
        }
      }
      throw new HookNotFoundError(hookId);
    }

    // Hook existence pre-check. Unlocked, so it settles only the case where
    // the hook was already gone; ordering against a concurrent disposal is
    // the row locks' job in the hook_disposed / hook_received branches.
    const resumeId = data.eventType === 'hook_received' ? params?.resumeId : undefined;
    if (
      resumeId === undefined &&
      isHookEventRequiringExistence(data.eventType) &&
      data.correlationId
    ) {
      const [existingHook] = await db
        .select({ hookId: Schema.hooks.hookId })
        .from(Schema.hooks)
        .where(
          and(eq(Schema.hooks.runId, effectiveRunId), eq(Schema.hooks.hookId, data.correlationId)),
        )
        .limit(1);
      if (!existingHook) {
        await missingHook(db, data.correlationId);
      }
    }

    // ============================================================
    // Entity creation/updates based on event type
    // ============================================================

    async function lockRun(
      tx: DrizzleOrTx,
      {
        allowTerminal = false,
        required = true,
        lock = 'update',
      }: {
        allowTerminal?: boolean;
        required?: boolean;
        lock?: 'update' | 'share';
      } = {},
    ) {
      const [row] = await tx
        .select({
          status: Schema.runs.status,
          attributes: Schema.runs.attributes,
          expiredAt: Schema.runs.expiredAt,
        })
        .from(Schema.runs)
        .where(eq(Schema.runs.runId, effectiveRunId))
        .for(lock);
      if (!row && required) throw new WorkflowRunNotFoundError(effectiveRunId);
      if (row && !allowTerminal && isTerminalWorkflowRunStatus(row.status)) {
        throw new RunExpiredError(
          `Workflow run "${effectiveRunId}" is already in terminal state "${row.status}"`,
        );
      }
      return row;
    }

    let value: { createdAt: Date; occurredAt?: Date | null } | undefined;
    let committedResume: Event | undefined;

    // Handle run_created: create the run entity, open the slot counter and
    // append the first event in ONE transaction, so a crash cannot leave a
    // run without its run_created event or slot marker.
    if (data.eventType === 'run_created') {
      const request = admittedHook;
      const { metadata: _metadata, ...hookWithoutMetadata } = request ?? {};
      const startHook = request
        ? { ...hookWithoutMetadata, token: request.token, hookId: startHookId(effectiveRunId) }
        : undefined;
      const eventData = { ...data.eventData, startHook };
      let conflictingRunId: string | undefined;
      validateAttributeChanges(
        Object.entries(eventData.attributes ?? {}).map(([key, value]) => ({ key, value })),
        { allowReservedAttributes: eventData.allowReservedAttributes === true },
      );
      value = await transact(async (tx) => {
        if (request) {
          const admission = await admitStartHook(tx, effectiveRunId, request, effectiveSpecVersion);
          if (admission.decision === 'rejected') {
            conflictingRunId = admission.conflictingRunId;
            return undefined;
          }
          if (admission.decision === 'replayed') {
            run = await fetchRun(tx, effectiveRunId, entityResolveData(resolveData));
            if (!run) throw new Error(`Accepted start Hook run "${effectiveRunId}" is missing`);
            return undefined;
          }
        }
        const [created] = await tx
          .insert(Schema.runs)
          .values({
            runId: effectiveRunId,
            deploymentId: eventData.deploymentId,
            workflowName: eventData.workflowName,
            input: eventData.input,
            executionContext: eventData.executionContext as SerializedContent | undefined,
            attributes: eventData.attributes ?? {},
            dynamicWorkflowCode: eventData.dynamicWorkflowCode,
            startHook: eventData.startHook,
            encryptionPublicKey: eventData.encryptionPublicKey,
            status: 'pending',
            specVersion: effectiveSpecVersion,
          })
          .onConflictDoNothing()
          .returning({ runId: Schema.runs.runId });
        if (!created) {
          throw new EntityConflictError(`Workflow run "${effectiveRunId}" already exists`);
        }
        // Opening the counter here, not lazily, is what makes "no marker"
        // mean "created before slots existed" for the run's whole life.
        eventId = await openEventSlots(tx, effectiveRunId);
        const inserted = await append(tx, {
          runId: effectiveRunId,
          eventId,
          correlationId: data.correlationId,
          eventType: data.eventType,
          eventData,
          occurredAt: params?.occurredAt,
          specVersion: effectiveSpecVersion,
        });
        if (!inserted) {
          throw new EntityConflictError(
            `run_created for run "${effectiveRunId}" could not be created`,
          );
        }
        run = await fetchRun(tx, effectiveRunId, entityResolveData(resolveData));
        return compact(inserted);
      });
      if (request && conflictingRunId !== undefined) {
        throw new HookConflictError(request.token, conflictingRunId);
      }
      if (!value) return { run };
      if (startHook) data = { ...data, eventData };
    }

    let eventType: Event['eventType'] = data.eventType;
    let storedEventData: unknown = 'eventData' in data ? data.eventData : undefined;
    if (data.eventType === 'step_started' && data.eventData && !creationOnStart) {
      const { input: _input, ...metadata } = data.eventData;
      storedEventData = metadata;
    }

    async function appendInTransaction(tx: DrizzleOrTx, payload = storedEventData) {
      const inserted = await append(tx, {
        runId: effectiveRunId,
        eventId: await getEventId(tx),
        correlationId: data.correlationId,
        eventType,
        eventData: payload,
        occurredAt: params?.occurredAt,
        specVersion: effectiveSpecVersion,
      });
      if (!inserted) {
        throw new EntityConflictError(
          `${data.eventType} for run "${effectiveRunId}" could not be created`,
        );
      }
      eventId = inserted.eventId;
      return compact(inserted);
    }

    if (data.eventType === 'rate_created' || data.eventType === 'rate_acquired') {
      const request = data;
      value = await transact(async (tx) => {
        await lockRun(tx);
        const committed = await decideRateWrite(
          tx,
          options.rateLimitScope ?? 'workflow',
          effectiveRunId,
          request,
          params?.occurredAt ?? now,
        );
        eventType = committed.eventType;
        storedEventData = committed.eventData;
        return appendInTransaction(tx);
      });
    }

    if (data.eventType === 'run_started') {
      const start = data.eventData;
      value = await transact(async (tx) => {
        if (!currentRun && start?.deploymentId && start.workflowName && start.input !== undefined) {
          validateAttributeChanges(
            Object.entries(start.attributes ?? {}).map(([key, value]) => ({ key, value })),
            { allowReservedAttributes: start.allowReservedAttributes === true },
          );
          const [created] = await tx
            .insert(Schema.runs)
            .values({
              runId: effectiveRunId,
              deploymentId: start.deploymentId,
              workflowName: start.workflowName,
              input: start.input as SerializedContent,
              executionContext: start.executionContext,
              attributes: start.attributes ?? {},
              dynamicWorkflowCode: start.dynamicWorkflowCode,
              startHook: start.startHook,
              encryptionPublicKey: start.encryptionPublicKey,
              status: 'running',
              startedAt: now,
              specVersion: effectiveSpecVersion,
            })
            .onConflictDoNothing()
            .returning({ runId: Schema.runs.runId });
          if (created) {
            eventId = await openEventSlots(tx, effectiveRunId);
            const inserted = await appendInTransaction(tx);
            run = await fetchRun(tx, effectiveRunId, entityResolveData(resolveData));
            return inserted;
          }
        }
        const existing = await lockRun(tx);
        if (existing?.status === 'running') {
          run = await fetchRun(tx, effectiveRunId, entityResolveData(resolveData));
          return undefined;
        }
        await tx
          .update(Schema.runs)
          .set({
            status: 'running',
            startedAt: now,
            dynamicWorkflowCode: start?.dynamicWorkflowCode,
          })
          .where(eq(Schema.runs.runId, effectiveRunId));
        storedEventData =
          start?.dynamicWorkflowCode !== undefined
            ? { dynamicWorkflowCode: start.dynamicWorkflowCode }
            : undefined;
        const inserted = await appendInTransaction(tx);
        run = await fetchRun(tx, effectiveRunId, entityResolveData(resolveData));
        return inserted;
      });
      if (!value) return { run, maxEvents };
    }

    if (
      data.eventType === 'run_completed' ||
      data.eventType === 'run_failed' ||
      data.eventType === 'run_cancelled'
    ) {
      const terminal = data;
      let purge = false;
      value = await transact(async (tx) => {
        const existing = await lockRun(tx, { allowTerminal: true });
        if (existing && isTerminalWorkflowRunStatus(existing.status)) {
          throw new EntityConflictError(
            `Cannot transition run from terminal state "${existing.status}"`,
          );
        }
        purge = purgesUserDataOnFinish(existing?.attributes);
        const outcome: PgUpdateSetSource<typeof Schema.runs> =
          terminal.eventType === 'run_completed'
            ? { status: 'completed', output: terminal.eventData.output as SerializedContent }
            : terminal.eventType === 'run_failed'
              ? {
                  status: 'failed',
                  error: terminal.eventData.error,
                  errorCode: terminal.eventData.errorCode,
                }
              : { status: 'cancelled' };
        await tx
          .update(Schema.runs)
          .set({ ...outcome, completedAt: now })
          .where(eq(Schema.runs.runId, effectiveRunId));
        await tx
          .delete(Schema.hooks)
          .where(and(eq(Schema.hooks.runId, effectiveRunId), hookRetentionEnded));
        await tx.delete(Schema.snapshots).where(eq(Schema.snapshots.runId, effectiveRunId));
        await tx.delete(Schema.waits).where(eq(Schema.waits.runId, effectiveRunId));
        if (purge) {
          await tx.insert(Schema.pendingPurges).values({ runId: effectiveRunId });
        }
        const inserted = await appendInTransaction(tx);
        run = await fetchRun(tx, effectiveRunId, entityResolveData(resolveData));
        return inserted;
      });
      if (purge) {
        if (fence) fence.purge = true;
        else await purgeFinishedRun(drizzle, effectiveRunId);
      }
    }

    if (data.eventType === 'attr_set') {
      validateAttributeEventDataSize(data.eventData);
      const { changes, allowReservedAttributes, writer } = data.eventData;
      value = await transact(async (tx) => {
        const existing = await lockRun(tx);
        // Dedup pre-check for correlated workflow writes: a redelivered
        // duplicate must be rejected BEFORE materializing onto the run, or a
        // pathological duplicate would mutate attributes and then fail the
        // event insert, desyncing snapshot and log.
        if (data.correlationId && writer.type === 'workflow') {
          const [duplicate] = await tx
            .select({ eventId: events.eventId })
            .from(events)
            .where(
              and(
                eq(events.runId, effectiveRunId),
                eq(events.correlationId, data.correlationId),
                eq(events.eventType, 'attr_set'),
              ),
            )
            .limit(1);
          if (duplicate) {
            throw new EntityConflictError(
              `attr_set for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`,
            );
          }
        }
        if (!existing) {
          throw new WorkflowRunNotFoundError(effectiveRunId);
        }
        validateAttributeChanges(changes, {
          existingKeys: Object.keys(existing.attributes ?? {}),
          allowReservedAttributes: allowReservedAttributes === true,
        });
        const expr = attributeMergeExpr(changes);
        const [updated] = await tx
          .update(Schema.runs)
          .set({ attributes: expr, updatedAt: now })
          .where(
            and(
              eq(Schema.runs.runId, effectiveRunId),
              sql`(SELECT COUNT(*) FROM jsonb_object_keys(${expr})) <= ${ATTRIBUTE_MAX_PER_RUN}`,
            ),
          )
          .returning({ id: Schema.runs.runId });
        if (!updated) {
          const [stillExists] = await tx
            .select({ runId: Schema.runs.runId })
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, effectiveRunId))
            .limit(1);
          if (!stillExists) {
            throw new WorkflowRunNotFoundError(effectiveRunId);
          }
          throw new AttributeValidationError(
            `Run attribute count would exceed limit ${ATTRIBUTE_MAX_PER_RUN}`,
          );
        }
        run = await fetchRun(tx, effectiveRunId, entityResolveData(resolveData));
        return appendInTransaction(tx);
      });
    }

    // Handle step_started: increment attempt and set the step running, then
    // write the matching event in the SAME transaction. The guarded UPDATE
    // takes the step row lock; keeping the event INSERT behind it prevents a
    // late step_started from being ordered after a concurrent terminal event.
    if (data.eventType === 'step_started') {
      const started = data.eventData;
      value = await transact(async (tx) => {
        await lockRun(tx, { lock: 'share' });
        if (lazyStepStart && typeof started?.stepName === 'string') {
          // The step INSERT is the ownership claim: only the caller that
          // inserts the row gets to run the step body inline.
          const [inserted] = await tx
            .insert(Schema.steps)
            .values({
              runId: effectiveRunId,
              stepId: data.correlationId!,
              stepName: started.stepName,
              input: started.input as SerializedContent,
              status: 'pending',
              attempt: 0,
              specVersion: effectiveSpecVersion,
            })
            .onConflictDoNothing()
            .returning({ id: Schema.steps.stepId });
          if (!inserted)
            throw new EntityConflictError(`Step "${data.correlationId}" already created`);
          // Replay must observe step_created before step_started; both ride
          // this transaction so neither side of the materialization can be
          // left behind alone.
          if (!creationOnStart) {
            await append(tx, {
              runId: effectiveRunId,
              eventId: await allocateEventId(tx, effectiveRunId),
              correlationId: data.correlationId,
              eventType: 'step_created',
              eventData: {
                stepName: started.stepName,
                input: started.input,
                inline: started.inline,
              },
              specVersion: effectiveSpecVersion,
            });
          }
          stepCreatedLazily = true;
        }

        const [lockedStep] = await tx
          .select({ retryAfter: Schema.steps.retryAfter })
          .from(Schema.steps)
          .where(
            and(
              eq(Schema.steps.runId, effectiveRunId),
              eq(Schema.steps.stepId, data.correlationId),
            ),
          )
          .for('update');
        // Retried steps may be scheduled for later; the runtime converts
        // TooEarlyError into a delayed re-enqueue.
        if (lockedStep?.retryAfter && lockedStep.retryAfter.getTime() > Date.now()) {
          throw new TooEarlyError(
            `Cannot start step "${data.correlationId}": retryAfter timestamp has not been reached yet`,
            { retryAfter: Math.ceil((lockedStep.retryAfter.getTime() - Date.now()) / 1000) },
          );
        }

        // The UPDATE repeats the terminal-state guard; that closes the race
        // where another writer completes/fails the step between validation
        // and start.
        const [updated] = await tx
          .update(Schema.steps)
          .set({
            status: 'running',
            attempt: sql`${Schema.steps.attempt} + 1`,
            // COALESCE preserves the first-start timestamp across retries.
            startedAt: sql`COALESCE(${Schema.steps.startedAt}, ${now.toISOString()}::timestamp)`,
            retryAfter: null,
          })
          .where(
            and(
              eq(Schema.steps.runId, effectiveRunId),
              eq(Schema.steps.stepId, data.correlationId!),
              notInArray(Schema.steps.status, terminalStepStatuses),
            ),
          )
          .returning({ id: Schema.steps.stepId });
        if (!updated) {
          const [existing] = await tx
            .select({ status: Schema.steps.status })
            .from(Schema.steps)
            .where(
              and(
                eq(Schema.steps.runId, effectiveRunId),
                eq(Schema.steps.stepId, data.correlationId!),
              ),
            )
            .limit(1);
          if (!existing) {
            throw new WorkflowWorldError(`Step "${data.correlationId}" not found`, {
              status: 404,
            });
          }
          throw new EntityConflictError(
            `Cannot modify step in terminal state "${existing.status}"`,
          );
        }
        step = await fetchStep(
          tx,
          effectiveRunId,
          data.correlationId!,
          entityResolveData(resolveData),
        );

        // Allocate the step_started position only after the guarded UPDATE
        // holds the row lock, so a blocked writer cannot carry an earlier
        // position into a later insert.
        const inserted = await append(tx, {
          runId: effectiveRunId,
          eventId: await allocateEventId(tx, effectiveRunId),
          correlationId: data.correlationId,
          eventType: data.eventType,
          eventData: storedEventData,
          occurredAt: params?.occurredAt,
          specVersion: effectiveSpecVersion,
        });
        if (!inserted) {
          throw new EntityConflictError(
            `Event for step "${data.correlationId}" could not be created`,
          );
        }
        eventId = inserted.eventId;
        return compact(inserted);
      });
    }

    if (
      data.eventType === 'step_completed' ||
      data.eventType === 'step_failed' ||
      data.eventType === 'step_retrying'
    ) {
      const termination = data;
      value = await transact(async (tx) => {
        const owner = await lockRun(tx, { allowTerminal: true, required: false, lock: 'share' });
        const expired = !!owner?.expiredAt;
        const stepId = termination.correlationId;
        const outcome: PgUpdateSetSource<typeof Schema.steps> =
          termination.eventType === 'step_completed'
            ? {
                status: 'completed',
                output: expired ? sql`NULL` : (termination.eventData.result as SerializedContent),
                completedAt: now,
              }
            : termination.eventType === 'step_failed'
              ? {
                  status: 'failed',
                  error: expired ? sql`NULL` : termination.eventData.error,
                  completedAt: now,
                }
              : {
                  status: 'pending',
                  error: expired ? sql`NULL` : termination.eventData.error,
                  retryAfter: termination.eventData.retryAfter,
                };
        const [updated] = await tx
          .update(Schema.steps)
          .set(outcome)
          .where(
            and(
              eq(Schema.steps.runId, effectiveRunId),
              eq(Schema.steps.stepId, stepId),
              notInArray(Schema.steps.status, terminalStepStatuses),
            ),
          )
          .returning({ id: Schema.steps.stepId });
        if (!updated) {
          const existing = await fetchStep(tx, effectiveRunId, stepId, 'none');
          if (!existing)
            throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
          throw new EntityConflictError(
            `Cannot modify step in terminal state "${existing.status}"`,
          );
        }
        step = await fetchStep(tx, effectiveRunId, stepId, entityResolveData(resolveData));
        return appendInTransaction(tx, expired ? null : storedEventData);
      });
    }

    if (data.eventType === 'hook_created') {
      const { correlationId: hookId, eventData: request } = data;
      value = await transact(async (tx) => {
        await lockHookToken(tx, request.token);
        const [candidate] = await tx
          .select({ runId: Schema.hooks.runId })
          .from(Schema.hooks)
          .where(eq(Schema.hooks.token, request.token))
          .orderBy(Schema.hooks.createdAt, Schema.hooks.hookId)
          .limit(1);
        const owners = [...new Set([effectiveRunId, candidate?.runId ?? effectiveRunId])].sort();
        const lockedRuns = new Map<string, typeof Schema.runs.$inferSelect>();
        for (const id of owners) {
          const [row] = await tx
            .select()
            .from(Schema.runs)
            .where(eq(Schema.runs.runId, id))
            .for('update');
          if (row) lockedRuns.set(id, row);
        }
        const owner = lockedRuns.get(effectiveRunId);
        if (owner && isTerminalWorkflowRunStatus(owner.status)) {
          throw new EntityConflictError(`Cannot create a hook on terminal run "${effectiveRunId}"`);
        }
        const [tokenOwner] = await tx
          .select()
          .from(Schema.hooks)
          .where(eq(Schema.hooks.token, request.token))
          .orderBy(Schema.hooks.createdAt, Schema.hooks.hookId)
          .limit(1)
          .for('update');
        let existing: typeof Schema.hooks.$inferSelect | undefined = tokenOwner;
        const victim = existing && lockedRuns.get(existing.runId);
        const victimTerminal = victim && isTerminalWorkflowRunStatus(victim.status);
        if (
          existing &&
          victimTerminal &&
          (existing.tokenRetentionUntil?.getTime() ?? 0) <= now.getTime()
        ) {
          await tx.delete(Schema.hooks).where(eq(Schema.hooks.hookId, existing.hookId));
          existing = undefined;
        }

        let claimedFrom: Hook['claimedFrom'];
        if (existing?.runId === effectiveRunId && existing.hookId === hookId) {
          const [record] = await tx
            .select({ eventId: events.eventId })
            .from(events)
            .where(
              and(
                eq(events.runId, effectiveRunId),
                eq(events.correlationId, hookId),
                eq(events.eventType, 'hook_created'),
              ),
            );
          if (record) throw new EntityConflictError(`Hook "${hookId}" already created`);
          hook = HookSchema.parse(
            compact({ ...existing, metadata: existing.metadata ?? existing.metadataJson }),
          );
        } else if (existing) {
          const refused =
            request.force === true &&
            !victimTerminal &&
            (victim?.specVersion ?? 0) < SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM;
          if (request.force !== true || refused) {
            eventType = 'hook_conflict';
            storedEventData = {
              token: request.token,
              conflictingRunId: existing.runId,
              ...(refused ? { forceRefusedReason: 'victim-spec-version' } : {}),
            };
          } else {
            claimedFrom = {
              runId: existing.runId,
              hookId: existing.hookId,
              workflowName: victim?.workflowName,
              deploymentId: victim?.deploymentId,
            };
            if (!victimTerminal) {
              const disposal = await append(tx, {
                runId: existing.runId,
                eventId: await allocateEventId(tx, existing.runId),
                eventType: 'hook_disposed',
                correlationId: existing.hookId,
                specVersion: victim?.specVersion ?? effectiveSpecVersion,
                eventData: {
                  token: request.token,
                  forceClaimedBy: { runId: effectiveRunId, hookId },
                },
              });
              if (!disposal)
                throw new EntityConflictError(`Hook "${existing.hookId}" already disposed`);
            }
            await tx.delete(Schema.hooks).where(eq(Schema.hooks.hookId, existing.hookId));
            storedEventData = { ...request, forceClaimedFrom: claimedFrom };
          }
        }
        if (eventType === 'hook_created' && !hook) {
          const [row] = await tx
            .insert(Schema.hooks)
            .values({
              runId: effectiveRunId,
              hookId,
              token: request.token,
              metadata: request.metadata as SerializedContent,
              ownerId: '',
              projectId: '',
              environment: '',
              tokenRetentionUntil: request.tokenRetentionUntil,
              specVersion: effectiveSpecVersion,
              isWebhook: request.isWebhook,
              isSystem: request.isSystem ?? false,
              claimedFrom,
            })
            .onConflictDoNothing()
            .returning();
          if (!row) throw new EntityConflictError(`Hook "${hookId}" already created`);
          hook = filterHookData(HookSchema.parse(compact(row)), entityResolveData(resolveData));
        }
        return appendInTransaction(tx);
      });
    }

    // Handle hook_disposed: delete the hook and append the disposal in ONE
    // transaction. The delete takes the hook row's lock and the transaction
    // holds it until the hook_disposed row exists, so a concurrent resume
    // cannot land its hook_received after the disposal.
    if (data.eventType === 'hook_disposed' && data.correlationId) {
      const disposedHookId = data.correlationId;
      value = await transact(async (tx) => {
        await lockRun(tx, { allowTerminal: true, required: false, lock: 'share' });
        const [deleted] = await tx
          .delete(Schema.hooks)
          .where(
            and(eq(Schema.hooks.runId, effectiveRunId), eq(Schema.hooks.hookId, disposedHookId)),
          )
          .returning({ id: Schema.hooks.hookId });
        if (!deleted) {
          throw new EntityConflictError(`Hook "${disposedHookId}" already disposed`);
        }
        // Allocated only after the lock is held: a writer that had to wait
        // must not carry an earlier position into a later insert.
        const inserted = await append(tx, {
          runId: effectiveRunId,
          eventId: await allocateEventId(tx, effectiveRunId),
          correlationId: disposedHookId,
          eventType: data.eventType,
          eventData: storedEventData,
          occurredAt: params?.occurredAt,
          specVersion: effectiveSpecVersion,
        });
        if (!inserted) {
          throw new EntityConflictError(`Event for hook "${disposedHookId}" could not be created`);
        }
        eventId = inserted.eventId;
        return compact(inserted);
      });
    }

    // Handle hook_received: append only if the run is not terminal. The run
    // row lock linearizes this insert against a concurrent terminal
    // transition; the hook row lock linearizes it against a disposal.
    if (data.eventType === 'hook_received') {
      value = await transact(async (tx) => {
        const [runRow] = await tx
          .select({ status: Schema.runs.status })
          .from(Schema.runs)
          .where(eq(Schema.runs.runId, effectiveRunId))
          .limit(1)
          .for('update');
        if (!runRow) {
          throw new WorkflowRunNotFoundError(effectiveRunId);
        }
        if (resumeId !== undefined) {
          committedResume = await readCommittedResume(
            tx,
            effectiveRunId,
            data.correlationId,
            resumeId,
            params?.resumePayloadDigest,
          );
          if (committedResume) {
            eventId = committedResume.eventId;
            return committedResume;
          }
        }
        if (isTerminalWorkflowRunStatus(runRow.status)) {
          throw new RunExpiredError(
            `Workflow run "${effectiveRunId}" is already in terminal state "${runRow.status}"`,
          );
        }
        // Re-check the hook under its own row lock: blocks on a disposer's
        // DELETE until its hook_disposed commit, then re-evaluates. The one
        // unreachable order is the corrupting one: a hook_received
        // journaled behind its hook's hook_disposed.
        if (data.correlationId) {
          const [liveHook] = await tx
            .select({ hookId: Schema.hooks.hookId })
            .from(Schema.hooks)
            .where(
              and(
                eq(Schema.hooks.runId, effectiveRunId),
                eq(Schema.hooks.hookId, data.correlationId),
              ),
            )
            .limit(1)
            .for('update');
          if (!liveHook) {
            await missingHook(tx, data.correlationId);
          }
        }
        const inserted = await append(tx, {
          runId: effectiveRunId,
          eventId: await allocateEventId(tx, effectiveRunId),
          correlationId: data.correlationId,
          eventType: data.eventType,
          eventData: storedEventData,
          resumeId,
          resumePayloadDigest: resumeId !== undefined ? params?.resumePayloadDigest : undefined,
          occurredAt: params?.occurredAt,
          specVersion: effectiveSpecVersion,
        });
        if (!inserted) {
          throw new EntityConflictError(
            `Event for hook "${data.correlationId}" could not be created`,
          );
        }
        eventId = inserted.eventId;
        return compact(inserted);
      });
    }

    // Handle wait_created event: create wait entity
    if (data.eventType === 'wait_created') {
      const waitId = `${effectiveRunId}-${data.correlationId}`;
      value = await transact(async (tx) => {
        const owner = await lockRun(tx, {
          allowTerminal: runSpecVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR,
          required: false,
          lock: 'share',
        });
        if (owner && isTerminalWorkflowRunStatus(owner.status)) {
          throw new EntityConflictError(
            `Cannot create new entities on run in terminal state "${owner.status}"`,
          );
        }
        const [inserted] = await tx
          .insert(Schema.waits)
          .values({
            waitId,
            runId: effectiveRunId,
            status: 'waiting',
            resumeAt: data.eventData?.resumeAt,
            specVersion: effectiveSpecVersion,
          })
          .onConflictDoNothing()
          .returning({ id: Schema.waits.waitId });
        if (!inserted) throw new EntityConflictError(`Wait "${data.correlationId}" already exists`);
        wait = await fetchWait(waitId, tx);
        return appendInTransaction(tx);
      });
    }

    if (data.eventType === 'wait_completed') {
      const waitId = `${effectiveRunId}-${data.correlationId}`;
      value = await transact(async (tx) => {
        const runRow = await lockRun(tx, { allowTerminal: true });
        if (!runRow) throw new WorkflowRunNotFoundError(effectiveRunId);
        if (isTerminalWorkflowRunStatus(runRow.status)) {
          if (runSpecVersion < SPEC_VERSION_SINGLE_ORCHESTRATOR) {
            throw new EntityConflictError(
              `Cannot complete wait "${data.correlationId}" on run in terminal state "${runRow.status}"`,
            );
          }
          // Terminal transitions delete wait rows, so validate against the log.
          const history = await tx
            .select({ eventType: events.eventType })
            .from(events)
            .where(
              and(
                eq(events.runId, effectiveRunId),
                eq(events.correlationId, data.correlationId),
                inArray(events.eventType, ['wait_created', 'wait_completed']),
              ),
            );
          if (history.some(({ eventType }) => eventType === 'wait_completed')) {
            throw new EntityConflictError(`Wait "${data.correlationId}" already completed`);
          }
          if (history.length === 0) {
            throw new WorkflowWorldError(`Wait "${data.correlationId}" not found`, { status: 404 });
          }
          return appendInTransaction(tx);
        }
        const [updated] = await tx
          .update(Schema.waits)
          .set({ status: 'completed', completedAt: now })
          .where(and(eq(Schema.waits.waitId, waitId), eq(Schema.waits.status, 'waiting')))
          .returning({ id: Schema.waits.waitId });
        if (!updated) {
          const [existing] = await tx
            .select({ status: Schema.waits.status })
            .from(Schema.waits)
            .where(eq(Schema.waits.waitId, waitId))
            .limit(1);
          if (!existing) {
            throw new WorkflowWorldError(`Wait "${data.correlationId}" not found`, { status: 404 });
          }
          if (existing.status === 'completed') {
            throw new EntityConflictError(`Wait "${data.correlationId}" already completed`);
          }
        } else {
          wait = await fetchWait(waitId, tx);
        }
        return appendInTransaction(tx);
      });
    }

    async function fetchWait(waitId: string, conn: DrizzleOrTx = db): Promise<Wait | undefined> {
      const [row] = await conn.select().from(Schema.waits).where(eq(Schema.waits.waitId, waitId));
      return row ? rowToWait(row) : undefined;
    }

    try {
      if (!value) {
        let inserted: InsertedEventRow | undefined;
        if (data.eventType === 'step_created') {
          // Step + event commit atomically; a crash cannot leave a mutated
          // entity without the corresponding event.
          const created = await transact(async (tx) => {
            await lockRun(tx, { required: false, lock: 'share' });
            let stepValue: Step | undefined;
            const [newStep] = await tx
              .insert(Schema.steps)
              .values({
                runId: effectiveRunId,
                stepId: data.correlationId!,
                stepName: data.eventData.stepName,
                input: data.eventData.input as SerializedContent,
                status: 'pending',
                attempt: 0,
                specVersion: effectiveSpecVersion,
              })
              .onConflictDoNothing()
              .returning({ id: Schema.steps.stepId });
            if (!newStep) {
              const [existingEvent] = await tx
                .select({ eventId: events.eventId })
                .from(events)
                .where(
                  and(
                    eq(events.runId, effectiveRunId),
                    eq(events.correlationId, data.correlationId!),
                    eq(events.eventType, 'step_created'),
                  ),
                )
                .limit(1);
              if (existingEvent) {
                throw new EntityConflictError(
                  `step_created for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`,
                );
              }
              // Orphaned row from a crashed partial write: keep the row and
              // complete the missing event inside this transaction.
            }
            stepValue = await fetchStep(
              tx,
              effectiveRunId,
              data.correlationId!,
              entityResolveData(resolveData),
            );
            if (!stepValue) {
              throw new EntityConflictError(
                `step_created for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`,
              );
            }
            const eventValue = await append(tx, {
              runId: effectiveRunId,
              eventId: await getEventId(tx),
              correlationId: data.correlationId,
              eventType: data.eventType,
              eventData: storedEventData,
              occurredAt: params?.occurredAt,
              specVersion: effectiveSpecVersion,
            });
            if (!eventValue) {
              throw new EntityConflictError(
                `step_created for run "${effectiveRunId}" could not be created`,
              );
            }
            return { eventValue, stepValue };
          });
          step = created.stepValue;
          inserted = created.eventValue;
        } else {
          inserted = await appendEvent({
            runId: effectiveRunId,
            eventId: await getEventId(),
            correlationId: data.correlationId,
            eventType: data.eventType,
            eventData: storedEventData,
            occurredAt: params?.occurredAt,
            specVersion: effectiveSpecVersion,
          });
        }
        if (inserted) {
          eventId = inserted.eventId;
          value = compact(inserted);
        }
      }
    } catch (error: unknown) {
      // Translate the unique violation on the correlated-event functional
      // index into EntityConflictError, the dedup signal the runtime's
      // catch path expects. Gated on the index name so other duplicate-key
      // violations still propagate raw.
      const isDeduplicatedCorrelatedEvent =
        isChildEntityCreationEventType(data.eventType) ||
        (data.eventType === 'attr_set' && data.eventData.writer.type === 'workflow');
      if (
        isDeduplicatedCorrelatedEvent &&
        pgErrorOf(error).code === '23505' &&
        pgConstraintOf(error) === 'workflow_events_entity_creation_unique'
      ) {
        throw new EntityConflictError(
          `${data.eventType} for correlationId "${data.correlationId}" already exists in run "${effectiveRunId}"`,
        );
      }
      throw error;
    }

    if (!value || !eventId) {
      throw new EntityConflictError(
        `${data.eventType} for run "${effectiveRunId}" could not be created`,
      );
    }

    const result = {
      eventType,
      correlationId: data.correlationId,
      specVersion: effectiveSpecVersion,
      ...value,
      runId: effectiveRunId,
      eventId,
      eventData: storedEventData,
      ...(resumeId !== undefined && { resumeId }),
    };
    const parsed = committedResume ?? EventSchema.parse(result);

    // The skipped-slot report and the inline delta share events/cursor/
    // hasMore. The delta wins: the skipped slots all sit above the cursor,
    // so it is a strict superset and the only one that advances cursor.
    let eventPage: { data: Event[]; cursor: string | null; hasMore: boolean } | undefined;
    if (params?.eventCount !== undefined && typeof params.sinceCursor !== 'string') {
      const report = await reportSkippedSlots(
        db,
        effectiveRunId,
        parsed.eventId,
        params.eventCount,
        resolveData,
      );
      if (report) {
        eventPage = {
          data: report.events,
          // A lower bound on the skipped span, not a page read to its end.
          cursor: null,
          hasMore: report.hasMore,
        };
      }
    }

    // Preload all events for run_started to reduce TTFB (skippable).
    if (data.eventType === 'run_started' && run && !params?.skipPreload) {
      const eventRows = await db
        .select()
        .from(events)
        .where(eq(events.runId, effectiveRunId))
        .orderBy(events.eventId);
      const preload = await parseStoredEvents(db, eventRows, resolveData);
      eventPage = { data: preload, cursor: preload.at(-1)?.eventId ?? null, hasMore: false };
    }

    // Inline delta: the page events.list({ cursor: sinceCursor }) would
    // return right now, saving the caller the round-trip.
    if (typeof params?.sinceCursor === 'string') {
      eventPage = await readEventsAfterCursor(
        effectiveRunId,
        params.sinceCursor,
        resolveData,
        db,
      ).then((delta) => ({ data: delta.events, cursor: delta.cursor, hasMore: delta.hasMore }));
    }

    const eventResult: EventResult = {
      event: resolveEventData(parsed, resolveData),
      run,
      step,
      hook,
      wait,
      ...(stepCreatedLazily ? { stepCreated: true as const } : {}),
      ...(data.eventType === 'run_started' && run ? { maxEvents } : {}),
    };
    if (!eventPage) {
      return eventResult;
    }
    return {
      ...eventResult,
      events: eventPage.data,
      cursor: eventPage.cursor,
      hasMore: eventPage.hasMore,
    };
  };

  /** One `events.list` page strictly after `cursor`, for sinceCursor deltas. */
  async function readSnapshot(
    db: DrizzleOrTx,
    runId: string,
  ): Promise<EventLogSnapshot | undefined> {
    const { eventSlots, inBandFences } = Schema;
    const latest = db
      .select({ eventId: events.eventId })
      .from(events)
      .where(eq(events.runId, runId))
      .orderBy(desc(events.eventId))
      .limit(1);
    const [row] = await db
      .select({ eventId: sql<string | null>`(${latest})`, seqInBand: inBandFences.seqInBand })
      .from(eventSlots)
      .leftJoin(inBandFences, eq(inBandFences.runId, eventSlots.runId))
      .where(eq(eventSlots.runId, runId));
    if (!row) return undefined;
    const seq = row.eventId === null ? null : eventIdToSlot(row.eventId);
    if (seq === null) throw new Error(`Missing slot-numbered event for run "${runId}"`);
    return { seq, seqInBand: row.seqInBand ?? IN_BAND_SEQ_AT_RUN_CREATION };
  }

  async function lockFence(tx: Transaction, runId: string, expected: number) {
    const fences = Schema.inBandFences;
    // The fence precedes entity locks. Out-of-band writes never take it.
    await tx
      .insert(fences)
      .values({ runId, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION })
      .onConflictDoNothing({ target: fences.runId });
    const [row] = await tx
      .select({ seqInBand: fences.seqInBand })
      .from(fences)
      .where(eq(fences.runId, runId))
      .for('update');
    if (!row) throw new Error(`Missing fence for run "${runId}"`);
    const snapshot = await readSnapshot(tx, runId);
    if (row.seqInBand !== expected) {
      throw new InBandSupersededError(
        `The in-band writer for run "${runId}" was superseded`,
        snapshot,
      );
    }
    return snapshot;
  }

  const create = async (
    runId: string | null,
    data: RunCreatedEventRequest | CreateEventRequest,
    params?: CreateEventParams,
  ): Promise<EventResult> => {
    if (String(data.eventType) === 'rate_failed') {
      throw new WorkflowWorldError('Only the World can write rate_failed', { status: 400 });
    }
    if (!params?.inBand || data.eventType === 'run_created')
      return createInternal(runId, data, params);
    const expected = params.expectedSeqInBand;
    if (!runId || expected === undefined || !Number.isSafeInteger(expected) || expected < 0) {
      throw new WorkflowWorldError(
        'In-band writes require a run and a nonnegative expected sequence',
        {
          status: 400,
        },
      );
    }

    // Keep the admission decision durable even when the queued start is refused.
    if (
      data.eventType === 'run_started' &&
      data.eventData?.startHook &&
      expected === IN_BAND_SEQ_AT_RUN_CREATION &&
      !(await fetchRun(drizzle, runId))
    ) {
      const start = data.eventData;
      if (!start.deploymentId || !start.workflowName || start.input === undefined) {
        throw new WorkflowWorldError('Start Hook admission requires complete run input', {
          status: 400,
          code: START_HOOK_ADMISSION_REJECTED_CODE,
          reason: 'invalid',
        });
      }
      await createInternal(runId, {
        eventType: 'run_created',
        specVersion: data.specVersion,
        eventData: {
          ...start,
          deploymentId: start.deploymentId,
          workflowName: start.workflowName,
          input: start.input,
        },
      });
    }

    const fences = Schema.inBandFences;
    let purge = false;
    const result = await drizzle.transaction(async (tx) => {
      const snapshot = await lockFence(tx, runId, expected);
      if (!snapshot && data.eventType !== 'run_started') throw new WorkflowRunNotFoundError(runId);
      const state = { tx, allocated: 0, purge: false };
      const response = await createInternal(runId, data, params, state);
      purge = state.purge;
      if (state.allocated > 0) {
        await tx
          .update(fences)
          .set({ seqInBand: expected + state.allocated })
          .where(eq(fences.runId, runId));
      }
      return { ...response, allocated: state.allocated };
    }, SLOT_INSERT_TRANSACTION);
    if (purge) await purgeFinishedRun(drizzle, runId);
    return result;
  };

  const createBatch: NonNullable<Storage['events']['createBatch']> = async (
    runId,
    requests,
    params,
  ) => {
    const expected = params?.expectedSeqInBand;
    const eventCount = params?.eventCount;
    if (
      params?.inBand &&
      (expected === undefined ||
        !Number.isSafeInteger(expected) ||
        expected < 0 ||
        eventCount === undefined ||
        !Number.isSafeInteger(eventCount) ||
        eventCount < 0)
    ) {
      throw new WorkflowWorldError(
        'An in-band batch requires the expected sequence and event count',
        { status: 400 },
      );
    }
    if (requests.length > 100)
      throw new WorkflowWorldError('Event batches support up to 100 items', { status: 400 });
    const groups: BatchEventRequest[][] = [];
    const seen = new Set<string>();
    let startedRates = false;
    for (const request of requests) {
      const { event } = request;
      if (
        !CreateEventSchema.safeParse(event).success ||
        [
          'run_created',
          'run_started',
          'run_cancelled',
          'hook_created',
          'hook_disposed',
          'attr_set',
        ].includes(event.eventType)
      ) {
        throw new WorkflowWorldError(`Unsupported batch event "${event.eventType}"`, {
          status: 400,
        });
      }
      if (
        !params?.inBand &&
        event.eventType === 'step_started' &&
        event.eventData?.input !== undefined
      ) {
        throw new WorkflowWorldError('A batch step start cannot carry step input', { status: 400 });
      }
      const isRate = event.eventType === 'rate_created' || event.eventType === 'rate_acquired';
      if (startedRates && !isRate)
        throw new WorkflowWorldError('Rate events must end the batch', { status: 400 });
      startedRates ||= isRate;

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
          if (event.eventData?.input !== undefined) {
            throw new WorkflowWorldError('A paired step start cannot carry step input', {
              status: 400,
            });
          }
          prior.push(request);
          continue;
        }
        if (!params?.inBand) {
          throw new WorkflowWorldError('A batch cannot update one entity twice', { status: 400 });
        }
      }
      seen.add(key);
      groups.push([request]);
    }

    let purge = false;
    const result = await drizzle.transaction(async (tx) => {
      if (params?.inBand && expected !== undefined) await lockFence(tx, runId, expected);
      const [run] = await tx
        .select({ runId: Schema.runs.runId })
        .from(Schema.runs)
        .where(eq(Schema.runs.runId, runId))
        .for('update');
      if (!run) throw new WorkflowRunNotFoundError(runId);
      await lockSlotMarker(tx, runId);
      const results: BatchEventItemResult[] = [];
      let allocated = 0;
      const refused = new Set<string>();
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
        try {
          const committed = await tx.transaction(async (savepoint) => {
            const state = { tx: savepoint, allocated: 0, purge: false };
            const entries: BatchEventItemResult[] = [];
            for (const { event, occurredAt, stepCreatedAt, computeInstanceId } of group) {
              const response = await createInternal(
                runId,
                event,
                {
                  resolveData: params?.resolveData,
                  inBand: params?.inBand,
                  requestId: params?.requestId,
                  occurredAt,
                  stepCreatedAt,
                  computeInstanceId,
                },
                state,
              );
              if (!response.event) throw new EntityConflictError('Batch event did not append');
              entries.push({
                status: 200,
                event: response.event,
                step: response.step,
                run: response.run,
                wait: response.wait,
              });
            }
            return { entries, allocated: state.allocated, purge: state.purge };
          });
          results.push(...committed.entries);
          allocated += committed.allocated;
          purge ||= committed.purge;
        } catch (error: unknown) {
          if (!(error instanceof Error)) throw error;
          const defaults: Readonly<Record<string, number>> = {
            AttributeValidationError: 400,
            EntityConflictError: 409,
            HookNotFoundError: 404,
            RunNotSupportedError: 400,
            TooEarlyError: 425,
            WorkflowRunNotFoundError: 404,
          };
          const worldError = WorkflowWorldError.is(error) ? error : undefined;
          const status = worldError?.status ?? defaults[error.name];
          if (status === undefined || status >= 500) throw error;
          refused.add(key);
          const code =
            worldError?.code ?? (error.name === 'EntityConflictError' ? 'conflict' : error.name);
          for (const _ of group) results.push({ status, message: error.message, error: code });
        }
      }
      if (params?.inBand && expected !== undefined && allocated > 0) {
        const fences = Schema.inBandFences;
        await tx
          .update(fences)
          .set({ seqInBand: expected + allocated })
          .where(eq(fences.runId, runId));
      }
      const first = results.find(({ event }) => event)?.event;
      const report =
        params?.inBand && eventCount !== undefined && first
          ? await reportSkippedSlots(
              tx,
              runId,
              first.eventId,
              eventCount,
              params.resolveData ?? 'all',
            )
          : undefined;
      return { results, allocated, ...report };
    }, SLOT_INSERT_TRANSACTION);
    if (purge) await purgeFinishedRun(drizzle, runId);
    return result;
  };

  async function readEventsAfterCursor(
    runId: string,
    cursor: string,
    resolveData: EventsResolveData,
    db: DrizzleOrTx = drizzle,
  ): Promise<{ events: Event[]; cursor: string | null; hasMore: boolean }> {
    const limit = 100;
    const rows = await db
      .select()
      .from(events)
      .where(and(eq(events.runId, runId), gt(events.eventId, cursor)))
      .orderBy(events.eventId)
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const data = await parseStoredEvents(db, page, resolveData);
    return { events: data, cursor: data.at(-1)?.eventId ?? null, hasMore: rows.length > limit };
  }

  return {
    create: create as Storage['events']['create'],
    createBatch,
    subscribe(runId, afterSlot, onEvent, options) {
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let slot = afterSlot;

      function unsubscribe() {
        active = false;
        clearTimeout(timer);
      }

      async function read() {
        try {
          let hasMore: boolean;
          do {
            const cursor = slot === 0 ? '' : slotToEventId(slot);
            const page = await readEventsAfterCursor(runId, cursor, 'all');
            for (const event of page.events) {
              if (!active) return;
              if (eventIdToSlot(event.eventId) !== slot + 1) {
                throw new Error(`Nonconsecutive slot in event subscription for run "${runId}"`);
              }
              slot++;
              onEvent(event);
            }
            hasMore = page.hasMore;
          } while (active && hasMore);
          if (active) {
            timer = setTimeout(() => void read(), 150);
            timer.unref();
          }
        } catch (error) {
          if (!active) return;
          unsubscribe();
          options?.onError?.(error);
        }
      }

      // Read committed slots to include writers in other processes.
      queueMicrotask(() => {
        if (active) void read();
      });
      return unsubscribe;
    },
    async get(runId, eventId, params) {
      const [value] = await drizzle
        .select()
        .from(events)
        .where(and(eq(events.runId, runId), eq(events.eventId, eventId)))
        .limit(1);
      if (!value) {
        throw new WorkflowWorldError(`Event not found: ${eventId}`, {
          status: 404,
        });
      }
      const [event] = await parseStoredEvents(drizzle, [value], params?.resolveData ?? 'all');
      return event!;
    },
    async list(params: ListEventsParams): Promise<EventListResponse> {
      // No explicit limit means "every remaining event": page internally so
      // a full-log read is not truncated at one page.
      const limit = params.pagination?.limit;
      const sortOrder = params.pagination?.sortOrder ?? 'asc';
      const order =
        sortOrder === 'desc'
          ? { by: desc(events.eventId), compare: lt }
          : { by: events.eventId, compare: gt };
      const resolveData = params.resolveData ?? 'all';
      params.signal?.throwIfAborted();
      const snapshot = await readSnapshot(drizzle, params.runId);
      const data: Event[] = [];
      let cursor = params.pagination?.cursor;
      let hasMore = false;
      do {
        params.signal?.throwIfAborted();
        const pageLimit = limit ?? 500;
        const rows = await drizzle
          .select()
          .from(events)
          .where(
            and(
              eq(events.runId, params.runId),
              map(cursor, (c: string) => order.compare(events.eventId, c)),
            ),
          )
          .orderBy(order.by)
          .limit(pageLimit + 1);
        const page = rows.slice(0, pageLimit);
        data.push(...(await parseStoredEvents(drizzle, page, resolveData)));
        cursor = page.at(-1)?.eventId;
        hasMore = rows.length > pageLimit;
      } while (limit === undefined && hasMore);
      params.signal?.throwIfAborted();
      return {
        data,
        cursor: data.at(-1)?.eventId ?? null,
        hasMore,
        maxEvents,
        ...(snapshot ? { snapshot } : {}),
      };
    },
    async listByCorrelationId(params) {
      const limit = params?.pagination?.limit ?? 100;
      const sortOrder = params.pagination?.sortOrder || 'asc';
      const order =
        sortOrder === 'desc'
          ? { by: desc(events.eventId), compare: lt }
          : { by: events.eventId, compare: gt };
      const all = await drizzle
        .select()
        .from(events)
        .where(
          and(
            eq(events.correlationId, params.correlationId),
            // A correlation id names a step, hook or wait within its run,
            // not across runs; scoping is also what makes the event-id
            // cursor unambiguous, since (run_id, id) is the primary key.
            eq(events.runId, params.runId),
            map(params.pagination?.cursor, (c: string) => order.compare(events.eventId, c)),
          ),
        )
        .orderBy(order.by)
        .limit(limit + 1);

      const values = all.slice(0, limit);

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: await parseStoredEvents(drizzle, values, resolveData),
        cursor: values.at(-1)?.eventId ?? null,
        hasMore: all.length > limit,
      };
    },
  };
}

export function createHooksStorage(drizzle: Drizzle): Storage['hooks'] {
  const { hooks, runs } = Schema;
  const ownerIsTerminal = drizzle
    .select({ runId: runs.runId })
    .from(runs)
    .where(
      and(eq(runs.runId, hooks.runId), inArray(runs.status, [...TERMINAL_WORKFLOW_RUN_STATUSES])),
    );
  const available = or(gt(hooks.tokenRetentionUntil, sql`NOW()`), notExists(ownerIsTerminal));
  const getByToken = drizzle
    .select()
    .from(hooks)
    .where(and(eq(hooks.token, sql.placeholder('token')), available))
    .limit(1)
    .prepare('workflow_hooks_get_by_token');

  return {
    async get(hookId, params) {
      const [value] = await drizzle
        .select()
        .from(hooks)
        .where(and(eq(hooks.hookId, hookId), available))
        .limit(1);
      if (!value) {
        throw new HookNotFoundError(hookId);
      }
      const parsed = rowToHook(value);
      const resolveData = params?.resolveData ?? 'all';
      return filterHookData(parsed, resolveData);
    },
    async getByToken(token, params) {
      const [value] = await getByToken.execute({ token });
      if (!value) {
        throw new HookNotFoundError(token);
      }
      const parsed = rowToHook(value);
      const resolveData = params?.resolveData ?? 'all';
      return filterHookData(parsed, resolveData);
    },
    async list(params: ListHooksParams) {
      const limit = params?.pagination?.limit ?? 100;
      const fromCursor = params?.pagination?.cursor;
      const all = await drizzle
        .select()
        .from(hooks)
        .where(
          and(
            available,
            map(params.runId, (id) => eq(hooks.runId, id)),
            map(fromCursor, (c) => lt(hooks.hookId, c)),
          ),
        )
        .orderBy(desc(hooks.hookId))
        .limit(limit + 1);
      const values = all.slice(0, limit);
      const hasMore = all.length > limit;

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => filterHookData(rowToHook(v), resolveData)),
        cursor: values.at(-1)?.hookId ?? null,
        hasMore,
      };
    },
  };
}

export function createStepsStorage(drizzle: Drizzle): Storage['steps'] {
  const { steps } = Schema;

  return {
    get: (async (runId, stepId, params) => {
      const [value] = await drizzle
        .select()
        .from(steps)
        .where(and(eq(steps.runId, runId), eq(steps.stepId, stepId)))
        .limit(1);

      if (!value) {
        throw new WorkflowWorldError(`Step not found: ${stepId}`, {
          status: 404,
        });
      }
      const parsed = rowToStep(value);
      const resolveData = params?.resolveData ?? 'all';
      return filterStepData(parsed, resolveData);
    }) as Storage['steps']['get'],
    list: (async (params) => {
      const limit = params?.pagination?.limit ?? 20;
      const fromCursor = params?.pagination?.cursor;

      const all = await drizzle
        .select()
        .from(steps)
        .where(
          and(
            eq(steps.runId, params.runId),
            map(fromCursor, (c) => lt(steps.stepId, c)),
          ),
        )
        .orderBy(desc(steps.stepId))
        .limit(limit + 1);
      const values = all.slice(0, limit);
      const hasMore = all.length > limit;

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => filterStepData(rowToStep(v), resolveData)),
        hasMore,
        cursor: values.at(-1)?.stepId ?? null,
      };
    }) as Storage['steps']['list'],
  };
}

function filterStepData(step: Step, resolveData: 'none'): StepWithoutData;
function filterStepData(step: Step, resolveData: 'all'): Step;
function filterStepData(step: Step, resolveData: ResolveData): Step | StepWithoutData;
function filterStepData(step: Step, resolveData: ResolveData): Step | StepWithoutData {
  if (resolveData === 'none') {
    const { input: _, output: __, ...rest } = step;

    return { input: undefined, output: undefined, ...rest };
  }
  return step;
}

function filterRunData(run: WorkflowRun, resolveData: 'none'): WorkflowRunWithoutData;
function filterRunData(run: WorkflowRun, resolveData: 'all'): WorkflowRun;
function filterRunData(
  run: WorkflowRun,
  resolveData: ResolveData,
): WorkflowRun | WorkflowRunWithoutData;
function filterRunData(
  run: WorkflowRun,
  resolveData: ResolveData,
): WorkflowRun | WorkflowRunWithoutData {
  if (resolveData === 'none') {
    const { input: _, output: __, dynamicWorkflowCode: _code, ...rest } = run;

    return { input: undefined, output: undefined, ...rest };
  }
  return run;
}

function filterHookData(hook: Hook, resolveData: ResolveData): Hook {
  if (resolveData === 'none' && 'metadata' in hook) {
    const { metadata: _, ...rest } = hook;

    return { metadata: undefined, ...rest };
  }
  return hook;
}
