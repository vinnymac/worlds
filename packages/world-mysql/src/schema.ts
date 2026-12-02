import {
  type Event,
  type Hook,
  type SerializedData,
  type Step,
  StepStatusSchema,
  type Wait,
  WaitStatusSchema,
  type WorkflowRun,
  WorkflowRunStatusSchema,
} from '@workflow/world';
import {
  bigint,
  boolean,
  customType,
  index,
  int,
  json,
  mysqlEnum,
  mysqlSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  varbinary,
  varchar,
} from 'drizzle-orm/mysql-core';
import { Cbor, type Cborized } from './cbor.js';

function mustBeMoreThanOne<T>(t: T[]) {
  return t as [T, ...T[]];
}

const runStatusValues = mustBeMoreThanOne(WorkflowRunStatusSchema.options);
const stepStatusValues = mustBeMoreThanOne(StepStatusSchema.options);
const waitStatusValues = mustBeMoreThanOne(WaitStatusSchema.options);

/**
 * A mapped type that converts all properties of T to Drizzle ORM column definitions,
 * marking them as not nullable if they are not optional in T.
 */
type DrizzlishOfType<T extends object> = {
  [key in keyof T]-?: undefined extends T[key]
    ? { _: { notNull: boolean } }
    : { _: { notNull: true } };
};

/**
 * Sadly we do `any[]` right now
 */
export type SerializedContent = any[];

export const schema = mysqlSchema('workflow');

export const runs = schema.table(
  'workflow_runs',
  {
    runId: varchar('id', { length: 255 }).primaryKey(),
    /** @deprecated */
    outputJson: json('output').$type<SerializedContent>(),
    output: Cbor<SerializedContent>()('output_cbor'),
    deploymentId: varchar('deployment_id', { length: 255 }).notNull(),
    status: mysqlEnum('status', runStatusValues).notNull(),
    workflowName: varchar('name', { length: 255 }).notNull(),
    /** @deprecated */
    executionContextJson: json('execution_context').$type<Record<string, any>>(),
    executionContext: Cbor<Record<string, any>>()('execution_context_cbor'),
    /** @deprecated */
    inputJson: json('input').$type<SerializedContent>(),
    input: Cbor<unknown>()('input_cbor'),
    /** @deprecated legacy JSON-stringified StructuredError */
    errorJson: text('error'),
    /** run_failed thrown value, serialized (dehydrateRunError), CBOR-wrapped. */
    error: Cbor<SerializedData>()('error_cbor'),
    /** Plaintext error category (USER_ERROR, ...) from run_failed. */
    errorCode: varchar('error_code', { length: 255 }),
    /** Plaintext string-string run metadata (`setAttributes()`), merged SQL-side. */
    attributes: json('attributes').$type<Record<string, string>>().default({}).notNull(),
    /** Run's X25519 public key (base64), stamped at creation. Not secret. */
    encryptionPublicKey: varchar('encryption_public_key', { length: 255 }),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { fsp: 3 })
      .defaultNow()
      .$onUpdateFn(() => new Date())
      .notNull(),
    completedAt: timestamp('completed_at', { fsp: 3 }),
    startedAt: timestamp('started_at', { fsp: 3 }),
    specVersion: int('spec_version'),
    dynamicWorkflowCode: Cbor<WorkflowRun['dynamicWorkflowCode']>()('dynamic_workflow_code'),
    startHook: Cbor<NonNullable<WorkflowRun['startHook']>>()('start_hook'),
    expiredAt: timestamp('expired_at', { fsp: 3 }),
  } satisfies DrizzlishOfType<
    Cborized<
      Omit<WorkflowRun, 'input'> & { input?: unknown },
      'input' | 'output' | 'executionContext' | 'error'
    >
  >,
  (tb) => [
    index('idx_workflow_runs_name').on(tb.workflowName),
    index('idx_workflow_runs_status').on(tb.status),
  ],
);

export const pendingPurges = schema.table('workflow_pending_purges', {
  runId: varchar('run_id', { length: 255 }).primaryKey(),
});

export const events = schema.table(
  'workflow_events',
  {
    eventId: varchar('id', { length: 255 }).notNull(),
    eventType: varchar('type', { length: 255 }).$type<Event['eventType']>().notNull(),
    correlationId: varchar('correlation_id', { length: 255 }),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
    occurredAt: timestamp('occurred_at', { fsp: 3 }),
    runId: varchar('run_id', { length: 255 }).notNull(),
    /** @deprecated */
    eventDataJson: json('payload'),
    eventData: Cbor<unknown>()('payload_cbor'),
    specVersion: int('spec_version'),
    resumeId: varbinary('resume_id', { length: 1020 }),
    resumePayloadDigest: varchar('resume_payload_digest', { length: 255 }),
  } satisfies DrizzlishOfType<
    Cborized<Event & { eventData?: undefined }, 'eventData'> & { resumePayloadDigest?: string }
  >,
  (tb) => [
    // Event ids are per-run slot positions, so `evnt_...0001` exists once per
    // run and is only unique together with its run. Legacy runs keep
    // globally-unique ULIDs, which this key also admits. The key leads with
    // runId, so it also serves every by-run lookup and range scan.
    primaryKey({ columns: [tb.runId, tb.eventId] }),
    uniqueIndex('workflow_events_resume_unique').on(tb.runId, tb.resumeId),
    index('idx_workflow_events_correlation_id').on(tb.correlationId),
    // The entity-creation unique guard (step_created / hook_created /
    // wait_created / attr_set once per (run, correlation)) lives in
    // migrations 0004/0005 as a functional index; MySQL drizzle cannot
    // express the NULL-exempting CASE key part.
  ],
);

