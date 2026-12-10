import type { DocumentReference, Firestore, Query } from '@google-cloud/firestore';
import { FieldPath, FieldValue } from '@google-cloud/firestore';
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
  BatchEventItemResult,
  EventsSubscribeOptions,
  SnapshotMetadata,
  CreateEventParams,
  DeleteRunDataResult,
  DeleteRunsDataRequest,
  DeleteRunsDataResult,
  CreateEventRequest,
  Event,
  EventResult,
  GetEventParams,
  GetHookParams,
  GetStepParams,
  GetWorkflowRunParams,
  Hook,
  ListEventsByCorrelationIdParams,
  ListEventsParams,
  ListHooksParams,
  ListWorkflowRunStepsParams,
  ListWorkflowRunsParams,
  PaginatedResponse,
  EventListResponse,
  EventsResolveData,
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
  decodeSnapshotEnvelope,
  encodeSnapshotEnvelope,
  DeleteRunsDataRequestSchema,
  EventSchema,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  getEventDataRefFields,
  HookSchema,
  IN_BAND_SEQ_AT_RUN_CREATION,
  isChildEntityCreationEvent,
  isStartHookId,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  purgesUserDataOnFinish,
  requiresNewerWorld,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  slotToEventId,
  START_HOOK_ADMISSION_REJECTED_CODE,
  START_HOOK_CANDIDATE_MAX_AGE_MS,
  StartHookSchema,
  startHookId,
  ulidToDate,
  entityResolveData,
  stripEventDataRefs,
  validateAttributeChanges,
  validateAttributeEventDataSize,
  validateUlidTimestamp,
  WaitSchema,
} from '@workflow/world';
import { monotonicFactory } from 'ulid';
import { groupBatch, isRateItem, MAX_RATE_DECISIONS_PER_BATCH } from './batch.js';
import { PlannedTransaction, type EventTx } from './event-tx.js';
import { decideRateWrite, RATE_CALLS_SUBCOLLECTION } from './rate-limits.js';
import { compact, debug } from './util.js';

interface FirestoreStorageConfig {
  firestore: Firestore;
  deploymentId: string;
  /** Per-run event ceiling reported as `EventResult.maxEvents`. Defaults to
   * `WORKFLOW_MAX_EVENTS` or {@link DEFAULT_MAX_EVENTS_PER_RUN}. */
  maxEventsPerRun?: number;
  /** Clears a purged run's stream chunks. */
  purgeStreams?: (runId: string) => Promise<void>;
  /** Rate limit namespace: worlds sharing one Firestore and one scope share
   * their limits. Defaults to `workflow`. */
  rateLimitScope?: string;
}

/** Default per-run event ceiling. Mirrors `@workflow/world-local`. */
const DEFAULT_MAX_EVENTS_PER_RUN = 25_000;

/** Upper bound on whole-transaction retries when a slot race or transaction
 * contention aborts a commit. Each collision round commits at least one
 * writer, so this must exceed the largest plausible same-run fan-out. */
const MAX_CREATE_ATTEMPTS = 100;

/** A lost slot race surfaces as ALREADY_EXISTS (6) from the event doc create,
 * or as ABORTED (10) when the transaction's read set changed underneath it.
 * Both mean: re-derive the slot from the store and try again. */
/** An accepted start decision whose run this read has not seen yet. The
 * other copy of the candidate is committing, so the transaction reruns. */
class StartCreationPending extends Error {}

/** Reruns allowed while the other copy of a start candidate commits. */
const MAX_START_PENDING_ATTEMPTS = 20;

function isSlotContentionError(err: unknown): boolean {
  const code = (err as { code?: number }).code;
  return code === 6 || code === 10;
}

/** Refuse to touch an entity stamped by a newer world: its semantics are
 * unknown here, so events for it must be rejected, never applied. */
function assertSpecSupported(specVersion: unknown): void {
  if (typeof specVersion === 'number' && requiresNewerWorld(specVersion)) {
    throw new RunNotSupportedError(specVersion, SPEC_VERSION_CURRENT);
  }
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

function _toFirestoreTimestamp(date: Date | undefined) {
  return date ? new Date(date) : null;
}

interface FirestoreTimestamp {
  toDate(): Date;
}

function isFirestoreTimestamp(value: unknown): value is FirestoreTimestamp {
  return (
    typeof value === 'object' &&
    value !== null &&
    'toDate' in value &&
    typeof (value as { toDate: unknown }).toDate === 'function'
  );
}

function fromFirestoreTimestamp(timestamp: unknown): Date | undefined {
  if (!timestamp) return undefined;
  if (timestamp instanceof Date) {
    return timestamp;
  }
  if (isFirestoreTimestamp(timestamp)) {
    return timestamp.toDate();
  }
  if (typeof timestamp === 'string' || typeof timestamp === 'number') {
    return new Date(timestamp);
  }
  return undefined;
}

/**
 * Firestore CANNOT store nested arrays (arrays within arrays).
 * This will throw: "Cannot convert an array value in an array value"
 *
 * To work around this, we serialize values that contain nested arrays as JSON strings.
 */
function hasNestedArrays(value: unknown, parentIsArray = false): boolean {
  if (Array.isArray(value)) {
    if (parentIsArray) return true;
    return value.some((item) => hasNestedArrays(item, true));
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !isBufferLike(value) &&
    !(value instanceof Date)
  ) {
    // Arrays nested through maps still violate the Firestore rule.
    return Object.values(value).some((item) => hasNestedArrays(item, false));
  }
  return false;
}

/** JSON replacer for the nested-array path: binary values survive the round
 * trip via an explicit marker instead of Buffer's ambiguous toJSON shape. */
function bytesReplacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
  const original = this[key];
  if (isBufferLike(original)) {
    return { __wkf_bytes__: Buffer.from(original).toString('base64') };
  }
  return value;
}

function bytesReviver(_key: string, value: unknown): unknown {
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).__wkf_bytes__ === 'string' &&
    Object.keys(value).length === 1
  ) {
    return new Uint8Array(
      Buffer.from((value as Record<string, unknown>).__wkf_bytes__ as string, 'base64'),
    );
  }
  return value;
}

/**
 * Serialize a value that might contain nested arrays.
 * If it contains nested arrays, convert to JSON string with a marker.
 */
function serializeNestedArrays(value: unknown): unknown {
  if (value === null || value === undefined) return value;

  if (hasNestedArrays(value)) {
    // Serialize to JSON with marker
    return JSON.stringify({ __nested_array__: value }, bytesReplacer);
  }

  return value;
}

/**
 * Recursively convert Firestore read shapes back to spec shapes: Buffer to
 * Uint8Array, and Timestamp to Date. Replay reads dates out of eventData
 * (wait_created resumeAt, step_retrying retryAfter) and only accepts Date
 * instances or strings, never Firestore Timestamps.
 */
function isBufferLike(value: unknown): value is Buffer | Uint8Array {
  if (Buffer.isBuffer(value)) return true;
  if (value instanceof Uint8Array) return true;
  return false;
}

function convertBuffersToUint8Array(value: unknown): unknown {
  if (value === null || value === undefined) return value;

  // Check for Buffer or Uint8Array subclass (Buffer extends Uint8Array)
  // Ensure we return a plain Uint8Array, not a Buffer subclass
  if (isBufferLike(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }

  if (isFirestoreTimestamp(value)) {
    return value.toDate();
  }

  // Only genuine binary instances convert. A user payload shaped like
  // Buffer's toJSON output ({ type: 'Buffer', data: [...] }) is data.

  if (Array.isArray(value)) {
    let result: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const converted = convertBuffersToUint8Array(value[i]);
      if (converted !== value[i]) {
        result ??= value.slice();
        result[i] = converted;
      }
    }
    return result ?? value;
  }

  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    let result: Record<string, unknown> | undefined;
    for (const [key, val] of Object.entries(source)) {
      const converted = convertBuffersToUint8Array(val);
      if (converted !== val) {
        result ??= { ...source };
        result[key] = converted;
      }
    }
    return result ?? value;
  }

  return value;
}

/**
 * Deserialize a value that might have been serialized to handle nested arrays.
 * Also converts any Buffer instances to Uint8Array.
 */
function deserializeNestedArrays(value: unknown): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    if (!value.startsWith('{"__nested_array__":')) return value;
    try {
      const parsed = JSON.parse(value, bytesReviver);
      if (parsed && typeof parsed === 'object' && '__nested_array__' in parsed) {
        return convertBuffersToUint8Array(parsed.__nested_array__);
      }
    } catch {
      return value;
    }
    return value;
  }

  return convertBuffersToUint8Array(value);
}

/** Per-value nested-array serialization for eventData maps, mirroring the
 * run/step input treatment so replay reads back the original shape. */
function serializeEventData(eventData: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(eventData).map(([key, value]) => [key, serializeNestedArrays(value)]),
  );
}

function deserializeEventData(eventData: unknown): unknown {
  if (eventData === null || typeof eventData !== 'object' || Array.isArray(eventData)) {
    return convertBuffersToUint8Array(eventData);
  }
  return Object.fromEntries(
    Object.entries(eventData).map(([key, value]) => [key, deserializeNestedArrays(value)]),
  );
}

/**
 * Filter data based on ResolveData parameter.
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

/** Deserialize a run entity from a Firestore document. The `error` payload is
 * opaque serialized data and round-trips verbatim. */
function runFromDoc(data: FirebaseFirestore.DocumentData): WorkflowRun {
  const { purgePending: _purgePending, ...rest } = data;
  return {
    ...rest,
    attributes: (data.attributes ?? {}) as Record<string, string>,
    input: deserializeNestedArrays(data.input),
    output: deserializeNestedArrays(data.output),
    error: deserializeNestedArrays(data.error) ?? undefined,
    dynamicWorkflowCode: deserializeNestedArrays(data.dynamicWorkflowCode),
    startHook: deserializeNestedArrays(data.startHook),
    createdAt: fromFirestoreTimestamp(data.createdAt),
    updatedAt: fromFirestoreTimestamp(data.updatedAt),
    startedAt: fromFirestoreTimestamp(data.startedAt),
    completedAt: fromFirestoreTimestamp(data.completedAt),
    expiredAt: fromFirestoreTimestamp(data.expiredAt),
  } as WorkflowRun;
}

/** Deserialize a step entity from a Firestore document. */
function stepFromDoc(data: FirebaseFirestore.DocumentData): Step {
  const { purged: _purged, ...rest } = data;
  return {
    ...rest,
    input: deserializeNestedArrays(data.input),
    output: deserializeNestedArrays(data.output),
    error: deserializeNestedArrays(data.error) ?? undefined,
    createdAt: fromFirestoreTimestamp(data.createdAt),
    updatedAt: fromFirestoreTimestamp(data.updatedAt),
    startedAt: fromFirestoreTimestamp(data.startedAt),
    completedAt: fromFirestoreTimestamp(data.completedAt),
    retryAfter: fromFirestoreTimestamp(data.retryAfter),
  } as Step;
}

/** Deserialize a hook entity from a Firestore document. */
function hookFromDoc(data: FirebaseFirestore.DocumentData): Hook {
  return HookSchema.parse(
    compact({
      runId: data.runId,
      hookId: data.hookId,
      token: data.token,
      ownerId: data.ownerId || '',
      projectId: data.projectId || '',
      environment: data.environment || '',
      specVersion: data.specVersion,
      createdAt: fromFirestoreTimestamp(data.createdAt) || new Date(),
      metadata: deserializeNestedArrays(data.metadata),
      isSystem: data.isSystem,
      isWebhook: data.isWebhook,
      tokenRetentionUntil: fromFirestoreTimestamp(data.tokenRetentionUntil),
      claimedFrom: data.claimedFrom,
    }),
  );
}

/** Deserialize a wait entity from a Firestore document. */
function waitFromDoc(data: FirebaseFirestore.DocumentData): Wait {
  return WaitSchema.parse(
    compact({
      waitId: data.waitId,
      runId: data.runId,
      status: data.status,
      resumeAt: fromFirestoreTimestamp(data.resumeAt),
      completedAt: fromFirestoreTimestamp(data.completedAt),
      createdAt: fromFirestoreTimestamp(data.createdAt) || new Date(),
      updatedAt: fromFirestoreTimestamp(data.updatedAt) || new Date(),
      specVersion: data.specVersion,
    }),
  );
}

/** Deserialize an event from a Firestore document. */
function eventFromDoc(data: FirebaseFirestore.DocumentData): Event {
  const { purged: _purged, ...rest } = data;
  return {
    ...rest,
    eventData: deserializeEventData(data.eventData),
    createdAt: fromFirestoreTimestamp(data.createdAt),
  } as Event;
}

/** Parse a stored event record back to the spec shape for responses. */
function parseEventRecord(record: Record<string, unknown>): Event {
  const { purged, ...rest } = record;
  const event =
    rest.eventData !== undefined
      ? { ...rest, eventData: deserializeEventData(rest.eventData) }
      : rest;
  // A scrubbed event lost its payload fields on purpose, so the full schema
  // (which requires them) no longer applies.
  return purged === true ? (event as Event) : EventSchema.parse(event);
}

/** Dynamic workflow code lives on the run document, never in the event log. */
function withoutDynamicCode(eventData: Record<string, unknown>): Record<string, unknown> {
  const { dynamicWorkflowCode: _code, dynamicWorkflowCodeRef: _ref, ...rest } = eventData;
  return rest;
}

/** A terminal run whose user data is gone, so a late write must not restore it.
 * A future `expiredAt` is a retention deadline, not a deletion. */
