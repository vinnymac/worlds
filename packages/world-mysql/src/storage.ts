import { decideRateWrite } from './rate-limits.js';
import { capabilities } from './capabilities.js';
import { setTimeout as sleep } from 'node:timers/promises';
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
  BulkCancelWorkflowRunResult,
  DeleteRunDataResult,
  CreateEventParams,
  BatchEventItemResult,
  BatchEventRequest,
  CreateEventRequest,
  Event,
  EventResult,
  EventListResponse,
  EventLogSnapshot,
  EventsResolveData,
  ListWorkflowRunsParams,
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
  AttributeValidationError,
  EVENT_ID_BODY_LENGTH,
  EVENT_ID_PREFIX,
  decodeSnapshotEnvelope,
  DeleteRunsDataRequestSchema,
  encodeSnapshotEnvelope,
  EventSchema,
  CreateEventSchema,
  entityResolveData,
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
  mintedSpecVersion,
  purgesUserDataOnFinish,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_RATE_LIMITS,
  IN_BAND_SEQ_AT_RUN_CREATION,
  START_HOOK_ADMISSION_REJECTED_CODE,
  START_HOOK_CANDIDATE_MAX_AGE_MS,
  StartHookSchema,
  startHookId,
  ulidToDate,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  slotToEventId,
  StepSchema,
  stripEventDataRefs,
  TERMINAL_STEP_STATUSES,
  TERMINAL_WORKFLOW_RUN_STATUSES,
  validateAttributeChanges,
  validateAttributeEventDataSize,
  validateUlidTimestamp,
  WorkflowRunSchema,
} from '@workflow/world';
import { encode } from 'cbor-x';
import {
  and,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  isNotNull,
  lt,
  lte,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { MySqlUpdateSetSource } from 'drizzle-orm/mysql-core';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { monotonicFactory } from 'ulid';
import type { SerializedContent } from './schema.js';
import * as schema from './schema.js';
import { compact } from './util.js';

// Type for Drizzle client with our schema
type Drizzle = MySql2Database<typeof schema>;
// A drizzle client or an open transaction on one; lets helpers run inside
// the events.create() transactions as well as standalone.
type Transaction = Parameters<Parameters<Drizzle['transaction']>[0]>[0];
type DrizzleOrTx = Drizzle | Transaction;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Only for legacy (pre-slot) runs; see `allocateEventId`. */
const legacyEventUlid = monotonicFactory();

/** Per-run event ceiling reported on `run_started`. The runtime fails the run
 * with `MAX_EVENTS_EXCEEDED` once the replay log reaches it. */
const DEFAULT_MAX_EVENTS_PER_RUN = 25_000;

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

function getHookRetentionLimitMs(): number {
  const days = Number(process.env.WORKFLOW_MYSQL_HOOK_RETENTION_LIMIT_DAYS ?? 30);
  if (!Number.isFinite(days) || days <= 0) {
    throw new WorkflowWorldError(
      'WORKFLOW_MYSQL_HOOK_RETENTION_LIMIT_DAYS must be a positive number',
      { status: 400 },
    );
  }
  return days * DAY_MS;
}

function getRunStatusPollIntervalMs(): number {
  const raw = Number(process.env.WORKFLOW_MYSQL_RUN_STATUS_POLL_INTERVAL_MS ?? 250);
  return Number.isFinite(raw) && raw > 0 ? raw : 250;
}

/** True when `error` is MySQL ER_DUP_ENTRY on the given key/index name
 * (mysql2 nests the server error under `cause` depending on the call path).
 * Gating on the key name keeps unrelated duplicate-key violations raw. */
function isDuplicateKeyError(error: unknown, keyName: string): boolean {
  const cause = (error as { cause?: unknown })?.cause;
  const errorCode = (error as { code?: string })?.code ?? (cause as { code?: string })?.code;
  const errorMessage = [
    (error as { message?: string })?.message,
    (cause as { message?: string })?.message,
  ].join(' ');
  return errorCode === 'ER_DUP_ENTRY' && errorMessage.includes(keyName);
}

/**
 * The position a slot-numbered insert takes: one above the highest the run
 * already holds, read inside the INSERT that takes it. Nothing hands out a
 * position ahead of the write that fills it, so a log missing a position is
 * missing an event rather than merely a number. Ordering is lexicographic,
 * which equals positional order because every body is zero-padded.
 */
function nextSlotId(runId: string): SQL {
  const bodyFrom = sql.raw(String(EVENT_ID_PREFIX.length + 1));
  const width = sql.raw(String(EVENT_ID_BODY_LENGTH));
  const noEvents = sql.raw(String(FIRST_EVENT_SLOT - 1));
  // The derived table materializes the self-read, which is what MySQL
  // requires of a subquery reading the table an INSERT is writing (1093).
  return sql`CONCAT(${EVENT_ID_PREFIX}, LPAD(COALESCE((SELECT \`slot\` FROM (SELECT CAST(SUBSTRING(prev.\`id\`, ${bodyFrom}) AS UNSIGNED) AS \`slot\` FROM ${schema.events} prev WHERE prev.\`run_id\` = ${runId} ORDER BY prev.\`id\` DESC LIMIT 1) AS \`prev_slot\`), ${noEvents}) + 1, ${width}, '0'))`;
}

/**
 * The id an insert for `runId` should allocate with: a slot expression for a
 * slot-numbered run, a fresh ULID for one that predates slots. A row in
 * `workflow_event_slots` is the marker for the first case. A legacy run keeps
 * the original `wevt_` prefix: a mid-life change would sort every new event
 * before every old one, since `evnt_` < `wevt_`.
 */
async function allocateEventId(db: DrizzleOrTx, runId: string): Promise<string | SQL> {
  const [row] = await db
    .select({ runId: schema.eventSlots.runId })
    .from(schema.eventSlots)
    .where(eq(schema.eventSlots.runId, runId))
    .limit(1);
  return row ? nextSlotId(runId) : `wevt_${legacyEventUlid()}`;
}

/**
 * Marks a run being created as slot-numbered and returns its first event id.
 * The row records the scheme and nothing else; positions come from the log
 * itself. The duplicate no-op mirrors ON CONFLICT DO NOTHING: the
 * arbitration that matters is the event insert.
 */
async function openEventSlots(db: DrizzleOrTx, runId: string): Promise<string> {
  await db.insert(schema.eventSlots).values({ runId }).onDuplicateKeyUpdate({ set: { runId } });
  return slotToEventId(FIRST_EVENT_SLOT);
}

/** UTC 'YYYY-MM-DD HH:MM:SS.mmm', matching drizzle-written timestamp values;
 * binding a raw JS Date would go through the driver's local timezone. */
function toUtcSqlTimestamp(date: Date): string {
  return date.toISOString().slice(0, 23).replace('T', ' ');
}

interface EventRowInsert {
  runId: string;
  /** A fixed id (legacy ULID or the reserved first slot) or a slot expression. */
  eventId: string | SQL;
  correlationId?: string;
  eventType: Event['eventType'];
  resumeId?: string;
  resumePayloadDigest?: string;
  eventData?: unknown;
  occurredAt?: Date;
  createdAt?: Date;
  specVersion: number;
}

/** Server-decided columns of a freshly inserted event row. */
interface InsertedEventRow {
  eventId: string;
  createdAt: Date;
  occurredAt: Date | null;
}

async function lockSlotMarker(db: DrizzleOrTx, runId: string): Promise<void> {
  const [marker] = await db
    .select({ runId: schema.eventSlots.runId })
    .from(schema.eventSlots)
    .where(eq(schema.eventSlots.runId, runId))
    .for('update');
  if (!marker) throw new Error(`Missing event slot marker for run "${runId}"`);
}

// The marker serializes appends. The log determines the next slot.
async function insertEventRow(
  db: DrizzleOrTx,
  values: EventRowInsert,
): Promise<InsertedEventRow | undefined> {
  const events = schema.events;
  if (typeof values.eventId !== 'string') await lockSlotMarker(db, values.runId);
  try {
    if (typeof values.eventId === 'string') {
      await db.insert(events).values({
        runId: values.runId,
        eventId: values.eventId,
        correlationId: values.correlationId,
        eventType: values.eventType,
        eventData: values.eventData,
        resumeId: values.resumeId,
        resumePayloadDigest: values.resumePayloadDigest,
        occurredAt: values.occurredAt,
        createdAt: values.createdAt,
        specVersion: values.specVersion,
      });
    } else {
      const payload = values.eventData != null ? Buffer.from(encode(values.eventData)) : null;
      const occurredAt = values.occurredAt ? toUtcSqlTimestamp(values.occurredAt) : null;
      const createdAt = values.createdAt ? toUtcSqlTimestamp(values.createdAt) : null;
      await db.execute(
        sql`INSERT INTO ${events} (\`id\`, \`run_id\`, \`type\`, \`correlation_id\`, \`payload_cbor\`, \`occurred_at\`, \`spec_version\`, \`resume_id\`, \`resume_payload_digest\`, \`created_at\`) SELECT ${values.eventId}, ${values.runId}, ${values.eventType}, ${values.correlationId ?? null}, ${payload}, ${occurredAt}, ${values.specVersion}, ${values.resumeId ?? null}, ${values.resumePayloadDigest ?? null}, COALESCE(${createdAt}, CURRENT_TIMESTAMP(3))`,
      );
    }
  } catch (error: unknown) {
    if (
      typeof values.eventId === 'string' &&
      isDuplicateKeyError(error, 'workflow_events.PRIMARY')
    ) {
      return undefined;
    }
    // Every other unique violation raises, which is what lets callers
    // translate a dedup conflict on workflow_events_entity_creation_unique.
    throw error;
  }
  // MySQL has no INSERT ... RETURNING; re-read the committed row. For an
  // allocated slot the run's max id inside this transaction is our row.
  const where =
    typeof values.eventId === 'string'
      ? and(eq(events.runId, values.runId), eq(events.eventId, values.eventId))
      : eq(events.runId, values.runId);
  const [row] = await db
    .select({
      eventId: events.eventId,
      createdAt: events.createdAt,
      occurredAt: events.occurredAt,
    })
    .from(events)
    .where(where)
    .orderBy(desc(events.eventId))
    .limit(1);
  if (!row) {
    throw new EntityConflictError(`Event for run "${values.runId}" could not be created`);
  }
  return row;
}

/**
 * The report half of bump-and-report: the events sitting on the slots between
 * the one the writer asked for and the one its write actually landed on.
 * Returns `undefined` when there is nothing to report. The set can be short
 * of the span it covers (a lower-slot writer may not have committed yet), so
 * `hasMore` marks the report as a lower bound; it is advisory either way.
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
    .from(schema.events)
    .where(
      and(
        eq(schema.events.runId, runId),
        gte(schema.events.eventId, slotToEventId(asked + 1)),
        lt(schema.events.eventId, committedEventId),
      ),
    )
    .orderBy(schema.events.eventId);
  const events = await parseStoredEvents(db, rows, resolveData);
  return {
    events,
    hasMore: events.length < committedSlot - asked - 1,
  };
}

/**
 * Apply CBOR fallback logic for run data
 * Prefers CBOR columns, falls back to JSON columns for backwards compatibility
 */
function applyCborFallback(value: any): any {
  if (!value) return value;
  value.output ||= value.outputJson;
  value.input ||= value.inputJson;
  value.executionContext ||= value.executionContextJson;
  return value;
}

/**
 * Apply CBOR fallback logic for step data
 * Prefers CBOR columns, falls back to JSON columns for backwards compatibility
 */
function applyCborFallbackStep(value: any): any {
  if (!value) return value;
  value.output ||= value.outputJson;
  value.input ||= value.inputJson;
  return value;
}

const nullPayload = sql`NULL`;

async function purgeRunData(drizzle: Drizzle, runId: string): Promise<DeleteRunDataResult> {
  return drizzle.transaction(async (tx): Promise<DeleteRunDataResult> => {
    const [run] = await tx
      .select({
        status: schema.runs.status,
        expiredAt: schema.runs.expiredAt,
      })
      .from(schema.runs)
      .where(eq(schema.runs.runId, runId))
      .for('update');
    if (!run) return { runId, outcome: 'not_found' };
    if (!isTerminalWorkflowRunStatus(run.status)) {
      return { runId, outcome: 'skipped', reason: 'run_not_terminal', status: run.status };
    }
    await tx
      .update(schema.runs)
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
      .where(eq(schema.runs.runId, runId));
    await tx
      .update(schema.steps)
      .set({
        input: nullPayload,
        inputJson: nullPayload,
        output: nullPayload,
        outputJson: nullPayload,
        error: nullPayload,
        errorJson: nullPayload,
      })
      .where(eq(schema.steps.runId, runId));
    await tx
      .update(schema.events)
      .set({
        eventData: nullPayload,
        eventDataJson: nullPayload,
      })
      .where(eq(schema.events.runId, runId));
    await tx
      .update(schema.hooks)
      .set({
        metadata: nullPayload,
        metadataJson: nullPayload,
        resumeContext: nullPayload,
      })
      .where(eq(schema.hooks.runId, runId));
    await tx
      .update(schema.streams)
      .set({ chunkData: Buffer.alloc(0) })
      .where(eq(schema.streams.runId, runId));
    await tx.delete(schema.snapshots).where(eq(schema.snapshots.runId, runId));
    await tx.delete(schema.streamWriteLocks).where(eq(schema.streamWriteLocks.runId, runId));
    await tx.delete(schema.pendingPurges).where(eq(schema.pendingPurges.runId, runId));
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
        .select({ runId: schema.pendingPurges.runId })
        .from(schema.pendingPurges)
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
  rows: (typeof schema.events.$inferSelect)[],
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
          .select({ runId: schema.runs.runId })
          .from(schema.runs)
          .where(
            and(
              inArray(schema.runs.runId, [...new Set(missing.map((row) => row.runId))]),
              isNotNull(schema.runs.expiredAt),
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
  const { events } = schema;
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

/** Payload columns stripped for `resolveData: 'none'`. Legacy `errorJson` is
 * projected out everywhere: v5 entity errors live in the CBOR column. */
const DATA_COLUMNS = ['input', 'inputJson', 'output', 'outputJson'];

/** `resolveData: 'none'` callers discard input/output, so these projections
 * keep the payload columns inside MySQL rather than reading them across the
 * wire and stripping them in JS. Derived from the live table definition so a
 * new column cannot silently reintroduce the blob. */
function columnsWithoutData<T extends object>(table: T) {
  const cols: Record<string, unknown> = { ...getTableColumns(table as any) };
  for (const c of DATA_COLUMNS) delete cols[c];
  return cols as any;
}
const runColumnsWithoutData = columnsWithoutData(schema.runs);
delete runColumnsWithoutData.dynamicWorkflowCode;
const stepColumnsWithoutData = columnsWithoutData(schema.steps);

/** Rows whose owning run is terminal (correlated subquery for hook queries). */
function ownerRunIsTerminalSubquery(drizzle: Drizzle) {
  return drizzle
    .select({ runId: schema.runs.runId })
    .from(schema.runs)
    .where(
      and(
        eq(schema.runs.runId, schema.hooks.runId),
        inArray(schema.runs.status, [...TERMINAL_WORKFLOW_RUN_STATUSES]),
      ),
    );
}

export function createSnapshotsStorage(
  drizzle: Drizzle,
): NonNullable<Storage['experimental_snapshots']> {
  const { runs, snapshots } = schema;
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
          .onDuplicateKeyUpdate({ set: { data: envelope } });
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

export function createRunsStorage(drizzle: Drizzle): Storage['runs'] {
  const runs = schema.runs;

  const getRun = (async (id: string, params?: GetWorkflowRunParams) => {
    const [value] = await drizzle
      .select(params?.resolveData === 'none' ? runColumnsWithoutData : undefined)
      .from(runs)
      .where(eq(runs.runId, id))
      .limit(1);
    if (!value) {
      throw new WorkflowRunNotFoundError(id);
    }
    applyCborFallback(value);
    const parsed = WorkflowRunSchema.parse(compact(value));
    const resolveData = params?.resolveData ?? 'all';
    return filterRunData(parsed, resolveData);
  }) as Storage['runs']['get'];

  return {
    get: getRun,
    /** Long poll for a terminal run status via bounded re-reads. MySQL has no
     * push channel, so the backstop poll interval IS the mechanism. */
    waitForTerminalStatus: (async (id: string, params?: WaitForTerminalRunStatusParams) => {
      const deadline = Date.now() + (params?.timeoutMs ?? 0);
      while (true) {
        const run = await getRun(id, params);
        if (isTerminalWorkflowRunStatus(run.status)) return run;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0 || params?.signal?.aborted) return run;
        await sleep(Math.min(remainingMs, getRunStatusPollIntervalMs()));
      }
    }) as NonNullable<Storage['runs']['waitForTerminalStatus']>,
    getMany: (async (ids: readonly string[], params?: GetWorkflowRunParams) => {
      const uniqueIds = [...new Set(ids)];
      if (uniqueIds.length === 0) {
        return [];
      }
      const values = await drizzle
        .select(params?.resolveData === 'none' ? runColumnsWithoutData : undefined)
        .from(runs)
        .where(inArray(runs.runId, uniqueIds));
      const resolveData = params?.resolveData ?? 'all';
      const runsById = new Map(
        values.map((value) => {
          applyCborFallback(value);
          const parsed = WorkflowRunSchema.parse(compact(value));
          return [parsed.runId, filterRunData(parsed, resolveData)];
        }),
      );
      return ids.map((id) => runsById.get(id) ?? null);
    }) as NonNullable<Storage['runs']['getMany']>,
    list: (async (params?: ListWorkflowRunsParams) => {
      const limit = params?.pagination?.limit ?? 20;
      const fromCursor = params?.pagination?.cursor;

      const all = await drizzle
        .select(params?.resolveData === 'none' ? runColumnsWithoutData : undefined)
        .from(runs)
        .where(
          and(
            map(fromCursor, (c: string) => lt(runs.runId, c)),
            map(params?.workflowName, (wf: string) => eq(runs.workflowName, wf)),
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
        data: values.map((v) => {
          applyCborFallback(v);
          const parsed = WorkflowRunSchema.parse(compact(v));
          return filterRunData(parsed, resolveData);
        }),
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
      // Load existing keys so the shared validator produces precise errors;
      // the authoritative cap enforcement is the guarded UPDATE below.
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
        existing.specVersion !== null &&
        existing.specVersion > SPEC_VERSION_SINGLE_ORCHESTRATOR
      ) {
        throw new RunNotSupportedError(existing.specVersion, SPEC_VERSION_SINGLE_ORCHESTRATOR);
      }
      validateAttributeChanges(changes, {
        existingKeys: Object.keys(existing.attributes ?? {}),
        allowReservedAttributes: options?.allowReservedAttributes,
      });
      const expr = attributesMergeExpr(changes);
      // Cap check folded into WHERE so two writers at the boundary cannot
      // both slip past; JSON_LENGTH of an object is its key count.
      const [updated] = await drizzle
        .update(runs)
        .set({ attributes: expr, updatedAt: new Date() })
        .where(and(eq(runs.runId, runId), sql`JSON_LENGTH(${expr}) <= ${ATTRIBUTE_MAX_PER_RUN}`));
      if (updated.affectedRows === 0) {
        const [stillThere] = await drizzle
          .select({ runId: runs.runId })
          .from(runs)
          .where(eq(runs.runId, runId))
          .limit(1);
        if (!stillThere) {
          throw new WorkflowRunNotFoundError(runId);
        }
        throw new AttributeValidationError(
          `Run attribute count would exceed limit ${ATTRIBUTE_MAX_PER_RUN} after concurrent write`,
        );
      }
      const [after] = await drizzle
        .select({ attributes: runs.attributes })
        .from(runs)
        .where(eq(runs.runId, runId))
        .limit(1);
      if (!after) {
        throw new WorkflowRunNotFoundError(runId);
      }
      return { attributes: after.attributes ?? {} };
    },
  };
}

/** Folds attribute changes into one SQL expression: sets nest into JSON_SET,
 * removes into JSON_REMOVE. JSON_QUOTE keys the path safely. */
function attributesMergeExpr(changes: readonly { key: string; value: string | null }[]): SQL {
  let expr = sql`COALESCE(${schema.runs.attributes}, JSON_OBJECT())`;
  for (const { key, value } of changes) {
    expr =
      value === null
        ? sql`JSON_REMOVE(${expr}, CONCAT('$.', JSON_QUOTE(${key})))`
        : sql`JSON_SET(${expr}, CONCAT('$.', JSON_QUOTE(${key})), ${value})`;
  }
  return expr;
}

function map<T, R>(obj: T | null | undefined, fn: (v: T) => R): undefined | R {
  return obj ? fn(obj) : undefined;
}

/**
 * Handle events for legacy runs (pre-event-sourcing, specVersion <= 1):
 * run_cancelled skips event storage and updates the run directly;
 * wait_completed / hook_received store the event only; everything else is
 * unsupported. A run this old is ULID-numbered by definition, so the id is
 * minted rather than read from a slot marker the run cannot have.
 */
async function handleLegacyEvent(
  drizzle: Drizzle,
  runId: string,
  eventId: string,
  data: CreateEventRequest,
  currentRun: { specVersion: number | null },
  params: CreateEventParams | undefined,
): Promise<EventResult> {
  const resolveData = params?.resolveData ?? 'all';
  switch (data.eventType) {
    case 'run_cancelled': {
      const now = new Date();
      await drizzle
        .update(schema.runs)
        .set({ status: 'cancelled', completedAt: now, updatedAt: now })
        .where(eq(schema.runs.runId, runId));
      await Promise.all([
        drizzle.delete(schema.hooks).where(eq(schema.hooks.runId, runId)),
        drizzle.delete(schema.waits).where(eq(schema.waits.runId, runId)),
      ]);
      const [updatedRun] = await drizzle
        .select()
        .from(schema.runs)
        .where(eq(schema.runs.runId, runId))
        .limit(1);
      return {
        run: updatedRun ? (compact(applyCborFallback(updatedRun)) as WorkflowRun) : undefined,
      };
    }
    case 'wait_completed':
    case 'hook_received': {
      return drizzle.transaction(async (tx) => {
        const [runRow] = await tx
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(eq(schema.runs.runId, runId))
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
      throw new Error(
        `Event type '${data.eventType}' not supported for legacy runs ` +
          `(specVersion: ${currentRun.specVersion || 'undefined'}). ` +
          `Please upgrade @workflow packages.`,
      );
  }
}

async function lockHookToken(tx: DrizzleOrTx, token: string): Promise<void> {
  await tx
    .insert(schema.hookTokenLocks)
    .values({ token })
    .onDuplicateKeyUpdate({ set: { token: sql`${schema.hookTokenLocks.token}` } });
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
  const { startHookAdmissions: admissions, hooks, runs } = schema;
  await tx
    .insert(admissions)
    .values({ runId, token: request.token, decision: 'pending' })
    .onDuplicateKeyUpdate({ set: { runId: sql`${admissions.runId}` } });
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
        or(gt(hooks.tokenRetentionUntil, sql`now(3)`), notExists(ownerIsTerminal)),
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
        or(isNull(hooks.tokenRetentionUntil), lte(hooks.tokenRetentionUntil, sql`now(3)`)),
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
  const hookRetentionLimitMs = getHookRetentionLimitMs();
  const ulid = monotonicFactory();
  const events = schema.events;
  const maxEvents = resolveMaxEventsPerRun(options.maxEventsPerRun);

  const terminalStepStatuses = [...TERMINAL_STEP_STATUSES];
  const hookRetentionEnded = or(
    isNull(schema.hooks.tokenRetentionUntil),
    lte(schema.hooks.tokenRetentionUntil, sql`NOW(3)`),
  );

  async function fetchRun(
    db: DrizzleOrTx,
    runId: string,
    resolveData: ResolveData = 'all',
  ): Promise<WorkflowRun | undefined> {
    const [value] = await db
      .select(resolveData === 'none' ? runColumnsWithoutData : undefined)
      .from(schema.runs)
      .where(eq(schema.runs.runId, runId))
      .limit(1);
    if (!value) return undefined;
    applyCborFallback(value);
    return compact(value) as WorkflowRun;
  }

  async function fetchStep(
    db: DrizzleOrTx,
    runId: string,
    stepId: string,
    resolveData: ResolveData = 'all',
  ): Promise<Step | undefined> {
    const [value] = await db
      .select(resolveData === 'none' ? stepColumnsWithoutData : undefined)
      .from(schema.steps)
      .where(and(eq(schema.steps.runId, runId), eq(schema.steps.stepId, stepId)))
      .limit(1);
    if (!value) return undefined;
    applyCborFallbackStep(value);
    return compact(value) as Step;
  }

  /** Root-level event append: opens its own READ COMMITTED transaction so the
   * allocation loop and its read-back share one pinned connection. */
  const createInternal = async (
    runId: string | null,
    data: RunCreatedEventRequest | CreateEventRequest,
    params?: CreateEventParams,
    fence?: { tx: Transaction; allocated: number; purge: boolean },
  ): Promise<EventResult> => {
    if (
      data.eventType === 'hook_created' &&
      data.eventData.tokenRetentionUntil !== undefined &&
      data.eventData.tokenRetentionUntil.getTime() > Date.now() + hookRetentionLimitMs
    ) {
      throw new WorkflowWorldError(
        `Hook minimum retention cannot exceed ${hookRetentionLimitMs / DAY_MS} days in the MySQL World.`,
        { status: 400 },
      );
    }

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

    async function append(tx: DrizzleOrTx, row: EventRowInsert) {
      const forThisRun = fence && row.runId === effectiveRunId;
      const inserted = await insertEventRow(tx, {
        ...row,
        createdAt: forThisRun ? params?.occurredAt : undefined,
      });
      if (inserted && forThisRun) fence.allocated++;
      return inserted;
    }

    function appendEvent(values: EventRowInsert) {
      return transact((tx) => append(tx, values));
    }

    // Lazy: a legacy run mints a ULID, a slot run gets the slot expression.
    const getEventId = async (conn: DrizzleOrTx = db): Promise<string | SQL> =>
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
          parsed.data.token.length > 255 ||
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
              status: schema.runs.status,
              specVersion: schema.runs.specVersion,
              attributes: schema.runs.attributes,
              expiredAt: schema.runs.expiredAt,
            })
            .from(schema.runs)
            .where(eq(schema.runs.runId, effectiveRunId))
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
          currentRun,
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
          status: schema.steps.status,
          startedAt: schema.steps.startedAt,
          retryAfter: schema.steps.retryAfter,
        })
        .from(schema.steps)
        .where(
          and(eq(schema.steps.runId, effectiveRunId), eq(schema.steps.stepId, data.correlationId)),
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
                  .select({ runId: schema.hooks.runId, hookId: schema.hooks.hookId })
                  .from(schema.hooks)
                  .where(eq(schema.hooks.token, token))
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
        .select({ hookId: schema.hooks.hookId })
        .from(schema.hooks)
        .where(
          and(eq(schema.hooks.runId, effectiveRunId), eq(schema.hooks.hookId, data.correlationId)),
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
          status: schema.runs.status,
          attributes: schema.runs.attributes,
          expiredAt: schema.runs.expiredAt,
        })
        .from(schema.runs)
        .where(eq(schema.runs.runId, effectiveRunId))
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
        try {
          await tx.insert(schema.runs).values({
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
          });
        } catch (error: unknown) {
          if (isDuplicateKeyError(error, 'workflow_runs.PRIMARY')) {
            // The resilient start path may have won a TOCTOU race. Surface
            // the conflict: start() treats EntityConflictError as benign,
            // and falling through would append a duplicate run_created.
            throw new EntityConflictError(`Workflow run "${effectiveRunId}" already exists`);
          }
          throw error;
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
          try {
            await tx.insert(schema.runs).values({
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
            });
            eventId = await openEventSlots(tx, effectiveRunId);
          } catch (error) {
            if (!isDuplicateKeyError(error, 'workflow_runs.PRIMARY')) throw error;
          }
          if (eventId) {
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
          .update(schema.runs)
          .set({
            status: 'running',
            startedAt: now,
            dynamicWorkflowCode: start?.dynamicWorkflowCode,
          })
          .where(eq(schema.runs.runId, effectiveRunId));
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
        const outcome: MySqlUpdateSetSource<typeof schema.runs> =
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
          .update(schema.runs)
          .set({ ...outcome, completedAt: now })
          .where(eq(schema.runs.runId, effectiveRunId));
        await tx
          .delete(schema.hooks)
          .where(and(eq(schema.hooks.runId, effectiveRunId), hookRetentionEnded));
        await tx.delete(schema.snapshots).where(eq(schema.snapshots.runId, effectiveRunId));
        await tx.delete(schema.waits).where(eq(schema.waits.runId, effectiveRunId));
        if (purge) {
          await tx.insert(schema.pendingPurges).values({ runId: effectiveRunId });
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
        const expr = attributesMergeExpr(changes);
        const [updated] = await tx
          .update(schema.runs)
          .set({ attributes: expr, updatedAt: now })
          .where(
            and(
              eq(schema.runs.runId, effectiveRunId),
              sql`JSON_LENGTH(${expr}) <= ${ATTRIBUTE_MAX_PER_RUN}`,
            ),
          );
        if (updated.affectedRows === 0) {
          const [stillExists] = await tx
            .select({ runId: schema.runs.runId })
            .from(schema.runs)
            .where(eq(schema.runs.runId, effectiveRunId))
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
          try {
            await tx.insert(schema.steps).values({
              runId: effectiveRunId,
              stepId: data.correlationId!,
              stepName: started.stepName,
              input: started.input as SerializedContent,
              status: 'pending',
              attempt: 0,
              specVersion: effectiveSpecVersion,
            });
          } catch (error: unknown) {
            if (isDuplicateKeyError(error, 'workflow_steps.PRIMARY')) {
              throw new EntityConflictError(`Step "${data.correlationId}" already created`);
            }
            throw error;
          }
          // Replay must observe step_created before step_started; both ride
          // this transaction so neither side of the materialization can be
          // left behind alone.
          try {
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
          } catch (error: unknown) {
            // A concurrent writer already published this step_created. The
            // event exists either way, which is all this write was for.
            if (!isDuplicateKeyError(error, 'workflow_events_entity_creation_unique')) {
              throw error;
            }
          }
          stepCreatedLazily = true;
        }

        const [lockedStep] = await tx
          .select({ retryAfter: schema.steps.retryAfter })
          .from(schema.steps)
          .where(
            and(
              eq(schema.steps.runId, effectiveRunId),
              eq(schema.steps.stepId, data.correlationId),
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
          .update(schema.steps)
          .set({
            status: 'running',
            attempt: sql`${schema.steps.attempt} + 1`,
            // COALESCE preserves the first-start timestamp across retries.
            startedAt: sql`COALESCE(${schema.steps.startedAt}, ${toUtcSqlTimestamp(now)})`,
            retryAfter: null,
          })
          .where(
            and(
              eq(schema.steps.runId, effectiveRunId),
              eq(schema.steps.stepId, data.correlationId!),
              notInArray(schema.steps.status, terminalStepStatuses),
            ),
          );
        if (updated.affectedRows === 0) {
          const [existing] = await tx
            .select({ status: schema.steps.status })
            .from(schema.steps)
            .where(
              and(
                eq(schema.steps.runId, effectiveRunId),
                eq(schema.steps.stepId, data.correlationId!),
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
        const outcome: MySqlUpdateSetSource<typeof schema.steps> =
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
          .update(schema.steps)
          .set(outcome)
          .where(
            and(
              eq(schema.steps.runId, effectiveRunId),
              eq(schema.steps.stepId, stepId),
              notInArray(schema.steps.status, terminalStepStatuses),
            ),
          );
        if (updated.affectedRows === 0) {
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
          .select({ runId: schema.hooks.runId })
          .from(schema.hooks)
          .where(eq(schema.hooks.token, request.token))
          .orderBy(schema.hooks.createdAt, schema.hooks.hookId)
          .limit(1);
        const owners = [...new Set([effectiveRunId, candidate?.runId ?? effectiveRunId])].sort();
        const lockedRuns = new Map<string, typeof schema.runs.$inferSelect>();
        for (const id of owners) {
          const [row] = await tx
            .select()
            .from(schema.runs)
            .where(eq(schema.runs.runId, id))
            .for('update');
          if (row) lockedRuns.set(id, row);
        }
        const owner = lockedRuns.get(effectiveRunId);
        if (owner && isTerminalWorkflowRunStatus(owner.status)) {
          throw new EntityConflictError(`Cannot create a hook on terminal run "${effectiveRunId}"`);
        }
        const [tokenOwner] = await tx
          .select()
          .from(schema.hooks)
          .where(eq(schema.hooks.token, request.token))
          .orderBy(schema.hooks.createdAt, schema.hooks.hookId)
          .limit(1)
          .for('update');
        let existing: typeof schema.hooks.$inferSelect | undefined = tokenOwner;
        const victim = existing && lockedRuns.get(existing.runId);
        const victimTerminal = victim && isTerminalWorkflowRunStatus(victim.status);
        if (
          existing &&
          victimTerminal &&
          (existing.tokenRetentionUntil?.getTime() ?? 0) <= now.getTime()
        ) {
          await tx.delete(schema.hooks).where(eq(schema.hooks.hookId, existing.hookId));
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
            await tx.delete(schema.hooks).where(eq(schema.hooks.hookId, existing.hookId));
            storedEventData = { ...request, forceClaimedFrom: claimedFrom };
          }
        }
        if (eventType === 'hook_created' && !hook) {
          try {
            await tx.insert(schema.hooks).values({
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
            });
          } catch (error) {
            if (isDuplicateKeyError(error, 'workflow_hooks.PRIMARY')) {
              throw new EntityConflictError(`Hook "${hookId}" already created`);
            }
            throw error;
          }
          const [row] = await tx.select().from(schema.hooks).where(eq(schema.hooks.hookId, hookId));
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
          .delete(schema.hooks)
          .where(
            and(eq(schema.hooks.runId, effectiveRunId), eq(schema.hooks.hookId, disposedHookId)),
          );
        if (deleted.affectedRows === 0) {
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
          .select({ status: schema.runs.status })
          .from(schema.runs)
          .where(eq(schema.runs.runId, effectiveRunId))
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
            .select({ hookId: schema.hooks.hookId })
            .from(schema.hooks)
            .where(
              and(
                eq(schema.hooks.runId, effectiveRunId),
                eq(schema.hooks.hookId, data.correlationId),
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
        try {
          await tx.insert(schema.waits).values({
            waitId,
            runId: effectiveRunId,
            status: 'waiting',
            resumeAt: data.eventData?.resumeAt,
            specVersion: effectiveSpecVersion,
          });
        } catch (error: unknown) {
          if (isDuplicateKeyError(error, 'workflow_waits.PRIMARY')) {
            throw new EntityConflictError(`Wait "${data.correlationId}" already exists`);
          }
          throw error;
        }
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
          .update(schema.waits)
          .set({ status: 'completed', completedAt: now })
          .where(and(eq(schema.waits.waitId, waitId), eq(schema.waits.status, 'waiting')));
        if (updated.affectedRows === 0) {
          const [existing] = await tx
            .select({ status: schema.waits.status })
            .from(schema.waits)
            .where(eq(schema.waits.waitId, waitId))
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
      const [row] = await conn
        .select()
        .from(schema.waits)
        .where(eq(schema.waits.waitId, waitId))
        .limit(1);
      if (!row) return undefined;
      return {
        waitId: row.waitId,
        runId: row.runId,
        status: row.status,
        resumeAt: row.resumeAt ?? undefined,
        completedAt: row.completedAt ?? undefined,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        specVersion: row.specVersion ?? undefined,
      };
    }

    // Generic event insert for every path that has not written one yet.
    try {
      if (!value) {
        let inserted: InsertedEventRow | undefined;
        if (data.eventType === 'step_created') {
          // Step + event commit atomically; a crash cannot leave a mutated
          // entity without the corresponding event.
          const created = await transact(async (tx) => {
            await lockRun(tx, { required: false, lock: 'share' });
            let stepValue: Step | undefined;
            try {
              await tx.insert(schema.steps).values({
                runId: effectiveRunId,
                stepId: data.correlationId!,
                stepName: data.eventData.stepName,
                input: data.eventData.input as SerializedContent,
                status: 'pending',
                attempt: 0,
                specVersion: effectiveSpecVersion,
              });
            } catch (error: unknown) {
              if (!isDuplicateKeyError(error, 'workflow_steps.PRIMARY')) {
                throw error;
              }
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
        isDuplicateKeyError(error, 'workflow_events_entity_creation_unique')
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
    const { eventSlots, inBandFences } = schema;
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
    const fences = schema.inBandFences;
    // The fence precedes entity locks. Out-of-band writes never take it.
    await tx
      .insert(fences)
      .values({ runId, seqInBand: IN_BAND_SEQ_AT_RUN_CREATION })
      .onDuplicateKeyUpdate({ set: { runId: sql`${fences.runId}` } });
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

    const fences = schema.inBandFences;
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
        .select({ runId: schema.runs.runId })
        .from(schema.runs)
        .where(eq(schema.runs.runId, runId))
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
        const fences = schema.inBandFences;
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
  const hooks = schema.hooks;
  const ownerRunIsTerminal = ownerRunIsTerminalSubquery(drizzle);
  // A hook is readable while its run lives or its retention holds its token.
  const available = or(gt(hooks.tokenRetentionUntil, sql`NOW(3)`), notExists(ownerRunIsTerminal));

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
      value.metadata ||= value.metadataJson;
      const parsed = HookSchema.parse(compact(value));
      parsed.isWebhook ??= true;
      const resolveData = params?.resolveData ?? 'all';
      return filterHookData(parsed, resolveData);
    },
    async getByToken(token, params) {
      const [value] = await drizzle
        .select()
        .from(hooks)
        .where(and(eq(hooks.token, token), available))
        .limit(1);
      if (!value) {
        throw new HookNotFoundError(token);
      }
      value.metadata ||= value.metadataJson;
      const parsed = HookSchema.parse(compact(value));
      parsed.isWebhook ??= true;
      const resolveData = params?.resolveData ?? 'all';
      return filterHookData(parsed, resolveData);
    },
    async list(params: ListHooksParams) {
      const limit = params?.pagination?.limit ?? 100;
      const fromCursor = params?.pagination?.cursor;
      const sortOrder = params?.pagination?.sortOrder ?? 'asc';
      const cursorFn = sortOrder === 'asc' ? gt : lt;
      const orderBy = sortOrder === 'asc' ? hooks.hookId : desc(hooks.hookId);
      const all = await drizzle
        .select()
        .from(hooks)
        .where(
          and(
            available,
            map(params.runId, (id: string) => eq(hooks.runId, id)),
            map(fromCursor, (c: string) => cursorFn(hooks.hookId, c)),
          ),
        )
        .orderBy(orderBy)
        .limit(limit + 1);
      const values = all.slice(0, limit);
      const hasMore = all.length > limit;

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => {
          v.metadata ||= v.metadataJson;
          const parsed = HookSchema.parse(compact(v));
          return filterHookData(parsed, resolveData);
        }),
        cursor: values.at(-1)?.hookId ?? null,
        hasMore,
      };
    },
  };
}

export function createStepsStorage(drizzle: Drizzle): Storage['steps'] {
  const steps = schema.steps;

  return {
    get: (async (runId: string, stepId: string, params?: any) => {
      const [value] = await drizzle
        .select(params?.resolveData === 'none' ? stepColumnsWithoutData : undefined)
        .from(steps)
        .where(and(eq(steps.runId, runId), eq(steps.stepId, stepId)))
        .limit(1);

      if (!value) {
        throw new WorkflowWorldError(`Step not found: ${stepId}`, {
          status: 404,
        });
      }
      applyCborFallbackStep(value);
      const parsed = StepSchema.parse(compact(value));
      const resolveData = params?.resolveData ?? 'all';
      return filterStepData(parsed, resolveData);
    }) as Storage['steps']['get'],
    list: (async (params: any) => {
      const limit = params?.pagination?.limit ?? 20;
      const fromCursor = params?.pagination?.cursor;

      const all = await drizzle
        .select(params?.resolveData === 'none' ? stepColumnsWithoutData : undefined)
        .from(steps)
        .where(
          and(
            eq(steps.runId, params.runId),
            map(fromCursor, (c: string) => lt(steps.stepId, c)),
          ),
        )
        .orderBy(desc(steps.stepId))
        .limit(limit + 1);
      const values = all.slice(0, limit);
      const hasMore = all.length > limit;

      const resolveData = params?.resolveData ?? 'all';
      return {
        data: values.map((v) => {
          applyCborFallbackStep(v);
          const parsed = StepSchema.parse(compact(v));
          return filterStepData(parsed, resolveData);
        }),
        hasMore,
        cursor: values.at(-1)?.stepId ?? null,
      };
    }) as Storage['steps']['list'],
  };
}

export function createStorage(drizzle: Drizzle, options: EventsStorageOptions = {}): Storage {
  return {
    runs: createRunsStorage(drizzle),
    experimental_snapshots: createSnapshotsStorage(drizzle),
    events: createEventsStorage(drizzle, options),
    hooks: createHooksStorage(drizzle),
    steps: createStepsStorage(drizzle),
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