/**
 * Which runs are slot-numbered. A row exists iff the run is; its absence is
 * the "this run predates slots, keep minting ULIDs" signal. A marker, not a
 * counter: positions are allocated by the insert that occupies them.
 */
export const eventSlots = schema.table('workflow_event_slots', {
  runId: varchar('run_id', { length: 255 }).primaryKey(),
});

export const steps = schema.table(
  'workflow_steps',
  {
    runId: varchar('run_id', { length: 255 }).notNull(),
    stepId: varchar('step_id', { length: 255 }).primaryKey(),
    stepName: varchar('step_name', { length: 255 }).notNull(),
    status: mysqlEnum('status', stepStatusValues).notNull(),
    /** @deprecated */
    inputJson: json('input').$type<SerializedContent>(),
    input: Cbor<SerializedContent>()('input_cbor'),
    /** @deprecated we stream binary data */
    outputJson: json('output').$type<SerializedContent>(),
    output: Cbor<SerializedContent>()('output_cbor'),
    /** @deprecated legacy JSON-stringified StructuredError */
    errorJson: text('error'),
    /** step_failed / step_retrying thrown value, serialized, CBOR-wrapped. */
    error: Cbor<SerializedData>()('error_cbor'),
    attempt: int('attempt').notNull(),
    startedAt: timestamp('started_at', { fsp: 3 }),
    completedAt: timestamp('completed_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { fsp: 3 })
      .defaultNow()
      .$onUpdateFn(() => new Date())
      .notNull(),
    retryAfter: timestamp('retry_after', { fsp: 3 }),
    specVersion: int('spec_version'),
  } satisfies DrizzlishOfType<
    Cborized<Omit<Step, 'input'> & { input?: unknown }, 'output' | 'input' | 'error'>
  >,
  (tb) => [
    index('idx_workflow_steps_run_id').on(tb.runId),
    index('idx_workflow_steps_status').on(tb.status),
  ],
);

export const hookTokenLocks = schema.table('workflow_hook_token_locks', {
  token: varchar('token', { length: 255 }).primaryKey(),
});

export const rateLimits = schema.table(
  'workflow_rate_limits',
  {
    scope: varchar('scope', { length: 64 }).notNull(),
    key: varchar('key', { length: 64 }).notNull(),
    tatUs: bigint('tat_us', { mode: 'number' }),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.key] }),
    index('idx_workflow_rate_limits_expiry').on(table.scope, table.tatUs),
  ],
);

export const inBandFences = schema.table('workflow_in_band_fences', {
  runId: varchar('run_id', { length: 255 }).primaryKey(),
  seqInBand: int('seq_in_band').notNull(),
});

export const startHookAdmissions = schema.table(
  'workflow_start_hook_admissions',
  {
    runId: varchar('run_id', { length: 255 }).primaryKey(),
    token: varchar('token', { length: 255 }).notNull(),
    decision: varchar('decision', { length: 255 })
      .$type<'pending' | 'accepted' | 'rejected'>()
      .notNull(),
    conflictingRunId: varchar('conflicting_run_id', { length: 255 }),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
  },
  (table) => [index('idx_workflow_start_hook_admissions_created_at').on(table.createdAt)],
);