function runDataPurged(run: WorkflowRun | undefined): boolean {
  if (!run || !isTerminalWorkflowRunStatus(run.status)) return false;
  if (purgesUserDataOnFinish(run.attributes)) return true;
  return run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now();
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

/** Field updates that remove a run document's own user payloads. */
function runPurgeUpdates(startHook: unknown, purgedAt: Date): Record<string, unknown> {
  const updates: Record<string, unknown> = {
    input: FieldValue.delete(),
    output: FieldValue.delete(),
    error: FieldValue.delete(),
    dynamicWorkflowCode: FieldValue.delete(),
    expiredAt: purgedAt,
    purgePending: true,
  };
  if (typeof startHook === 'object' && startHook !== null) {
    const { metadata: _metadata, ...rest } = startHook as Record<string, unknown>;
    updates.startHook = serializeNestedArrays(rest);
  }
  return updates;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The longest hook token retention this world accepts, in milliseconds. */
function readHookRetentionLimitMs(): number {
  const raw = process.env.WORKFLOW_FIRESTORE_HOOK_RETENTION_LIMIT_DAYS;
  if (raw === undefined || raw.trim() === '') return 30 * DAY_MS;
  const days = Number(raw);
  if (!Number.isFinite(days) || days <= 0) {
    throw new WorkflowWorldError(
      'WORKFLOW_FIRESTORE_HOOK_RETENTION_LIMIT_DAYS must be a positive number',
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
  const at = fromFirestoreTimestamp(until);
  return at !== undefined && at.getTime() > now;
}

export function createStorage(
  config: FirestoreStorageConfig,
): Storage & { resumePendingPurges(): Promise<number> } {
  const { firestore } = config;
  const ulid = monotonicFactory();
  const maxEventsPerRun = resolveMaxEventsPerRun(config.maxEventsPerRun);
  const rateLimitScope = config.rateLimitScope ?? 'workflow';
  const hookRetentionLimitMs = readHookRetentionLimitMs();

  /** Parse a requested token retention; it must be a date within the world limit. */
  function parseTokenRetention(raw: unknown): Date | undefined {
    if (raw === undefined || raw === null) return undefined;
    const until = raw instanceof Date ? raw : new Date(String(raw));
    if (Number.isNaN(until.getTime())) {
      throw new WorkflowWorldError('Hook tokenRetentionUntil is not a valid date', { status: 400 });
    }
    if (until.getTime() > Date.now() + hookRetentionLimitMs) {
      throw new WorkflowWorldError(
        `Hook minimum retention cannot exceed ${hookRetentionLimitMs / DAY_MS} days in the Firestore World.`,
        { status: 400 },
      );
    }
    return until;
  }

  /**
   * A hook is readable while its owner runs or its retention still runs. A
   * retention-ended hook of a finished run is a leftover awaiting reclaim.
   */
  async function hookAvailable(data: FirebaseFirestore.DocumentData): Promise<boolean> {
    if (data.tokenRetentionUntil === undefined || data.tokenRetentionUntil === null) return true;
    if (retentionActive(data.tokenRetentionUntil, Date.now())) return true;
    const owner = await firestore.collection('workflow_runs').doc(String(data.runId)).get();
    if (!owner.exists) return false;
    return !isTerminalWorkflowRunStatus(String((owner.data() as { status: unknown }).status));
  }

  /** A start Hook request this world will never admit, the same for every copy. */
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

  interface StartHookRequest {
    token: string;
    tokenRetentionUntil?: Date;
    metadata?: unknown;
  }

  function parseStartHook(raw: unknown): StartHookRequest {
    const parsed = StartHookSchema.safeParse(raw);
    if (!parsed.success || parsed.data.token.length === 0) {
      throw rejectStartHook('startHook needs a non-empty token', 'invalid');
    }
    let tokenRetentionUntil: Date | undefined;
    try {
      tokenRetentionUntil = parseTokenRetention(parsed.data.tokenRetentionUntil);
    } catch (err) {
      throw rejectStartHook(err instanceof Error ? err.message : String(err), 'invalid');
    }
    return {
      token: parsed.data.token,
      ...(tokenRetentionUntil !== undefined && { tokenRetentionUntil }),
      ...(parsed.data.metadata !== undefined && { metadata: parsed.data.metadata }),
    };
  }

  type StartHookAdmission =
    | { kind: 'accepted' }
    | { kind: 'replay' }
    | { kind: 'refused'; conflictingRunId: string };

  /**
   * One immutable decision per candidate run, taken in the transaction that
   * also claims the token and writes the start hook, so a crash leaves
   * nothing to repair. All reads happen before the first write.
   */
  async function admitStartHook(
    tx: EventTx,
    runId: string,
    request: StartHookRequest,
    runExists: boolean,
    specVersion: number,
  ): Promise<StartHookAdmission> {
    const decisionRef = firestore.collection('start_hook_decisions').doc(runId);
    const tokenRef = firestore.collection('hooks_by_token').doc(request.token);
    const [decisionSnap, tokenSnap] = await tx.getAll(decisionRef, tokenRef);
    if (decisionSnap.exists) {
      const decided = decisionSnap.data() as FirebaseFirestore.DocumentData;
      if (decided.token !== request.token) {
        throw rejectStartHook(
          `Start hook candidate "${runId}" was already decided under another token`,
          'token_mismatch',
        );
      }
      return decided.accepted === true
        ? { kind: 'replay' }
        : { kind: 'refused', conflictingRunId: String(decided.conflictingRunId) };
    }
    if (runExists) {
      throw rejectStartHook(`Run "${runId}" was created without a start hook`, 'ordinary_run');
    }

    let staleOwnerHook: FirebaseFirestore.DocumentReference | undefined;
    if (tokenSnap.exists) {
      const held = tokenSnap.data() as FirebaseFirestore.DocumentData;
      const ownerRef = firestore.collection('workflow_runs').doc(String(held.runId));
      const ownerSnap = await tx.get(ownerRef);
      const ownerStatus = ownerSnap.exists
        ? String((ownerSnap.data() as FirebaseFirestore.DocumentData).status)
        : undefined;
      const ownerEnded = ownerStatus === undefined || isTerminalWorkflowRunStatus(ownerStatus);
      if (!ownerEnded || retentionActive(held.tokenRetentionUntil, Date.now())) {
        tx.create(decisionRef, {
          token: request.token,
          accepted: false,
          conflictingRunId: String(held.runId),
          createdAt: new Date(),
        });
        return { kind: 'refused', conflictingRunId: String(held.runId) };
      }
      staleOwnerHook = ownerRef.collection('hooks').doc(String(held.hookId));
    }

    const now = new Date();
    const hookId = startHookId(runId);
    const hookDoc = {
      runId,
      hookId,
      token: request.token,
      ownerId: '',
      projectId: '',
      environment: '',
      specVersion,
      createdAt: now,
      isWebhook: false,
      metadata: serializeNestedArrays(request.metadata),
      ...(request.tokenRetentionUntil !== undefined && {
        tokenRetentionUntil: request.tokenRetentionUntil,
      }),
    };
    if (staleOwnerHook) tx.delete(staleOwnerHook);
    tx.set(
      firestore.collection('workflow_runs').doc(runId).collection('hooks').doc(hookId),
      hookDoc,
    );
    tx.set(tokenRef, hookDoc);
    tx.create(decisionRef, { token: request.token, accepted: true, createdAt: now });
    return { kind: 'accepted' };
  }

  /**
   * Internal helper to get a run from Firestore.
   */
  async function getRun(runId: string): Promise<WorkflowRun> {
    const docRef = firestore.collection('workflow_runs').doc(runId);
    const doc = await docRef.get();

    if (!doc.exists) {
      // Typed error: @workflow/core matches this by name via
      // WorkflowRunNotFoundError.is() (Run.exists, resilient polling).
      throw new WorkflowRunNotFoundError(runId);
    }

    return runFromDoc(doc.data() as FirebaseFirestore.DocumentData);
  }

  /**
   * Internal helper to get a step from Firestore.
   *
   * Note: @workflow/errors has no StepNotFoundError; upstream world-postgres
   * throws a generic WorkflowWorldError for missing steps, so we match that.
   */
  async function getStep(runId: string, stepId: string): Promise<Step> {
    const docRef = firestore.collection('workflow_runs').doc(runId).collection('steps').doc(stepId);
    const doc = await docRef.get();

    if (!doc.exists) {
      throw new WorkflowWorldError(`Step not found: ${stepId}`, {
        status: 404,
      });
    }

    return stepFromDoc(doc.data() as FirebaseFirestore.DocumentData);
  }

  /** The run a batch has planned so far, as `getRun` would read it after the commit. */
  function plannedRun(batch: { tx: PlannedTransaction }, ref: DocumentReference): WorkflowRun {
    const planned = batch.tx.peek(ref);
    if (!planned) throw new WorkflowRunNotFoundError(ref.id);
    return runFromDoc(planned);
  }

  function plannedStep(batch: { tx: PlannedTransaction }, ref: DocumentReference): Step {
    const planned = batch.tx.peek(ref);
    if (!planned) throw new WorkflowWorldError(`Step not found: ${ref.id}`, { status: 404 });
    return stepFromDoc(planned);
  }

  const SNAPSHOT_CHUNK_BYTES = 900_000;
  const SNAPSHOT_CHUNKS_PER_BATCH = 4;

  const snapshotRefs = (runId: string) => {
    const runRef = firestore.collection('workflow_runs').doc(runId);
    return {
      runRef,
      manifest: runRef.collection('snapshots').doc('current'),
      chunks: runRef.collection('snapshot_chunks'),
    };
  };
  const snapshotChunkId = (generation: string, index: number) =>
    `${generation}_${String(index).padStart(6, '0')}`;

  async function deleteRefs(refs: FirebaseFirestore.DocumentReference[]): Promise<void> {
    for (let i = 0; i < refs.length; i += 500) {
      const batch = firestore.batch();
      for (const ref of refs.slice(i, i + 500)) batch.delete(ref);
      await batch.commit();
    }
  }

  /** Drop a run's snapshot: the manifest first, so readers miss, then every chunk. */
  async function deleteSnapshotDocs(runId: string): Promise<void> {
    const { manifest, chunks } = snapshotRefs(runId);
    await manifest.delete();
    await deleteRefs(await chunks.listDocuments());
  }

  async function saveSnapshot(
    runId: string,
    data: Uint8Array,
    metadata: SnapshotMetadata,
  ): Promise<void> {
    const { runRef, manifest, chunks } = snapshotRefs(runId);
    const runSnap = await runRef.get();
    if (!runSnap.exists) throw new WorkflowRunNotFoundError(runId);
    if (isTerminalWorkflowRunStatus(String(runSnap.data()?.status))) return;

    // Chunks land under a fresh generation, then one transaction points the
    // manifest at it, so a reader sees the old snapshot or the new, never a mix.
    const envelope = encodeSnapshotEnvelope(metadata, data);
    const generation = ulid();
    const count = Math.max(1, Math.ceil(envelope.byteLength / SNAPSHOT_CHUNK_BYTES));
    for (let from = 0; from < count; from += SNAPSHOT_CHUNKS_PER_BATCH) {
      const batch = firestore.batch();
      for (let index = from; index < Math.min(count, from + SNAPSHOT_CHUNKS_PER_BATCH); index++) {
        const slice = envelope.subarray(
          index * SNAPSHOT_CHUNK_BYTES,
          (index + 1) * SNAPSHOT_CHUNK_BYTES,
        );
        batch.create(chunks.doc(snapshotChunkId(generation, index)), { data: Buffer.from(slice) });
      }
      await batch.commit();
    }

    const previous = await firestore.runTransaction(async (tx) => {
      const [run, current] = await tx.getAll(runRef, manifest);
      if (!run.exists || isTerminalWorkflowRunStatus(String(run.data()?.status))) {
        return 'terminal' as const;
      }
      const old = current.data();
      tx.set(manifest, { generation, count, bytes: envelope.byteLength });
      return old ? { generation: String(old.generation), count: Number(old.count) } : null;
    });
    if (previous === 'terminal') {
      await deleteRefs(
        Array.from({ length: count }, (_, i) => chunks.doc(snapshotChunkId(generation, i))),
      );
      return;
    }
    if (previous) {
      await deleteRefs(
        Array.from({ length: previous.count }, (_, i) =>
          chunks.doc(snapshotChunkId(previous.generation, i)),
        ),
      );
    }
  }

  async function loadSnapshot(
    runId: string,
  ): Promise<{ data: Uint8Array; metadata: SnapshotMetadata } | null> {
    const { manifest, chunks } = snapshotRefs(runId);
    // A save may swap the generation and delete the old chunks mid-read: re-read the manifest.
    for (let attempt = 0; attempt < 3; attempt++) {
      const head = (await manifest.get()).data();
      if (!head) return null;
      const generation = String(head.generation);
      const count = Number(head.count);
      const snaps = await firestore.getAll(
        ...Array.from({ length: count }, (_, i) => chunks.doc(snapshotChunkId(generation, i))),
      );
      if (snaps.some((snap) => !snap.exists)) continue;
      const parts = snaps.map((snap) => snap.data()?.data as Uint8Array);
      return decodeSnapshotEnvelope(new Uint8Array(Buffer.concat(parts)));
    }
    throw new Error(`Snapshot of run ${runId} kept changing or lost chunks during load`);
  }

  /**
   * Internal: cleanup (delete) all hooks and waits for a run when it reaches
   * a terminal state, releasing hook tokens for reuse.
   *
   * Firestore limits batches to 500 operations and each hook costs two
   * deletes (entity + token index), so deletes are chunked.
   */
  async function cleanupHooksAndWaits(runId: string, keepRetained = false): Promise<void> {
    const runRef = firestore.collection('workflow_runs').doc(runId);
    const [hooksSnapshot, waitsSnapshot, ratesSnapshot] = await Promise.all([
      runRef.collection('hooks').get(),
      runRef.collection('waits').get(),
      runRef.collection(RATE_CALLS_SUBCOLLECTION).get(),
    ]);

    const refs: FirebaseFirestore.DocumentReference[] = [];
    const tokenClaims: { token: string; hookId: string }[] = [];
    const now = Date.now();
    for (const doc of hooksSnapshot.docs) {
      if (keepRetained && retentionActive(doc.data().tokenRetentionUntil, now)) continue;
      refs.push(doc.ref);
      const token = doc.data().token;
      if (typeof token === 'string' && token.length > 0) {
        tokenClaims.push({ token, hookId: String(doc.data().hookId) });
      }
    }
    for (const doc of waitsSnapshot.docs) {
      refs.push(doc.ref);
    }
    for (const doc of ratesSnapshot.docs) {
      refs.push(doc.ref);
    }

    const MAX_BATCH_OPS = 500;
    for (let i = 0; i < refs.length; i += MAX_BATCH_OPS) {
      const batch = firestore.batch();
      for (const ref of refs.slice(i, i + MAX_BATCH_OPS)) {
        batch.delete(ref);
      }
      await batch.commit();
    }

    // A token another run already reclaimed must survive this cleanup, so
    // each index entry goes only if it still names this run's hook.
    for (let i = 0; i < tokenClaims.length; i += MAX_BATCH_OPS) {
      const chunk = tokenClaims.slice(i, i + MAX_BATCH_OPS);
      await firestore.runTransaction(async (tx) => {
        const refs = chunk.map(({ token }) => firestore.collection('hooks_by_token').doc(token));
        const snaps = await tx.getAll(...refs);
        snaps.forEach((snap, index) => {
          const held = snap.data();
          if (held?.runId === runId && held.hookId === chunk[index].hookId) tx.delete(snap.ref);
        });
      });
    }
    await deleteSnapshotDocs(runId);
  }

  const PURGE_PAGE_SIZE = 200;

  /**
   * Scrub the user payloads of a purged run's steps and events, then its
   * streams, in pages under the batch limit. Every document is marked
   * `purged`, so the pass is idempotent and resumable; the run document's
   * `purgePending` flag marks an unfinished pass for the startup sweep.
   * A late step write reads the already purged run inside its transaction,
   * so it cannot restore what this pass removes.
   */
  async function purgeRunData(runId: string): Promise<void> {
    const runRef = firestore.collection('workflow_runs').doc(runId);
    for (const name of ['steps', 'events'] as const) {
      let last: FirebaseFirestore.QueryDocumentSnapshot | undefined;
      for (;;) {
        let query = runRef.collection(name).orderBy(FieldPath.documentId()).limit(PURGE_PAGE_SIZE);
        if (last) query = query.startAfter(last);
        const page = await query.get();
        if (page.empty) break;
        const batch = firestore.batch();
        let writes = 0;
        for (const doc of page.docs) {
          const stored = doc.data();
          if (stored.purged === true) continue;
          if (name === 'steps') {
            batch.update(doc.ref, {
              input: FieldValue.delete(),
              output: FieldValue.delete(),
              error: FieldValue.delete(),
              purged: true,
            });
          } else {
            const scrubbed = scrubEventData(
              stored.eventType as string,
              deserializeEventData(stored.eventData) as Record<string, unknown> | undefined,
            );
            batch.update(doc.ref, {
              ...(scrubbed !== undefined && { eventData: serializeEventData(scrubbed) }),
              purged: true,
            });
          }
          writes += 1;
        }
        if (writes > 0) await batch.commit();
        last = page.docs.at(-1);
        if (page.size < PURGE_PAGE_SIZE) break;
      }
    }
    await config.purgeStreams?.(runId);
    await runRef.update({ purgePending: FieldValue.delete() });
  }

  /** Finish purges a crash left half-done. Safe to run from any process. */
  async function resumePendingPurges(): Promise<number> {
    const pending = await firestore
      .collection('workflow_runs')
      .where('purgePending', '==', true)
      .get();
    for (const doc of pending.docs) {
      await cleanupHooksAndWaits(doc.id);
      await purgeRunData(doc.id);
    }
    return pending.size;
  }

  async function deleteRunData(runId: string): Promise<DeleteRunDataResult> {
    const runRef = firestore.collection('workflow_runs').doc(runId);
    const snap = await runRef.get();
    if (!snap.exists) return { runId, outcome: 'not_found' };
    const run = runFromDoc(snap.data() as FirebaseFirestore.DocumentData);
    if (!isTerminalWorkflowRunStatus(run.status)) {
      return { runId, outcome: 'skipped', reason: 'run_not_terminal', status: run.status };
    }
    const alreadyDeleted = run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now();
    if (!alreadyDeleted) {
      await runRef.update({ ...runPurgeUpdates(run.startHook, new Date()), updatedAt: new Date() });
    }
    await cleanupHooksAndWaits(runId);
    await purgeRunData(runId);
    return { runId, outcome: alreadyDeleted ? 'already_deleted' : 'deleted' };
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

  /** The fence snapshot of a spec 9 run, or undefined for any other. */
  async function readFenceSnapshot(
    runId: string,
  ): Promise<{ seq: number; seqInBand: number } | undefined> {
    const runSnap = await firestore.collection('workflow_runs').doc(runId).get();
    const seqInBand: unknown = runSnap.data()?.seqInBand;
    if (typeof seqInBand !== 'number') return undefined;
    const top = await firestore
      .collection('workflow_runs')
      .doc(runId)
      .collection('events')
      .orderBy('eventId', 'desc')
      .limit(1)
      .get();
    const lastId = top.docs[0]?.id;
    return { seq: lastId ? (eventIdToSlot(lastId) ?? 0) : 0, seqInBand };
  }

  async function listEvents(params: ListEventsParams): Promise<EventListResponse> {
    const { runId } = params;
    params.signal?.throwIfAborted();
    const limit = params?.pagination?.limit ?? 100;
    const sortOrder = params.pagination?.sortOrder || 'asc';
    const resolveData = params?.resolveData ?? 'all';

    // Slot event ids are fixed-width, so lexicographic doc-id order equals
    // positional order; order and paginate by eventId, never createdAt.
    let query: Query = firestore
      .collection('workflow_runs')
      .doc(runId)
      .collection('events')
      .orderBy('eventId', sortOrder)
      .limit(limit + 1);

    if (params?.pagination?.cursor) {
      query = query.startAfter(params.pagination.cursor);
    }

    // Count first, then top slot, then the page: every in-band write the
    // count includes committed with it, so the page that follows holds it.
    const fenceSnapshot = await readFenceSnapshot(runId);
    const snapshot = await query.get();
    params.signal?.throwIfAborted();
    const all = snapshot.docs;
    const values = all.slice(0, limit);
    const hasMore = all.length > limit;

    return {
      data: values.map((doc) => resolvePageEvent(eventFromDoc(doc.data()), resolveData)),
      cursor: values.at(-1)?.id ?? null,
      hasMore,
      maxEvents: maxEventsPerRun,
      ...(fenceSnapshot && { snapshot: fenceSnapshot }),
    };
  }

  /** Load a run's full event log for the run_started preload. */
  async function preloadAllEvents(
    runId: string,
    resolveData: EventsResolveData,
  ): Promise<{ events: Event[]; cursor: string | null; hasMore: false }> {
    const snapshot = await firestore
      .collection('workflow_runs')
      .doc(runId)
      .collection('events')
      .orderBy('eventId', 'asc')
      .get();
    const events = snapshot.docs.map((doc) =>
      resolvePageEvent(eventFromDoc(doc.data()), resolveData),
    );
    return { events, cursor: events.at(-1)?.eventId ?? null, hasMore: false };
  }

  /**
   * The report half of bump-and-report: when the committed slot exceeds
   * `eventCount + 1`, return the events occupying the skipped span so the
   * writer learns its snapshot was stale without the write being rejected.
   * `cursor` stays null: the report is a lower bound, not a read position.
   */
  async function readSkippedSlots(
    event: Event,
    askedFor: number,
    resolveData: EventsResolveData,
  ): Promise<{ events: Event[]; hasMore: boolean } | undefined> {
    const committedSlot = eventIdToSlot(event.eventId);
    if (committedSlot === null || askedFor < FIRST_EVENT_SLOT || committedSlot <= askedFor + 1) {
      return undefined;
    }
    const span = committedSlot - askedFor - 1;
    const snapshot = await firestore
      .collection('workflow_runs')
      .doc(event.runId)
      .collection('events')
      .orderBy('eventId', 'asc')
      .startAt(slotToEventId(askedFor + 1))
      .endAt(slotToEventId(committedSlot - 1))
      .get();
    const events = snapshot.docs.map((doc) =>
      resolvePageEvent(eventFromDoc(doc.data()), resolveData),
    );
    return { events, hasMore: events.length < span };
  }

  async function reportSkippedSlots(
    result: EventResult,
    askedFor: number,
    resolveData: EventsResolveData,
  ): Promise<EventResult> {
    if (!result.event) {
      return result;
    }
    const report = await readSkippedSlots(result.event, askedFor, resolveData);
    return report ? { ...result, ...report, cursor: null } : result;
  }

  /** The in-band fence a create carries, or undefined for an out-of-band write. */
  function parseFence(
    runId: string,
    eventType: string,
    params: CreateEventParams | undefined,
  ): { expected: number } | undefined {
    if (params?.inBand !== true || eventType === 'run_created') return undefined;
    const expected = params.expectedSeqInBand;
    if (expected === undefined || !Number.isSafeInteger(expected) || expected < 0) {
      throw new WorkflowWorldError(
        `An in-band write to run ${runId} must carry a nonnegative integer expectedSeqInBand`,
        { status: 400 },
      );
    }
    return { expected };
  }

  /**
   * Max slot of a run's log, read outside any transaction: slot ids are
   * fixed-width, so the lexicographically last event id is the max. Putting
   * the query in a transaction's read set would read-lock the log tail and
   * serialize every concurrent writer.
   */
  async function readMaxSlotOf(runId: string): Promise<number> {
    const snap = await firestore
      .collection('workflow_runs')
      .doc(runId)
      .collection('events')
      .orderBy('eventId', 'desc')
      .limit(1)
      .get();
    if (snap.empty) return FIRST_EVENT_SLOT - 1;
    const lastId = snap.docs[0].id;
    const slot = eventIdToSlot(lastId);
    if (slot === null) {
      throw new WorkflowWorldError(
        `Event id is not slot-numbered: ${lastId}. Run "${runId}" predates slot identity and cannot accept new events.`,
        { status: 500 },
      );
    }
    return slot;
  }

  /**
   * A batch plans its items against one transaction the driver owns. Each
   * item still runs its single-write handler, which stages writes on the
   * planned transaction and takes slots from the shared cursor; whatever must
   * follow the commit is queued on `afterCommit`.
   */
  interface BatchContext {
    tx: PlannedTransaction;
    cursor: { next: number };
    afterCommit: (() => Promise<void>)[];
  }

  async function createImpl(
    runId: string | null,
    data: RunCreatedEventRequest | CreateEventRequest,
    params?: CreateEventParams,
    batch?: BatchContext,
  ): Promise<EventResult> {
    // For run_created events, generate a runId if null
    const effectiveRunId = runId ?? (data.eventType === 'run_created' ? `wrun_${ulid()}` : '');
    if (!effectiveRunId) {
      throw new WorkflowWorldError('runId is required for non-run_created events', {
        status: 400,
      });
    }

    // A start hook candidate past the orphan bound gets the coded refusal.
    if (
      data.eventType === 'run_created' &&
      runId &&
      (data.eventData as { startHook?: unknown } | undefined)?.startHook !== undefined
    ) {
      assertCandidateFresh(effectiveRunId);
    }

    // Validate client-provided runId timestamp is within acceptable threshold
    if (data.eventType === 'run_created' && runId) {
      const validationError = validateUlidTimestamp(effectiveRunId, 'wrun_');
      if (validationError) {
        throw new WorkflowWorldError(validationError, { status: 400 });
      }
    }

    const effectiveSpecVersion = data.specVersion ?? SPEC_VERSION_CURRENT;
    const correlationId =
      'correlationId' in data && typeof data.correlationId === 'string'
        ? data.correlationId
        : undefined;
    const eventData =
      'eventData' in data && data.eventData !== undefined
        ? (data.eventData as Record<string, unknown>)
        : undefined;

    const runRef = firestore.collection('workflow_runs').doc(effectiveRunId);
    const eventsCol = runRef.collection('events');

    if (String(data.eventType) === 'rate_failed') {
      throw new WorkflowWorldError('Only the World can write rate_failed', { status: 400 });
    }

    // run_created opens the count and is never fenced itself.
    const fence = parseFence(effectiveRunId, data.eventType, params);
    const occurredAt =
      params?.inBand === true && params.occurredAt !== undefined
        ? new Date(params.occurredAt)
        : undefined;

    interface Allocation {
      eventId: string;
      eventRef: FirebaseFirestore.DocumentReference;
      record: Record<string, unknown>;
    }

    /**
     * Per-transaction slot allocator seeded from the run's committed max
     * slot. `allocate()` takes the next dense slot; the slot is settled at
     * the commit by `tx.create` on the slot-named event doc, so a concurrent
     * writer that took the slot fails the commit with ALREADY_EXISTS and
     * `runEventTransaction` re-derives against the advanced log, which is
     * the bump to the next free slot.
     */
    interface SlotAllocator {
      allocate(overrides?: Partial<Record<string, unknown>>): Allocation;
      /** Events this attempt has taken slots for in the run's own log. */
      readonly allocated: number;
    }

    function makeAllocator(cursor: { next: number }): SlotAllocator {
      let allocated = 0;
      return {
        get allocated() {
          return allocated;
        },
        allocate(overrides) {
          cursor.next += 1;
          allocated += 1;
          const eventId = slotToEventId(cursor.next);
          const record: Record<string, unknown> = {
            runId: effectiveRunId,
            eventId,
            eventType: data.eventType,
            // EventSchema requires eventData to be an object, default to {}
            eventData: eventData ?? {},
            specVersion: effectiveSpecVersion,
            createdAt:
              occurredAt !== undefined && !Number.isNaN(+occurredAt) ? occurredAt : new Date(),
            ...overrides,
          };
          // Strip eventData from run_started events before storage; the run
          // input belongs on run_created only.
          if (record.eventType === 'run_started') {
            delete record.eventData;
          }
          if (correlationId !== undefined && record.correlationId === undefined) {
            record.correlationId = correlationId;
          }
          // Firestore rejects directly nested arrays; store eventData values
          // through the same serialization the run/step inputs use.
          if (record.eventData !== undefined) {
            record.eventData = serializeEventData(record.eventData as Record<string, unknown>);
          }
          return { eventId, eventRef: eventsCol.doc(eventId), record };
        },
      };
    }

    const readMaxSlot = () => readMaxSlotOf(effectiveRunId);

    /**
     * Run one event-creating transaction. Each attempt re-reads the
     * committed max slot and hands the callback a fresh allocator, so a
     * writer only ever takes slots directly above a durably committed
     * predecessor. Slot-race retries are handled here rather than by the
     * client library: its ABORTED backoff starts at a full second, which
     * under a parallel fan-out (the normal v5 case) stalls commits long
     * enough to distort step timing. Losers instead retry immediately
     * against the advanced log, with a small jitter once the race is more
     * than a couple writers deep.
     */
    async function runEventTransaction<T>(
      fn: (tx: EventTx, allocator: SlotAllocator) => Promise<T>,
    ): Promise<T> {
      // In a batch the driver owns the transaction, the fence and the slot
      // cursor; the handler only plans its writes.
      if (batch) {
        try {
          return await fn(batch.tx, makeAllocator(batch.cursor));
        } catch (err) {
          // The batch driver owns the reruns, so report the missing run.
          if (err instanceof StartCreationPending) {
            throw new WorkflowRunNotFoundError(effectiveRunId);
          }
          throw err;
        }
      }
      for (let attempt = 0; ; attempt++) {
        const baseSlot = await readMaxSlot();
        try {
          return await firestore.runTransaction(
            async (tx) => {
              const allocator = makeAllocator({ next: baseSlot });
              if (!fence) return fn(tx, allocator);
              // The count is on the run doc, read first and written last in
              // the same transaction, so of writers holding one count only
              // the first to commit advances it.
              const current = (await tx.get(runRef)).data()?.seqInBand;
              if (typeof current === 'number' && current !== fence.expected) {
                throw new InBandSupersededError(
                  `In-band write on run ${effectiveRunId} expected seqInBand ${fence.expected}, but the run is at ${current}. Another orchestrator wrote in-band events this one has not seen; stop writing and redeliver.`,
                  { seqInBand: current },
                );
              }
              const out = await fn(tx, allocator);
              if (typeof current === 'number' && allocator.allocated > 0) {
                tx.update(runRef, { seqInBand: current + 1 });
              }
              return out;
            },
            { maxAttempts: 1 },
          );
        } catch (err) {
          if (err instanceof StartCreationPending) {
            if (attempt >= MAX_START_PENDING_ATTEMPTS) {
              throw new WorkflowRunNotFoundError(effectiveRunId);
            }
          } else if (!isSlotContentionError(err) || attempt >= MAX_CREATE_ATTEMPTS) {
            throw err;
          }
          if (attempt >= 3) {
            await new Promise((resolve) =>
              globalThis.setTimeout(resolve, Math.ceil(Math.random() * 25 * attempt)),
            );
          }
        }
      }
    }

    /** Applied to every event this call returns, including preloads. */
    const resolveData = params?.resolveData ?? 'all';

    const isRunTerminalEvent =
      data.eventType === 'run_completed' ||
      data.eventType === 'run_failed' ||
      data.eventType === 'run_cancelled';

    // Newer-spec choke point covering every event type, including the
    // entity-free default case. specVersion is immutable once stamped, so a
    // plain read suffices; the per-case transactional guards stay as the
    // race-tight backstop.
    if (data.eventType !== 'run_created' && !batch) {
      const specSnap = await runRef.get();
      if (specSnap.exists) {
        assertSpecSupported((specSnap.data() as FirebaseFirestore.DocumentData).specVersion);
      }
    }

    let result: EventResult;

    switch (data.eventType) {
      // ============================================================
      // run_created: create the run entity + event atomically.
      // Duplicate creation is rejected with EntityConflictError, which
      // core start() treats as "run already exists".
      // ============================================================
      case 'run_created': {
        const runData = eventData as RunCreatedEventRequest['eventData'];
        if (runData.dynamicWorkflowCodeRef !== undefined) {
          throw new WorkflowWorldError('dynamicWorkflowCodeRef is not supported by this world', {
            status: 400,
          });
        }
        const attributes = runData.attributes ?? {};
        validateAttributeChanges(
          Object.entries(attributes).map(([key, value]) => ({ key, value })),
          { allowReservedAttributes: runData.allowReservedAttributes === true },
        );
        // Duplicate detection uses a plain read, not a transactional one:
        // reading runRef inside the transaction would take a read lock that
        // deadlocks against a concurrent resilient run_started reading the
        // same doc. The transaction holds no reads at all; `tx.create` on
        // both docs arbitrates at the commit, ALREADY_EXISTS re-enters here,
        // and this check turns a lost run race into EntityConflictError.
        const startRequest =
          runData.startHook !== undefined ? parseStartHook(runData.startHook) : undefined;
        const startHookEcho =
          runData.startHook !== undefined
            ? { ...runData.startHook, hookId: startHookId(effectiveRunId) }
            : undefined;
        const created = await runEventTransaction(async (tx, allocator) => {
          const preExisting = await runRef.get();
          if (startRequest) {
            const admission = await admitStartHook(
              tx,
              effectiveRunId,
              startRequest,
              preExisting.exists,
              effectiveSpecVersion,
            );
            if (admission.kind === 'refused') return { refusedBy: admission.conflictingRunId };
            if (admission.kind === 'replay') {
              const first = await eventsCol.where('eventType', '==', 'run_created').limit(1).get();
              // The run read sits outside the transaction, so it can
              // predate the decision the other copy committed with its run.
              if (!preExisting.exists || first.empty) throw new StartCreationPending();
              return {
                event: stripEventDataRefs(eventFromDoc(first.docs[0].data()), resolveData),
                run: runFromDoc(preExisting.data() as FirebaseFirestore.DocumentData),
                maxEvents: maxEventsPerRun,
              };
            }
          } else if (preExisting.exists) {
            throw new EntityConflictError(`Workflow run "${effectiveRunId}" already exists`);
          }
          const now = new Date();
          const { eventRef, record } = allocator.allocate({
            eventData: withoutDynamicCode({
              ...eventData,
              ...(startHookEcho !== undefined && { startHook: startHookEcho }),
            }),
          });
          const runDoc: Record<string, unknown> = {
            runId: effectiveRunId,
            workflowName: runData.workflowName,
            specVersion: effectiveSpecVersion,
            status: 'pending',
            input: serializeNestedArrays(runData.input),
            executionContext: runData.executionContext,
            deploymentId: runData.deploymentId,
            attributes,
            seqInBand: IN_BAND_SEQ_AT_RUN_CREATION,
            ...(runData.encryptionPublicKey !== undefined
              ? { encryptionPublicKey: runData.encryptionPublicKey }
              : {}),
            ...(runData.dynamicWorkflowCode !== undefined
              ? { dynamicWorkflowCode: serializeNestedArrays(runData.dynamicWorkflowCode) }
              : {}),
            ...(startHookEcho !== undefined
              ? { startHook: serializeNestedArrays(startHookEcho) }
              : {}),
            createdAt: now,
            updatedAt: now,
          };
          tx.create(eventRef, record);
          tx.create(runRef, runDoc);

          const run: WorkflowRun = {
            runId: effectiveRunId,
            workflowName: runData.workflowName,
            specVersion: effectiveSpecVersion,
            status: 'pending',
            input: runData.input,
            executionContext: runData.executionContext,
            deploymentId: runData.deploymentId,
            attributes,
            encryptionPublicKey: runData.encryptionPublicKey,
            dynamicWorkflowCode: runData.dynamicWorkflowCode,
            startHook: startHookEcho,
            createdAt: now,
            updatedAt: now,
          };
          return {
            event: stripEventDataRefs(parseEventRecord(record), resolveData),
            run,
            maxEvents: maxEventsPerRun,
          };
        });
        if ('refusedBy' in created) {
          throw new HookConflictError(startRequest?.token ?? '', created.refusedBy, {
            kind: 'start',
          });
        }
        result = created;
        break;
      }

      // ============================================================
      // Run lifecycle transitions. All guards run inside a Firestore
      // transaction so concurrent terminal transitions cannot both pass
      // (read-then-blind-batch TOCTOU).
      // ============================================================
      case 'run_started':
      case 'run_completed':
      case 'run_failed':
      case 'run_cancelled': {
        const eventType = data.eventType;
        let startRefusedBy: { token: string; conflictingRunId: string } | undefined;
        const txResult = await runEventTransaction(
          async (
            tx,
            allocator,
          ): Promise<{
            record: Record<string, unknown> | null;
            purged?: boolean;
            bootstrappedRun?: WorkflowRun;
            unchangedRun?: WorkflowRun;
          }> => {
            const [runSnap] = await tx.getAll(runRef);

            if (!runSnap.exists) {
              // ============================================================
              // RESILIENT START: bootstrap run from run_started eventData
              // (queue message carried runInput because run_created lost
              // the race or failed).
              // ============================================================
              const runInput = eventData as
                | {
                    deploymentId?: string;
                    workflowName?: string;
                    input?: unknown;
                    executionContext?: Record<string, unknown>;
                    attributes?: Record<string, string>;
                    encryptionPublicKey?: string;
                    dynamicWorkflowCode?: WorkflowRun['dynamicWorkflowCode'];
                    dynamicWorkflowCodeRef?: string;
                    startHook?: WorkflowRun['startHook'];
                  }
                | undefined;
              if (
                eventType === 'run_started' &&
                runInput?.deploymentId &&
                runInput.workflowName &&
                runInput.input !== undefined
              ) {
                if (runInput.dynamicWorkflowCodeRef !== undefined) {
                  throw new WorkflowWorldError(
                    'dynamicWorkflowCodeRef is not supported by this world',
                    { status: 400 },
                  );
                }
                startRefusedBy = undefined;
                let startEcho: Record<string, unknown> | undefined;
                if (runInput.startHook !== undefined) {
                  assertCandidateFresh(effectiveRunId);
                  const request = parseStartHook(runInput.startHook);
                  const admission = await admitStartHook(
                    tx,
                    effectiveRunId,
                    request,
                    false,
                    effectiveSpecVersion,
                  );
                  if (admission.kind === 'refused') {
                    startRefusedBy = {
                      token: request.token,
                      conflictingRunId: admission.conflictingRunId,
                    };
                    return { record: null };
                  }
                  // An accepted decision without its run is a creation the
                  // other copy has yet to commit; rerun until it appears.
                  if (admission.kind === 'replay') throw new StartCreationPending();
                  startEcho = { ...runInput.startHook, hookId: startHookId(effectiveRunId) };
                }
                const now = new Date();
                // Synthetic run_created is allocated BEFORE run_started so
                // the journal replays in causal order.
                const created = allocator.allocate({
                  eventType: 'run_created',
                  eventData: {
                    deploymentId: runInput.deploymentId,
                    workflowName: runInput.workflowName,
                    input: runInput.input,
                    executionContext: runInput.executionContext,
                    ...(startEcho !== undefined && { startHook: startEcho }),
                  },
                });
                const started = allocator.allocate();
                const attributes = runInput.attributes ?? {};
                const runDoc: Record<string, unknown> = {
                  runId: effectiveRunId,
                  workflowName: runInput.workflowName,
                  specVersion: effectiveSpecVersion,
                  status: 'running',
                  input: serializeNestedArrays(runInput.input),
                  executionContext: runInput.executionContext,
                  deploymentId: runInput.deploymentId,
                  attributes,
                  seqInBand: IN_BAND_SEQ_AT_RUN_CREATION + (fence ? 1 : 0),
                  ...(runInput.encryptionPublicKey !== undefined
                    ? { encryptionPublicKey: runInput.encryptionPublicKey }
                    : {}),
                  ...(runInput.dynamicWorkflowCode !== undefined
                    ? { dynamicWorkflowCode: serializeNestedArrays(runInput.dynamicWorkflowCode) }
                    : {}),
                  ...(startEcho !== undefined
                    ? { startHook: serializeNestedArrays(startEcho) }
                    : {}),
                  startedAt: now,
                  createdAt: now,
                  updatedAt: now,
                };
                tx.create(created.eventRef, created.record);
                tx.create(started.eventRef, started.record);
                tx.create(runRef, runDoc);
                const run: WorkflowRun = {
                  runId: effectiveRunId,
                  workflowName: runInput.workflowName,
                  specVersion: effectiveSpecVersion,
                  status: 'running',
                  input: runInput.input,
                  executionContext: runInput.executionContext,
                  deploymentId: runInput.deploymentId,
                  attributes,
                  encryptionPublicKey: runInput.encryptionPublicKey,
                  dynamicWorkflowCode: runInput.dynamicWorkflowCode,
                  startHook: startEcho as WorkflowRun['startHook'],
                  startedAt: now,
                  createdAt: now,
                  updatedAt: now,
                };
                return { record: started.record, bootstrappedRun: run };
              }

              throw new WorkflowRunNotFoundError(effectiveRunId);
            }

            const currentRun = runFromDoc(runSnap.data() as FirebaseFirestore.DocumentData);
            assertSpecSupported(currentRun.specVersion);

            // Terminal-state validation: runs cannot transition out of a
            // terminal state.
            if (isTerminalWorkflowRunStatus(currentRun.status)) {
              // Idempotent operation: run_cancelled on an already cancelled
              // run is allowed: record the event and return the run
              // unchanged.
              if (eventType === 'run_cancelled' && currentRun.status === 'cancelled') {
                const { eventRef, record } = allocator.allocate();
                tx.create(eventRef, record);
                return { record, unchangedRun: currentRun };
              }
              // For run_started on terminal runs, use RunExpiredError so
              // the runtime knows to exit without retrying.
              if (eventType === 'run_started') {
                throw new RunExpiredError(
                  `Workflow run "${effectiveRunId}" is already in terminal state "${currentRun.status}"`,
                );
              }
              throw new EntityConflictError(
                `Cannot transition run from terminal state "${currentRun.status}"`,
              );
            }

            // Idempotency: for run_started, if run is already running this
            // is a replay. Return existing run state without creating a
            // duplicate event.
            if (eventType === 'run_started' && currentRun.status === 'running') {
              return { record: null, unchangedRun: currentRun };
            }

            const now = new Date();
            const updates: Record<string, unknown> = { updatedAt: now };

            switch (eventType) {
              case 'run_started': {
                updates.status = 'running';
                if (!currentRun.startedAt) {
                  updates.startedAt = now;
                }
                // Non-final snapshots must not carry error/output/completedAt
                // (WorkflowRunSchema is a discriminated union on status).
                updates.output = FieldValue.delete();
                updates.error = FieldValue.delete();
                updates.errorCode = FieldValue.delete();
                updates.completedAt = FieldValue.delete();
                if (eventData?.input !== undefined) {
                  updates.input = serializeNestedArrays(eventData.input);
                }
                if (eventData?.deploymentId !== undefined) {
                  updates.deploymentId = eventData.deploymentId;
                }
                break;
              }
              case 'run_completed': {
                updates.status = 'completed';
                updates.completedAt = now;
                updates.error = FieldValue.delete();
                updates.errorCode = FieldValue.delete();
                if (eventData?.output !== undefined) {
                  updates.output = serializeNestedArrays(eventData.output);
                }
                break;
              }
              case 'run_failed': {
                updates.status = 'failed';
                updates.completedAt = now;
                updates.output = FieldValue.delete();
                // The error payload is opaque serialized data, stored
                // verbatim; errorCode is the only structured channel.
                if (eventData?.error !== undefined) {
                  updates.error = serializeNestedArrays(eventData.error);
                }
                if (typeof eventData?.errorCode === 'string') {
                  updates.errorCode = eventData.errorCode;
                }
                break;
              }
              case 'run_cancelled': {
                updates.status = 'cancelled';
                updates.completedAt = now;
                updates.output = FieldValue.delete();
                updates.error = FieldValue.delete();
                updates.errorCode = FieldValue.delete();
                break;
              }
            }

            // A retention-none run drops its user data in the terminal commit
            // itself, so the event keeps only its envelope.
            const purge = isRunTerminalEvent && purgesUserDataOnFinish(currentRun.attributes);
            if (purge) {
              Object.assign(updates, runPurgeUpdates(currentRun.startHook, now));
            }
            const { eventRef, record } = allocator.allocate(
              purge ? { purged: true, eventData: scrubEventData(eventType, eventData) ?? {} } : {},
            );
            tx.create(eventRef, record);
            tx.update(runRef, updates);
            return { record, purged: purge };
          },
        );

        if (startRefusedBy) {
          throw new HookConflictError(startRefusedBy.token, startRefusedBy.conflictingRunId, {
            kind: 'start',
          });
        }

        // Cleanup hooks and waits when run reaches terminal state
        if (isRunTerminalEvent && !txResult.unchangedRun) {
          const cleanup = async () => {
            await cleanupHooksAndWaits(effectiveRunId, true);
            if (txResult.purged) await purgeRunData(effectiveRunId);
          };
          if (batch) batch.afterCommit.push(cleanup);
          else await cleanup();
        }

        if (txResult.record === null) {
          // Idempotent run_started replay: no event was written.
          result = { run: txResult.unchangedRun };
        } else {
          result = {
            event: stripEventDataRefs(parseEventRecord(txResult.record), resolveData),
            run:
              txResult.bootstrappedRun ??
              txResult.unchangedRun ??
              (batch ? plannedRun(batch, runRef) : await getRun(effectiveRunId)),
          };
        }
        break;
      }

      // ============================================================
      // attr_set: merge attribute changes onto the run entity + event
      // atomically. A workflow-writer attr_set with a correlationId is
      // deduplicated by a claim document, so a replayed event cannot
      // apply (or log) twice.
      // ============================================================
      case 'attr_set': {
        const attrData = eventData as {
          changes: { key: string; value: string | null }[];
          writer: { type: 'workflow' } | { type: 'step'; stepId: string; attempt: number };
          allowReservedAttributes?: boolean;
        };
        validateAttributeEventDataSize(data.eventData);
        const claimRef =
          correlationId !== undefined && attrData.writer.type === 'workflow'
            ? runRef.collection('attr_claims').doc(correlationId)
            : undefined;

        result = await runEventTransaction(async (tx, allocator) => {
          const [runSnap, claimSnap] = await tx.getAll(
            ...(claimRef ? [runRef, claimRef] : [runRef]),
          );
          if (!runSnap.exists) {
            throw new WorkflowRunNotFoundError(effectiveRunId);
          }
          const currentRun = runFromDoc(runSnap.data() as FirebaseFirestore.DocumentData);
          assertSpecSupported(currentRun.specVersion);
          if (isTerminalWorkflowRunStatus(currentRun.status)) {
            throw new EntityConflictError(
              `Cannot set attributes on run in terminal state "${currentRun.status}"`,
            );
          }
          if (claimSnap?.exists) {
            throw new EntityConflictError(`Attribute event "${correlationId}" already exists`);
          }

          const currentAttributes = currentRun.attributes ?? {};
          validateAttributeChanges(attrData.changes, {
            existingKeys: Object.keys(currentAttributes),
            allowReservedAttributes: attrData.allowReservedAttributes === true,
          });
          const attributes = applyAttributeChanges(currentAttributes, attrData.changes);

          const now = new Date();
          const { eventRef, record } = allocator.allocate();
          tx.create(eventRef, record);
          if (claimRef) {
            tx.create(claimRef, { createdAt: now });
          }
          tx.update(runRef, { attributes, updatedAt: now });

          return {
            event: stripEventDataRefs(parseEventRecord(record), resolveData),
            run: { ...currentRun, attributes, updatedAt: now },
          };
        });
        break;
      }

      // ============================================================
      // step_created: create the step entity + event atomically.
      // Duplicates are rejected with EntityConflictError (matching the
      // postgres unique index on entity-creation events); the runtime's
      // concurrent-replay catch path swallows it.
      // ============================================================
      case 'step_created': {
        if (!correlationId) {
          throw new WorkflowWorldError('correlationId is required for step_created', {
            status: 400,
          });
        }
        const stepData = eventData as { stepName: string; input: unknown };
        const stepRef = runRef.collection('steps').doc(correlationId);

        result = await runEventTransaction(async (tx, allocator) => {
          const [runSnap, stepSnap] = await tx.getAll(runRef, stepRef);

          if (runSnap.exists) {
            assertSpecSupported((runSnap.data() as FirebaseFirestore.DocumentData).specVersion);
          }
          const runStatus = runSnap.exists
            ? String((runSnap.data() as FirebaseFirestore.DocumentData).status)
            : undefined;
          if (runStatus && isTerminalWorkflowRunStatus(runStatus)) {
            throw new EntityConflictError(
              `Cannot create new entities on run in terminal state "${runStatus}"`,
            );
          }

          if (stepSnap.exists) {
            throw new EntityConflictError(
              `step_created for correlationId "${correlationId}" already exists in run "${effectiveRunId}"`,
            );
          }

          const now = new Date();
          const { eventRef, record } = allocator.allocate();
          const stepDoc: Record<string, unknown> = {
            runId: effectiveRunId,
            stepId: correlationId,
            stepName: stepData.stepName,
            status: 'pending',
            input: serializeNestedArrays(stepData.input),
            attempt: 0,
            specVersion: effectiveSpecVersion,
            createdAt: now,
            updatedAt: now,
          };
          tx.create(eventRef, record);
          tx.create(stepRef, stepDoc);

          const step: Step = {
            runId: effectiveRunId,
            stepId: correlationId,
            stepName: stepData.stepName,
            status: 'pending',
            input: stepData.input,
            attempt: 0,
            specVersion: effectiveSpecVersion,
            createdAt: now,
            updatedAt: now,
          };
          return { event: stripEventDataRefs(parseEventRecord(record), resolveData), step };
        });
        break;
      }

      // ============================================================
      // Step lifecycle transitions. Terminal-state / retryAfter guards
      // and the event write all happen inside one transaction so a
      // concurrent terminal event aborts the loser instead of being
      // silently overwritten. A lazy step_started carrying step-creation
      // data creates the step on the fly (with a synthetic step_created
      // event at the prior slot); winning that create is the runtime's
      // exactly-once inline-execution ownership signal.
      // ============================================================
      case 'step_started':
      case 'step_completed':
      case 'step_failed':
      case 'step_retrying': {
        const eventType = data.eventType;
        if (!correlationId) {
          throw new WorkflowWorldError(`correlationId is required for ${eventType}`, {
            status: 400,
          });
        }
        const stepRef = runRef.collection('steps').doc(correlationId);
        const lazyStepStart = eventType === 'step_started' && isChildEntityCreationEvent(data);

        const txOut = await runEventTransaction(
          async (
            tx,
            allocator,
          ): Promise<{ record: Record<string, unknown>; stepCreated?: true }> => {
            const [stepSnap, runSnap] = await tx.getAll(stepRef, runRef);

            if (!stepSnap.exists) {
              if (!lazyStepStart) {
                throw new WorkflowWorldError(`Step "${correlationId}" not found`, {
                  status: 404,
                });
              }
              if (runSnap?.exists) {
                assertSpecSupported((runSnap.data() as FirebaseFirestore.DocumentData).specVersion);
              }
              const runStatus = runSnap?.exists
                ? String((runSnap.data() as FirebaseFirestore.DocumentData).status)
                : undefined;
              if (runStatus && isTerminalWorkflowRunStatus(runStatus)) {
                throw new EntityConflictError(
                  `Cannot create new entities on run in terminal state "${runStatus}"`,
                );
              }
              const lazyData = eventData as { stepName: string; input: unknown };
              const now = new Date();
              // A single-orchestrator run records an inline step's creation on
              // its step_started alone, which keeps the input.
              const creationOnStart =
                Number(runSnap?.data()?.specVersion ?? effectiveSpecVersion) >=
                SPEC_VERSION_SINGLE_ORCHESTRATOR;
              const created = creationOnStart
                ? undefined
                : allocator.allocate({
                    eventType: 'step_created',
                    eventData: { stepName: lazyData.stepName, input: lazyData.input },
                  });
              // The input belongs on the synthetic step_created; the start
              // keeps only the step name for replay's name check.
              const { input: _input, ...startedData } = eventData ?? {};
              const started = allocator.allocate(
                creationOnStart ? undefined : { eventData: startedData },
              );
              const stepDoc: Record<string, unknown> = {
                runId: effectiveRunId,
                stepId: correlationId,
                stepName: lazyData.stepName,
                status: 'running',
                input: serializeNestedArrays(lazyData.input),
                attempt: 1,
                specVersion: effectiveSpecVersion,
                startedAt: now,
                createdAt: now,
                updatedAt: now,
              };
              if (created) tx.create(created.eventRef, created.record);
              tx.create(started.eventRef, started.record);
              tx.create(stepRef, stepDoc);
              return { record: started.record, stepCreated: true };
            }

            // Exactly-once gate: an existing step means a concurrent handler
            // won the lazy create; the runtime maps this to `skipped`.
            if (lazyStepStart) {
              throw new EntityConflictError(`Step "${correlationId}" already created`);
            }

            const currentStep = stepFromDoc(stepSnap.data() as FirebaseFirestore.DocumentData);
            assertSpecSupported(currentStep.specVersion);

            // Terminal-state validation: steps cannot be modified once
            // completed or failed. The runtime relies on this to dedupe
            // redelivered step messages; without it, a late step_started
            // lands in the event log after step_completed and corrupts
            // replay.
            if (isTerminalStepStatus(currentStep.status)) {
              throw new EntityConflictError(
                `Cannot modify step in terminal state "${currentStep.status}"`,
              );
            }

            if (eventType === 'step_started') {
              // Retried steps may be scheduled for later. The runtime turns
              // TooEarlyError into a delayed queue retry.
              if (currentStep.retryAfter && currentStep.retryAfter.getTime() > Date.now()) {
                throw new TooEarlyError(
                  `Cannot start step "${correlationId}": retryAfter timestamp has not been reached yet`,
                  {
                    retryAfter: Math.ceil((currentStep.retryAfter.getTime() - Date.now()) / 1000),
                  },
                );
              }

              // On terminal runs, only steps that are already running may
              // proceed (to record their completion); new work must not
              // start on a cancelled run.
              // A redelivered start of a step that reads running is refused
              // too: nothing may begin on a finished run.
              if (runSnap?.exists) {
                const runStatus = String((runSnap.data() as FirebaseFirestore.DocumentData).status);
                if (isTerminalWorkflowRunStatus(runStatus)) {
                  throw new RunExpiredError(
                    `Cannot start step on run in terminal state "${runStatus}"`,
                  );
                }
              }
            } else if (runSnap?.exists) {
              const runStatus = String((runSnap.data() as FirebaseFirestore.DocumentData).status);
              if (isTerminalWorkflowRunStatus(runStatus) && currentStep.status !== 'running') {
                throw new RunExpiredError(
                  `Cannot modify non-running step on run in terminal state "${runStatus}"`,
                );
              }
            }

            // A purged run must not get its user data back from a late write.
            const purged =
              runSnap?.exists === true &&
              runDataPurged(runFromDoc(runSnap.data() as FirebaseFirestore.DocumentData));

            const now = new Date();
            const updates: Record<string, unknown> = { updatedAt: now };

            switch (eventType) {
              case 'step_started': {
                updates.status = 'running';
                updates.attempt = (currentStep.attempt || 0) + 1;
                if (!currentStep.startedAt) {
                  updates.startedAt = now;
                }
                // Clear retryAfter now that the step has started
                updates.retryAfter = FieldValue.delete();
                break;
              }
              case 'step_completed': {
                updates.status = 'completed';
                updates.completedAt = now;
                if (eventData?.result !== undefined && !purged) {
                  updates.output = serializeNestedArrays(eventData.result);
                }
                break;
              }
              case 'step_failed': {
                updates.status = 'failed';
                updates.completedAt = now;
                // Opaque serialized error, stored verbatim.
                if (eventData?.error !== undefined && !purged) {
                  updates.error = serializeNestedArrays(eventData.error);
                }
                break;
              }
              case 'step_retrying': {
                updates.status = 'pending';
                if (eventData?.error !== undefined && !purged) {
                  updates.error = serializeNestedArrays(eventData.error);
                }
                if (eventData?.retryAfter !== undefined) {
                  updates.retryAfter = new Date(eventData.retryAfter as string);
                }
                break;
              }
            }

            const { eventRef, record } = allocator.allocate(
              purged ? { purged: true, eventData: scrubEventData(eventType, eventData) ?? {} } : {},
            );
            tx.create(eventRef, record);
            tx.update(stepRef, updates);
            return { record };
          },
        );

        result = {
          event: stripEventDataRefs(parseEventRecord(txOut.record), resolveData),
          step: batch ? plannedStep(batch, stepRef) : await getStep(effectiveRunId, correlationId),
          ...(txOut.stepCreated ? { stepCreated: true as const } : {}),
        };
        break;
      }

      // ============================================================
      // hook_created: create hook entity + token index + event
      // atomically.
      //
      // Token uniqueness semantics:
      // - Same (runId, hookId) already owns the token and its
      //   hook_created event is in the log -> duplicate/replayed
      //   processing: throw EntityConflictError so the runtime's
      //   concurrent-replay catch path swallows it (matching
      //   step_created).
      // - Same (runId, hookId) without a hook_created event ->
      //   crash-orphaned hook entity from a pre-transactional version:
      //   complete the partial write by publishing the missing event.
      // - A different (runId, hookId) owns the token -> record a
      //   hook_conflict event so the workflow can fail gracefully when
      //   the hook is awaited.
      // ============================================================
      case 'hook_created': {
        if (!correlationId) {
          throw new WorkflowWorldError('correlationId is required for hook_created', {
            status: 400,
          });
        }
        if (isStartHookId(effectiveRunId, correlationId)) {
          throw new WorkflowWorldError(
            `Hook id "${correlationId}" belongs to the start hook of run "${effectiveRunId}"`,
            { status: 400 },
          );
        }
        const hookData = eventData as {
          token: string;
          metadata?: unknown;
          isSystem?: boolean;
          force?: boolean;
          tokenRetentionUntil?: unknown;
        };
        if (!hookData.token) {
          debug('[hook_created] Missing token in eventData');
        }
        const tokenRetentionUntil = parseTokenRetention(hookData.tokenRetentionUntil);
        const hookRef = runRef.collection('hooks').doc(correlationId);
        const tokenRef = firestore.collection('hooks_by_token').doc(hookData.token);

        // `createHook({ experimental_force: true })`: one transaction appends
        // hook_disposed{forceClaimedBy} to the victim's log, deletes its hook,
        // re-points the token and journals the claimer's hook_created. The
        // victim's hook document is in the read set of any concurrent
        // hook_received, so exactly one of them wins the commit.
        const takeOverToken = async (
          tx: EventTx,
          allocator: SlotAllocator,
          existing: FirebaseFirestore.DocumentData,
        ): Promise<{ event: Event; hook?: Hook }> => {
          // A hook_created already journaled for this hook means this is a
          // replay, whether or not the token has since moved on again.
          const own = await tx.get(
            eventsCol
              .where('correlationId', '==', correlationId)
              .where('eventType', '==', 'hook_created')
              .limit(1),
          );
          if (!own.empty) {
            throw new EntityConflictError(`Hook "${correlationId}" already created`);
          }

          const victimRunId = String(existing.runId);
          const victimHookId = String(existing.hookId);
          const victimRunRef = firestore.collection('workflow_runs').doc(victimRunId);
          const victimHookRef = victimRunRef.collection('hooks').doc(victimHookId);
          const [victimRunSnap, victimHookSnap] = await tx.getAll(victimRunRef, victimHookRef);
          const victimRun = victimRunSnap.exists
            ? (victimRunSnap.data() as FirebaseFirestore.DocumentData)
            : undefined;
          const victimRunning =
            victimRun !== undefined && !isTerminalWorkflowRunStatus(String(victimRun.status));

          // A victim whose runtime cannot read a force-claim disposal would
          // hang on it, so it is never taken from: the claimer gets the
          // ordinary conflict, marked as declined on purpose.
          if (
            victimRunning &&
            (typeof victimRun.specVersion === 'number' ? victimRun.specVersion : 0) <
              SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM
          ) {
            const { eventRef, record } = allocator.allocate({
              eventType: 'hook_conflict',
              eventData: {
                token: hookData.token,
                conflictingRunId: victimRunId,
                forceRefusedReason: 'victim-spec-version',
              },
            });
            tx.create(eventRef, record);
            return { event: stripEventDataRefs(parseEventRecord(record), resolveData) };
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

          if (victimRunning) {
            const disposalData = {
              token: hookData.token,
              forceClaimedBy: { runId: effectiveRunId, hookId: correlationId },
            };
            if (victimRunId === effectiveRunId) {
              const disposal = allocator.allocate({
                eventType: 'hook_disposed',
                correlationId: victimHookId,
                eventData: disposalData,
              });
              tx.create(disposal.eventRef, disposal.record);
            } else {
              // Read outside the transaction's read set, like readMaxSlot:
              // the create at the slot-named document arbitrates the race.
              const victimEvents = victimRunRef.collection('events');
              const tail = await victimEvents.orderBy('eventId', 'desc').limit(1).get();
              const tailSlot = tail.empty ? FIRST_EVENT_SLOT - 1 : eventIdToSlot(tail.docs[0].id);
              if (tailSlot === null) {
                throw new WorkflowWorldError(
                  `Run "${victimRunId}" predates slot identity and cannot accept new events.`,
                  { status: 500 },
                );
              }
              const disposedId = slotToEventId(tailSlot + 1);
              tx.create(victimEvents.doc(disposedId), {
                runId: victimRunId,
                eventId: disposedId,
                eventType: 'hook_disposed',
                correlationId: victimHookId,
                eventData: serializeEventData(disposalData),
                specVersion: victimRun.specVersion ?? effectiveSpecVersion,
                createdAt: new Date(),
              });
            }
          }
          if (victimHookSnap.exists) tx.delete(victimHookRef);

          const { eventRef, record } = allocator.allocate({
            eventData: { ...eventData, forceClaimedFrom: claimedFrom },
          });
          const hookDoc = {
            runId: effectiveRunId,
            hookId: correlationId,
            token: hookData.token,
            ownerId: '',
            projectId: '',
            environment: '',
            specVersion: effectiveSpecVersion,
            createdAt: new Date(),
            metadata: serializeNestedArrays(hookData.metadata),
            claimedFrom,
            ...(hookData.isSystem !== undefined ? { isSystem: hookData.isSystem } : {}),
            ...(tokenRetentionUntil !== undefined ? { tokenRetentionUntil } : {}),
          };
          tx.create(eventRef, record);
          tx.set(hookRef, hookDoc);
          tx.set(tokenRef, hookDoc);
          return {
            event: stripEventDataRefs(parseEventRecord(record), resolveData),
            hook: HookSchema.parse(compact({ ...hookDoc, metadata: hookData.metadata })),
          };
        };

        result = await runEventTransaction(async (tx, allocator) => {
          const [runSnap, tokenSnap] = await tx.getAll(runRef, tokenRef);

          // A hook_created landing after the terminal transition's
          // cleanup would orphan the token index forever; reject it.
          if (runSnap.exists) {
            assertSpecSupported((runSnap.data() as FirebaseFirestore.DocumentData).specVersion);
          }
          const runStatus = runSnap.exists
            ? String((runSnap.data() as FirebaseFirestore.DocumentData).status)
            : undefined;
          if (runStatus && isTerminalWorkflowRunStatus(runStatus)) {
            throw new EntityConflictError(
              `Cannot create new entities on run in terminal state "${runStatus}"`,
            );
          }

          // A claim whose owning run already finished is a crash leftover
          // (cleanup runs after the terminal commit), so it is reclaimable.
          let staleOwnerHook: FirebaseFirestore.DocumentReference | undefined;
          if (tokenSnap.exists) {
            const owner = tokenSnap.data() as FirebaseFirestore.DocumentData;
            if (owner.runId !== effectiveRunId) {
              const ownerRunRef = firestore.collection('workflow_runs').doc(String(owner.runId));
              const ownerSnap = await tx.get(ownerRunRef);
              const ownerStatus = ownerSnap.exists
                ? String((ownerSnap.data() as FirebaseFirestore.DocumentData).status)
                : undefined;
              if (
                ownerStatus !== undefined &&
                isTerminalWorkflowRunStatus(ownerStatus) &&
                !retentionActive(
                  (tokenSnap.data() as FirebaseFirestore.DocumentData).tokenRetentionUntil,
                  Date.now(),
                )
              ) {
                staleOwnerHook = ownerRunRef.collection('hooks').doc(String(owner.hookId));
              }
            }
          }

          if (tokenSnap.exists && staleOwnerHook === undefined) {
            const existing = tokenSnap.data() as FirebaseFirestore.DocumentData;

            if (existing.runId === effectiveRunId && existing.hookId === correlationId) {
              const existingEvent = await tx.get(
                eventsCol
                  .where('correlationId', '==', correlationId)
                  .where('eventType', '==', 'hook_created')
                  .limit(1),
              );

              if (!existingEvent.empty) {
                throw new EntityConflictError(`Hook "${correlationId}" already created`);
              }

              // Orphaned hook entity: publish the missing hook_created
              // event and return the persisted hook rather than mutating
              // it with this retry's payload.
              const { eventRef, record } = allocator.allocate();
              tx.create(eventRef, record);
              return {
                event: stripEventDataRefs(parseEventRecord(record), resolveData),
                hook: hookFromDoc(existing),
              };
            }

            if (hookData.force === true) {
              return await takeOverToken(tx, allocator, existing);
            }

            // Cross-hook / cross-run conflict: a different (runId, hookId)
            // holds this token. Record a hook_conflict event instead of
            // throwing.
            const { eventRef, record } = allocator.allocate({
              eventType: 'hook_conflict',
              eventData: { token: hookData.token, conflictingRunId: existing.runId },
            });
            tx.create(eventRef, record);
            return { event: stripEventDataRefs(parseEventRecord(record), resolveData) };
          }

          const now = new Date();
          const { eventRef, record } = allocator.allocate();
          const hookDoc = {
            runId: effectiveRunId,
            hookId: correlationId,
            token: hookData.token,
            ownerId: '',
            projectId: '',
            environment: '',
            specVersion: effectiveSpecVersion,
            createdAt: now,
            metadata: serializeNestedArrays(hookData.metadata),
            ...(hookData.isSystem !== undefined ? { isSystem: hookData.isSystem } : {}),
            ...(tokenRetentionUntil !== undefined ? { tokenRetentionUntil } : {}),
          };
          tx.create(eventRef, record);
          if (staleOwnerHook) tx.delete(staleOwnerHook);
          tx.set(hookRef, hookDoc);
          tx.set(tokenRef, hookDoc);

          return {
            event: stripEventDataRefs(parseEventRecord(record), resolveData),
            hook: HookSchema.parse(compact({ ...hookDoc, metadata: hookData.metadata })),
          };
        });
        break;
      }

      // ============================================================
      // hook_disposed: delete hook entity + token index atomically,
      // releasing the token for reuse by other hooks.
      // ============================================================
      case 'hook_disposed': {
        if (!correlationId) {
          throw new WorkflowWorldError('correlationId is required for hook_disposed', {
            status: 400,
          });
        }
        const hookRef = runRef.collection('hooks').doc(correlationId);

        result = await runEventTransaction(async (tx, allocator) => {
          const [hookSnap] = await tx.getAll(hookRef);
          if (!hookSnap.exists) {
            // Typed error: core's resume-or-start pattern matches this by
            // name via HookNotFoundError.is().
            throw new HookNotFoundError(correlationId);
          }
          const hookDoc = hookSnap.data() as FirebaseFirestore.DocumentData;
          assertSpecSupported(hookDoc.specVersion);

          const { eventRef, record } = allocator.allocate();
          tx.create(eventRef, record);
          tx.delete(hookRef);
          if (typeof hookDoc.token === 'string' && hookDoc.token.length > 0) {
            tx.delete(firestore.collection('hooks_by_token').doc(hookDoc.token));
          }
          return { event: stripEventDataRefs(parseEventRecord(record), resolveData) };
        });
        break;
      }

      // ============================================================
      // hook_received: event-only, but the hook must still exist;
      // a payload delivered concurrently with disposal must not be
      // silently appended to the event log.
      // ============================================================
      case 'hook_received': {
        if (!correlationId) {
          throw new WorkflowWorldError('correlationId is required for hook_received', {
            status: 400,
          });
        }
        const resumeId = params?.resumeId;
        const resumeRef =
          resumeId !== undefined ? runRef.collection('resumes').doc(resumeId) : undefined;
        result = await runEventTransaction(async (tx, allocator) => {
          // A resume already committed answers with its event, whatever
          // happened to the hook or run since.
          if (resumeRef) {
            const claim = await tx.get(resumeRef);
            if (claim.exists) {
              const committed = claim.data() as FirebaseFirestore.DocumentData;
              if (committed.hookId !== correlationId) {
                throw new EntityConflictError(
                  `hook_received resumeId "${resumeId}" already recorded for a different hook`,
                );
              }
              const digest = params?.resumePayloadDigest;
              if (
                digest !== undefined &&
                typeof committed.digest === 'string' &&
                committed.digest !== digest
              ) {
                throw new EntityConflictError(
                  `hook_received resumeId "${resumeId}" already recorded with a different payload`,
                );
              }
              const committedEvent = await tx.get(eventsCol.doc(String(committed.eventId)));
              return {
                event: stripEventDataRefs(
                  eventFromDoc(committedEvent.data() as FirebaseFirestore.DocumentData),
                  resolveData,
                ),
              };
            }
          }
          // A retained hook outlives its run but takes no deliveries.
          const ownRun = await tx.get(runRef);
          const ownStatus = ownRun.exists
            ? String((ownRun.data() as FirebaseFirestore.DocumentData).status)
            : undefined;
          if (ownStatus !== undefined && isTerminalWorkflowRunStatus(ownStatus)) {
            throw new RunExpiredError(
              `Workflow run "${effectiveRunId}" is already in terminal state "${ownStatus}"`,
            );
          }
          // Hooks live in per-run subcollections; match postgres semantics
          // (global lookup by hookId) with a collection-group query.
          const hookQuery = await tx.get(
            firestore.collectionGroup('hooks').where('hookId', '==', correlationId).limit(1),
          );
          if (hookQuery.empty) {
            // A hook another run took over answers with a redirect, so the
            // resume follows the token instead of dropping the payload.
            const disposal = await tx.get(
              eventsCol
                .where('correlationId', '==', correlationId)
                .where('eventType', '==', 'hook_disposed')
                .limit(1),
            );
            const disposed = disposal.empty
              ? undefined
              : (deserializeEventData(disposal.docs[0].data().eventData) as
                  | { token?: string; forceClaimedBy?: { runId?: string; hookId?: string } }
                  | undefined);
            const claimedBy = disposed?.forceClaimedBy;
            if (typeof claimedBy?.runId === 'string' && typeof claimedBy.hookId === 'string') {
              const requestToken = (eventData as { token?: unknown } | undefined)?.token;
              const token = typeof requestToken === 'string' ? requestToken : disposed?.token;
              const successor = token
                ? await tx.get(firestore.collection('hooks_by_token').doc(token))
                : undefined;
              const owner = successor?.exists
                ? (successor.data() as FirebaseFirestore.DocumentData)
                : undefined;
              throw new HookForceClaimedError(
                token ?? '',
                typeof owner?.runId === 'string' ? owner.runId : claimedBy.runId,
                typeof owner?.hookId === 'string' ? owner.hookId : claimedBy.hookId,
              );
            }
            throw new HookNotFoundError(correlationId);
          }
          assertSpecSupported(
            (hookQuery.docs[0].data() as FirebaseFirestore.DocumentData).specVersion,
          );
          const { eventRef, record, eventId } = allocator.allocate(
            resumeId !== undefined ? { resumeId } : {},
          );
          tx.create(eventRef, record);
          if (resumeRef) {
            tx.create(resumeRef, {
              hookId: correlationId,
              eventId,
              ...(params?.resumePayloadDigest !== undefined && {
                digest: params.resumePayloadDigest,
              }),
            });
          }
          return { event: stripEventDataRefs(parseEventRecord(record), resolveData) };
        });
        break;
      }

      // ============================================================
      // wait_created: create wait entity + event atomically. Duplicates
      // are rejected with EntityConflictError; core relies on this to
      // dedupe concurrent replays.
      // ============================================================
      case 'wait_created': {
        if (!correlationId) {
          throw new WorkflowWorldError('correlationId is required for wait_created', {
            status: 400,
          });
        }
        const waitRef = runRef.collection('waits').doc(correlationId);
        const waitId = `${effectiveRunId}-${correlationId}`;

        result = await runEventTransaction(async (tx, allocator) => {
          const [runSnap, waitSnap] = await tx.getAll(runRef, waitRef);

          if (runSnap.exists) {
            assertSpecSupported((runSnap.data() as FirebaseFirestore.DocumentData).specVersion);
          }
          const runStatus = runSnap.exists
            ? String((runSnap.data() as FirebaseFirestore.DocumentData).status)
            : undefined;
          if (runStatus && isTerminalWorkflowRunStatus(runStatus)) {
            throw new EntityConflictError(
              `Cannot create new entities on run in terminal state "${runStatus}"`,
            );
          }

          if (waitSnap.exists) {
            throw new EntityConflictError(`Wait "${correlationId}" already exists`);
          }

          const now = new Date();
          const resumeAt = eventData?.resumeAt
            ? new Date(eventData.resumeAt as string | number | Date)
            : undefined;
          const { eventRef, record } = allocator.allocate();
          const waitDoc: Record<string, unknown> = {
            waitId,
            runId: effectiveRunId,
            status: 'waiting',
            resumeAt,
            specVersion: effectiveSpecVersion,
            createdAt: now,
            updatedAt: now,
          };
          tx.create(eventRef, record);
          tx.create(waitRef, waitDoc);

          return {
            event: stripEventDataRefs(parseEventRecord(record), resolveData),
            wait: WaitSchema.parse(compact(waitDoc)),
          };
        });
        break;
      }

      // ============================================================
      // wait_completed: transition wait to 'completed'; duplicate
      // completions (wakeUpRun racing natural wake) are rejected with
      // EntityConflictError, which core swallows. A `wait_done` marker
      // written with every completion decides duplicates, because terminal
      // cleanup deletes the wait. Arrivals after the run's terminal event are
      // refused the same way, except a valid in-band completion on a spec 9+
      // run, which the contract keeps accepted after the run ended.
      // ============================================================
      case 'wait_completed': {
        if (!correlationId) {
          throw new WorkflowWorldError('correlationId is required for wait_completed', {
            status: 400,
          });
        }
        const waitRef = runRef.collection('waits').doc(correlationId);
        const doneRef = runRef.collection('wait_done').doc(correlationId);

        result = await runEventTransaction(async (tx, allocator) => {
          const [runSnap, waitSnap, doneSnap] = await tx.getAll(runRef, waitRef, doneRef);
          const runStatus = runSnap.exists
            ? String((runSnap.data() as FirebaseFirestore.DocumentData).status)
            : undefined;
          const singleOrchestrator =
            Number(runSnap.data()?.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR;
          // A single-orchestrator run's waits are completed only in-band.
          if (params?.inBand !== true && singleOrchestrator) {
            throw new WorkflowWorldError(
              "On a single-orchestrator run, wait_completed is written only by the run's orchestrator. Wake the run instead; its orchestrator completes the wait.",
              { status: 409, code: 'wait-completion-in-band-only' },
            );
          }
          const waitDoc = waitSnap.exists
            ? (waitSnap.data() as FirebaseFirestore.DocumentData)
            : undefined;
          if (waitDoc) assertSpecSupported(waitDoc.specVersion);
          if (doneSnap.exists || waitDoc?.status === 'completed') {
            throw new EntityConflictError(`Wait "${correlationId}" already completed`);
          }
          // Terminal fence: the run doc is read in the same transaction, so
          // a completion racing the terminal transition either commits ahead
          // of it or retries, re-reads, and refuses here. EntityConflictError,
          // not RunExpiredError: core's wakeUpRun counts only
          // EntityConflictError as a benign refusal and turns anything else
          // into an AggregateError for the caller.
          if (runStatus && isTerminalWorkflowRunStatus(runStatus)) {
            if (params?.inBand !== true || !singleOrchestrator) {
              throw new EntityConflictError(
                `Cannot complete wait on run in terminal state "${runStatus}"`,
              );
            }
            const purged = runDataPurged(
              runFromDoc(runSnap.data() as FirebaseFirestore.DocumentData),
            );
            const { eventRef, record } = allocator.allocate(purged ? { purged: true } : {});
            tx.create(eventRef, record);
            tx.create(doneRef, { completedAt: new Date() });
            return { event: stripEventDataRefs(parseEventRecord(record), resolveData) };
          }
          if (!waitDoc) {
            throw new WorkflowWorldError(`Wait "${correlationId}" not found`, {
              status: 404,
            });
          }

          const now = new Date();
          const { eventRef, record } = allocator.allocate();
          tx.create(eventRef, record);
          tx.update(waitRef, { status: 'completed', completedAt: now, updatedAt: now });
          tx.create(doneRef, { completedAt: now });

          return {
            event: stripEventDataRefs(parseEventRecord(record), resolveData),
            wait: waitFromDoc({
              ...waitDoc,
              status: 'completed',
              completedAt: now,
              updatedAt: now,
            }),
          };
        });
        break;
      }

      // ============================================================
      // rate_created / rate_acquired: the World decides the call in the same
      // transaction as the event, so a reservation exists exactly when its
      // event does. The committed event replaces the request.
      // ============================================================
      case 'rate_created':
      case 'rate_acquired': {
        if (!correlationId) {
          throw new WorkflowWorldError(`correlationId is required for ${data.eventType}`, {
            status: 400,
          });
        }
        const request = data;
        result = await runEventTransaction(async (tx, allocator) => {
          const runSnap = await tx.get(runRef);
          if (!runSnap.exists) throw new WorkflowRunNotFoundError(effectiveRunId);
          const run = runSnap.data() as FirebaseFirestore.DocumentData;
          assertSpecSupported(run.specVersion);
          const runStatus = String(run.status);
          if (isTerminalWorkflowRunStatus(runStatus)) {
            throw new EntityConflictError(
              request.eventType === 'rate_created'
                ? `Cannot create new entities on run in terminal state "${runStatus}"`
                : `Cannot acquire a rate limit slot on run in terminal state "${runStatus}"`,
            );
          }
          if (
            params?.inBand !== true ||
            !fence ||
            Number(run.specVersion ?? 0) < SPEC_VERSION_RATE_LIMITS
          ) {
            throw new WorkflowWorldError('Rate events require an in-band write on a spec 10 run', {
              status: 400,
            });
          }
          const decision = await decideRateWrite({
            tx,
            firestore,
            scope: rateLimitScope,
            runRef,
            request,
            createdAt: occurredAt ?? new Date(),
            readEvent: eventFromDoc,
          });
          const { eventRef, eventId, record } = allocator.allocate({
            eventType: decision.committed.eventType,
            eventData: decision.committed.eventData,
          });
          tx.create(eventRef, record);
          decision.apply(tx, eventIdToSlot(eventId) as number);
          return { event: stripEventDataRefs(parseEventRecord(record), resolveData) };
        });
        break;
      }

      // hook_conflict, noop (and any future event-only types): no entity
      // mutation, just an appended event.
      default: {
        result = await runEventTransaction(async (tx, allocator) => {
          const { eventRef, record } = allocator.allocate();
          tx.create(eventRef, record);
          return { event: stripEventDataRefs(parseEventRecord(record), resolveData) };
        });
        break;
      }
    }

    // run_started responses carry the per-run event ceiling and (unless the
    // caller opts out) a preload of the full log, on the fresh transition and
    // the idempotent already-running replay alike.
    if (data.eventType === 'run_started' && result.run) {
      if (!params?.skipPreload && result.events === undefined) {
        const page = await preloadAllEvents(effectiveRunId, resolveData);
        result = {
          ...result,
          maxEvents: maxEventsPerRun,
          events: page.events,
          cursor: page.cursor,
          hasMore: page.hasMore,
        };
      } else {
        result = { ...result, maxEvents: maxEventsPerRun };
      }
    }

    return result;
  }

  const create = (async (
    runId: string | null,
    data: RunCreatedEventRequest | CreateEventRequest,
    params?: CreateEventParams,
  ): Promise<EventResult> => {
    const result = await createImpl(runId, data, params);
    const resolveData = params?.resolveData ?? 'all';

    // Inline-delta optimization: the delta of events strictly after
    // `sinceCursor`, exactly what `events.list` would return right now. It
    // wins over the skipped-slot report (it is a strict superset and the only
    // one of the two that advances the caller's cursor), and applies to the
    // hook_conflict a claimed-token create commits instead.
    if (typeof params?.sinceCursor === 'string' && result.event) {
      const page = await listEvents({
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
   * Plan every item against one transaction and commit once, so the block
   * takes consecutive slots with no other writer between its items. A refused
   * item rolls back its own writes; later items of the same entity are then
   * refused too. Each retry replans from scratch against the advanced log.
   */
  const createBatch: NonNullable<Storage['events']['createBatch']> = async (
    runId,
    requests,
    params,
  ) => {
    const groups = groupBatch(requests, params);
    const inBand = params?.inBand === true;
    const expected = params?.expectedSeqInBand;
    const resolveData = params?.resolveData ?? 'all';
    const runRef = firestore.collection('workflow_runs').doc(runId);

    for (let attempt = 0; ; attempt++) {
      const baseSlot = await readMaxSlotOf(runId);
      try {
        const planned = await firestore.runTransaction(
          async (tx) => {
            const planner = new PlannedTransaction(tx);
            const runSnap = await planner.get(runRef);
            if (!runSnap.exists) throw new WorkflowRunNotFoundError(runId);
            const runDoc = runSnap.data() as FirebaseFirestore.DocumentData;
            assertSpecSupported(runDoc.specVersion);
            const current: unknown = runDoc.seqInBand;
            if (inBand && typeof current === 'number' && current !== expected) {
              throw new InBandSupersededError(
                `In-band write on run ${runId} expected seqInBand ${expected}, but the run is at ${current}. Another orchestrator wrote in-band events this one has not seen; stop writing and redeliver.`,
                { seqInBand: current },
              );
            }

            const ctx: BatchContext = { tx: planner, cursor: { next: baseSlot }, afterCommit: [] };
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
              const savepoint = planner.savepoint();
              const slotMark = ctx.cursor.next;
              const hookMark = ctx.afterCommit.length;
              try {
                const entries: BatchEventItemResult[] = [];
                let groupAdmitted = 0;
                for (const { event, occurredAt, stepCreatedAt, computeInstanceId } of group) {
                  const before = ctx.cursor.next;
                  const response = await createImpl(
                    runId,
                    event,
                    {
                      resolveData: params?.resolveData,
                      inBand: params?.inBand,
                      expectedSeqInBand: expected,
                      requestId: params?.requestId,
                      occurredAt,
                      stepCreatedAt,
                      computeInstanceId,
                    },
                    ctx,
                  );
                  if (!response.event) throw new EntityConflictError('Batch event did not append');
                  if (ctx.cursor.next > before) {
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
                planner.rollback(savepoint);
                ctx.cursor.next = slotMark;
                ctx.afterCommit.length = hookMark;
                refused.add(key);
                const code =
                  worldError?.code ??
                  (error.name === 'EntityConflictError' ? 'conflict' : error.name);
                for (const _ of group)
                  results.push({ status, message: error.message, error: code });
              }
            }
            if (inBand && typeof current === 'number' && admitted > 0) {
              planner.update(runRef, { seqInBand: current + admitted });
            }
            planner.flush();
            return { results, admitted, firstEvent, afterCommit: ctx.afterCommit };
          },
          { maxAttempts: 1 },
        );

        for (const step of planned.afterCommit) await step();
        const report =
          inBand && params?.eventCount !== undefined && planned.firstEvent
            ? await readSkippedSlots(planned.firstEvent, params.eventCount, resolveData)
            : undefined;
        return { results: planned.results, allocated: planned.admitted, ...report };
      } catch (err) {
        if (!isSlotContentionError(err) || attempt >= MAX_CREATE_ATTEMPTS) throw err;
        if (attempt >= 3) {
          await new Promise((resolve) =>
            globalThis.setTimeout(resolve, Math.ceil(Math.random() * 25 * attempt)),
          );
        }
      }
    }
  };

  const experimentalSetAttributes: NonNullable<
    Storage['runs']['experimentalSetAttributes']
  > = async (runId, changes, options) => {
    const runRef = firestore.collection('workflow_runs').doc(runId);
    return firestore.runTransaction(async (tx) => {
      const snap = await tx.get(runRef);
      if (!snap.exists) {
        throw new WorkflowRunNotFoundError(runId);
      }
      assertSpecSupported((snap.data() as FirebaseFirestore.DocumentData).specVersion);
      const current = ((snap.data() as FirebaseFirestore.DocumentData).attributes ?? {}) as Record<
        string,
        string
      >;
      validateAttributeChanges(changes, {
        existingKeys: Object.keys(current),
        allowReservedAttributes: options?.allowReservedAttributes === true,
      });
      const attributes = applyAttributeChanges(current, changes);
      tx.update(runRef, { attributes, updatedAt: new Date() });
      return { attributes };
    });
  };

  return {
    resumePendingPurges,
    experimental_snapshots: {
      save: saveSnapshot,
      load: loadSnapshot,
      delete: deleteSnapshotDocs,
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
            console.error(
              `[world-firestore-tasks] Failed to delete the data of run "${runId}":`,
              error,
            );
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
        let query: Query = firestore.collection('workflow_runs');

        if (params?.workflowName) {
          query = query.where('workflowName', '==', params.workflowName);
        }

        if (Array.isArray(params?.status)) {
          // An empty filter matches nothing.
          if (params.status.length === 0) {
            return { data: [], cursor: null, hasMore: false };
          }
          query = query.where('status', 'in', params.status);
        } else if (params?.status) {
          query = query.where('status', '==', params.status);
        }

        query = query.orderBy('createdAt', 'desc').limit(limit + 1);

        if (params?.pagination?.cursor) {
          const cursorDoc = await firestore
            .collection('workflow_runs')
            .doc(params.pagination.cursor)
            .get();
          if (cursorDoc.exists) {
            query = query.startAfter(cursorDoc);
          }
        }

        const snapshot = await query.get();
        const all = snapshot.docs;
        const values = all.slice(0, limit);
        const hasMore = all.length > limit;

        return {
          data: values.map((doc) => {
            const run = runFromDoc(doc.data());
            return filterRunData(run, params?.resolveData);
          }),
          cursor: values.at(-1)?.id ?? null,
          hasMore,
        };
      },

      experimentalSetAttributes,
    } as Storage['runs'],

    events: {
      create,
      createBatch,

      subscribe(
        runId: string,
        afterSlot: number,
        onEvent: (event: Event) => void,
        options?: EventsSubscribeOptions,
      ): () => void {
        let nextSlot = Math.max(afterSlot + 1, FIRST_EVENT_SLOT);
        let stopped = false;
        let stopListener: (() => void) | undefined;
        const stop = () => {
          stopped = true;
          stopListener?.();
        };
        const fail = (error: unknown) => {
          if (stopped) return;
          stop();
          options?.onError?.(error);
        };
        try {
          const events = firestore.collection('workflow_runs').doc(runId).collection('events');
          const tail =
            afterSlot >= FIRST_EVENT_SLOT
              ? events.where('eventId', '>', slotToEventId(afterSlot))
              : events;
          stopListener = tail.orderBy('eventId', 'asc').onSnapshot((snapshot) => {
            for (const change of snapshot.docChanges()) {
              if (stopped) return;
              if (change.type !== 'added') continue;
              const event = eventFromDoc(change.doc.data());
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
          }, fail);
        } catch (error) {
          queueMicrotask(() => fail(error));
        }
        if (stopped) stopListener?.();
        return stop;
      },

      async get(runId: string, eventId: string, params?: GetEventParams): Promise<Event> {
        const doc = await firestore
          .collection('workflow_runs')
          .doc(runId)
          .collection('events')
          .doc(eventId)
          .get();

        if (!doc.exists) {
          throw new WorkflowWorldError(`Event not found: ${eventId}`, {
            status: 404,
          });
        }

        const event = eventFromDoc(doc.data() as FirebaseFirestore.DocumentData);
        return stripEventDataRefs(event, params?.resolveData ?? 'all');
      },

      list: listEvents,

      async listByCorrelationId(
        params: ListEventsByCorrelationIdParams,
      ): Promise<PaginatedResponse<Event>> {
        const { correlationId, runId } = params;
        const limit = params?.pagination?.limit ?? 100;
        const sortOrder = params.pagination?.sortOrder || 'asc';
        const resolveData = params?.resolveData ?? 'all';

        // A correlationId identifies a step, hook or wait within its run, so
        // the lookup is always run-scoped. Requires the composite index
        // `correlationId ASC, runId ASC, eventId ASC|DESC` declared in
        // firestore.indexes.json.
        let query: Query = firestore
          .collectionGroup('events')
          .where('correlationId', '==', correlationId)
          .where('runId', '==', runId)
          .orderBy('eventId', sortOrder)
          .limit(limit + 1);

        if (params?.pagination?.cursor) {
          query = query.startAfter(params.pagination.cursor);
        }

        const snapshot = await query.get();
        const all = snapshot.docs;
        const values = all.slice(0, limit);
        const hasMore = all.length > limit;
        const lastEventId = values.at(-1)?.data().eventId;

        return {
          data: values.map((doc) => resolvePageEvent(eventFromDoc(doc.data()), resolveData)),
          cursor: typeof lastEventId === 'string' ? lastEventId : null,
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

        let query: Query = firestore
          .collection('workflow_runs')
          .doc(runId)
          .collection('steps')
          .orderBy('createdAt', 'desc')
          .limit(limit + 1);

        if (params?.pagination?.cursor) {
          const cursorDoc = await firestore
            .collection('workflow_runs')
            .doc(runId)
            .collection('steps')
            .doc(params.pagination.cursor)
            .get();
          if (cursorDoc.exists) {
            query = query.startAfter(cursorDoc);
          }
        }

        const snapshot = await query.get();
        const all = snapshot.docs;
        const values = all.slice(0, limit);
        const hasMore = all.length > limit;

        return {
          data: values.map((doc) => {
            const step = stepFromDoc(doc.data());
            return filterData(step, params?.resolveData, ['input', 'output']);
          }),
          cursor: values.at(-1)?.id ?? null,
          hasMore,
        };
      },
    } as Storage['steps'],

    hooks: {
      async get(hookId: string, params?: GetHookParams) {
        // NOTE: This method may not be used by @workflow/world-testing.
        // The hooks test typically uses hooks.getByToken() instead.
        // Collection group queries require composite indexes in production Firestore.

        // Query hooks across all runs by hookId
        // We need to use a collection group query since hooks are stored in subcollections
        try {
          const hooksQuery = await firestore
            .collectionGroup('hooks')
            .where('hookId', '==', hookId)
            .limit(1)
            .get();

          if (hooksQuery.empty) {
            throw new HookNotFoundError(hookId);
          }

          const doc = hooksQuery.docs[0];
          if (!(await hookAvailable(doc.data()))) throw new HookNotFoundError(hookId);
          const parsed = hookFromDoc(doc.data());
          const resolveData = params?.resolveData ?? 'all';
          return filterHookData(parsed, resolveData);
        } catch (error) {
          // Log and re-throw to help diagnose CI issues
          debug('[hooks.get] Error querying hooks:', error);
          throw error;
        }
      },

      async getByToken(token: string, params?: GetHookParams) {
        const doc = await firestore.collection('hooks_by_token').doc(token).get();

        if (!doc.exists || !(await hookAvailable(doc.data() as FirebaseFirestore.DocumentData))) {
          // Typed error: core's documented resume-or-start pattern matches
          // this by name via HookNotFoundError.is().
          throw new HookNotFoundError(token);
        }

        const parsed = hookFromDoc(doc.data() as FirebaseFirestore.DocumentData);
        const resolveData = params?.resolveData ?? 'all';
        return filterHookData(parsed, resolveData);
      },

      async list(params: ListHooksParams): Promise<PaginatedResponse<Hook>> {
        if (!params.runId) {
          throw new WorkflowWorldError('runId is required for listing hooks', {
            status: 400,
          });
        }
        const runId = params.runId;
        const limit = params?.pagination?.limit ?? 100;

        let query: Query = firestore
          .collection('workflow_runs')
          .doc(runId)
          .collection('hooks')
          .orderBy('createdAt', 'desc')
          .limit(limit + 1);

        if (params?.pagination?.cursor) {
          const cursorDoc = await firestore
            .collection('workflow_runs')
            .doc(runId)
            .collection('hooks')
            .doc(params.pagination.cursor)
            .get();
          if (cursorDoc.exists) {
            query = query.startAfter(cursorDoc);
          }
        }

        const snapshot = await query.get();
        const all = snapshot.docs;
        const values = all.slice(0, limit);
        const hasMore = all.length > limit;

        const availability = await Promise.all(values.map((doc) => hookAvailable(doc.data())));
        return {
          data: values
            .filter((_, i) => availability[i])
            .map((doc) => filterHookData(hookFromDoc(doc.data()), params?.resolveData ?? 'all')),
          cursor: values.at(-1)?.id ?? null,
          hasMore,
        };
      },
    },
  };
}