export const hooks = schema.table(
  'workflow_hooks',
  {
    runId: varchar('run_id', { length: 255 }).notNull(),
    hookId: varchar('hook_id', { length: 255 }).primaryKey(),
    token: varchar('token', { length: 255 }).notNull(),
    ownerId: varchar('owner_id', { length: 255 }).notNull(),
    projectId: varchar('project_id', { length: 255 }).notNull(),
    environment: varchar('environment', { length: 255 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
    tokenRetentionUntil: timestamp('token_retention_until', { fsp: 3 }),
    /** @deprecated */
    metadataJson: json('metadata').$type<SerializedContent>(),
    metadata: Cbor<unknown>()('metadata_cbor'),
    specVersion: int('spec_version'),
    isWebhook: boolean('is_webhook'),
    isSystem: boolean('is_system').default(false),
    // Server-synthesized resume slice. Not carried by hook_created, so this
    // backend leaves it null; reads fall back to runs.get.
    claimedFrom: Cbor<NonNullable<Hook['claimedFrom']>>()('claimed_from'),
    resumeContext: Cbor<NonNullable<Hook['resumeContext']>>()('resume_context'),
    // `resumeCapabilities` is response-only (attested fresh per by-token
    // lookup, never persisted), so it must not become a column.
  } satisfies DrizzlishOfType<Cborized<Omit<Hook, 'resumeCapabilities'>, 'metadata'>>,
  (tb) => [
    index('idx_workflow_hooks_run_id').on(tb.runId),
    index('idx_workflow_hooks_token').on(tb.token),
  ],
);

export const waits = schema.table(
  'workflow_waits',
  {
    waitId: varchar('wait_id', { length: 255 }).primaryKey(),
    runId: varchar('run_id', { length: 255 }).notNull(),
    status: mysqlEnum('status', waitStatusValues).notNull(),
    resumeAt: timestamp('resume_at', { fsp: 3 }),
    completedAt: timestamp('completed_at', { fsp: 3 }),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { fsp: 3 })
      .defaultNow()
      .$onUpdateFn(() => new Date())
      .notNull(),
    specVersion: int('spec_version'),
  } satisfies DrizzlishOfType<Wait>,
  (tb) => [index('idx_workflow_waits_run_id').on(tb.runId)],
);

const blob = customType<{ data: Buffer; notNull: false; default: false }>({
  dataType() {
    return 'mediumblob';
  },
});

export const snapshots = schema.table('workflow_snapshots', {
  runId: varchar('run_id', { length: 255 }).primaryKey(),
  data: blob('data').notNull(),
});

export const streamWriteLocks = schema.table(
  'workflow_stream_write_locks',
  {
    runId: varchar('run_id', { length: 255 }).notNull(),
    streamId: varchar('stream_id', { length: 255 }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.streamId] })],
);

export const streams = schema.table(
  'workflow_stream_chunks',
  {
    chunkId: varchar('id', { length: 255 }).$type<`chnk_${string}`>().notNull(),
    streamId: varchar('stream_id', { length: 255 }).notNull(),
    runId: varchar('run_id', { length: 255 }),
    chunkData: blob('data').notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
    eof: boolean('eof').notNull(),
    /** @deprecated ordering uses the monotonic ULID chunkId; kept for legacy rows */
    sequence: bigint('sequence', { mode: 'number' }).notNull(),
  },
  (tb) => [
    primaryKey({ columns: [tb.streamId, tb.chunkId] }),
    index('idx_stream_chunks_sequence').on(tb.streamId, tb.sequence),
    index('idx_stream_chunks_run_id').on(tb.runId),
  ],
);

// ============================================================
// Queue tables for pure MySQL queue implementation
// ============================================================

export const orchestratorLeases = schema.table(
  'workflow_orchestrator_leases',
  {
    runId: varchar('run_id', { length: 255 }).primaryKey(),
    owner: varchar('owner', { length: 36 }).notNull(),
    expiresAt: timestamp('expires_at', { fsp: 3 }).notNull(),
  },
  (table) => [index('idx_workflow_orchestrator_leases_expiry').on(table.expiresAt)],
);

export const jobs = schema.table(
  'workflow_jobs',
  {
    id: bigint('id', { mode: 'number' }).autoincrement().primaryKey(),
    jobId: varchar('job_id', { length: 255 }).notNull().unique(),
    queueName: varchar('queue_name', { length: 255 }).notNull(),
    /** The effective enqueue idempotency key, released when the job completes */
    idempotencyKey: varchar('idempotency_key', { length: 255 }),
    payload: blob('payload').notNull(),
    status: mysqlEnum('status', ['pending', 'processing', 'failed']).notNull().default('pending'),
    attempt: int('attempt').notNull().default(0),
    deliveryCount: int('delivery_count').notNull().default(0),
    maxAttempts: int('max_attempts').notNull().default(3),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { fsp: 3 })
      .defaultNow()
      .$onUpdateFn(() => new Date())
      .notNull(),
    lockedAt: timestamp('locked_at', { fsp: 3 }),
    lockedBy: varchar('locked_by', { length: 255 }),
    /** Fencing token set per claim; settles must match it */
    claimToken: varchar('claim_token', { length: 64 }),
    error: text('error'),
    scheduledFor: timestamp('scheduled_for', { fsp: 3 }),
  },
  (tb) => [
    index('idx_jobs_queue_status').on(tb.queueName, tb.status, tb.id),
    index('idx_jobs_scheduled').on(tb.scheduledFor),
  ],
);

export const idempotency = schema.table(
  'workflow_job_idempotency',
  {
    idempotencyKey: varchar('idempotency_key', { length: 255 }).primaryKey(),
    messageId: varchar('message_id', { length: 255 }).notNull(),
    queueName: varchar('queue_name', { length: 255 }).notNull(),
    createdAt: timestamp('created_at', { fsp: 3 }).defaultNow().notNull(),
  },
  (tb) => [index('idx_idempotency_created').on(tb.createdAt)],
);
