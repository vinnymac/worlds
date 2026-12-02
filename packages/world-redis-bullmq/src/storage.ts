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
  BatchEventRequest,
  BulkCancelWorkflowRunResult,
  BulkCancelWorkflowRunsRequest,
  BulkCancelWorkflowRunsResult,
  CreateEventBatchParams,
  CreateEventParams,
  CreateEventRequest,
  DeleteRunDataResult,
  DeleteRunsDataRequest,
  DeleteRunsDataResult,
  Event,
  EventBatchResult,
  EventResult,
  GetEventParams,
  GetHookParams,
  GetStepParams,
  GetWorkflowRunParams,
  Hook,
  HookClaimedFrom,
  ListEventsByCorrelationIdParams,
  ListEventsParams,
  ListHooksParams,
  ListWorkflowRunStepsParams,
  ListWorkflowRunsParams,
  PaginatedResponse,
  EventsResolveData,
  EventsSubscribeOptions,
  EventLogSnapshot,
  ResolveData,
  RunCreatedEventRequest,
  Step,
  StepWithoutData,
  Storage,
  WaitForTerminalRunStatusParams,
  Wait,
  WorkflowRun,
  WorkflowRunWithoutData,
} from '@workflow/world';
import {
  applyAttributeChanges,
  BulkCancelWorkflowRunsRequestSchema,
  DeleteRunsDataRequestSchema,
  entityResolveData,
  EventSchema,
  eventIdToSlot,
  decodeSnapshotEnvelope,
  encodeSnapshotEnvelope,
  FIRST_EVENT_SLOT,
  HookSchema,
  IN_BAND_SEQ_AT_RUN_CREATION,
  isChildEntityCreationEvent,
  isHookEventRequiringExistence,
  isStartHookId,
  isStepEventType,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  mintedSpecVersion,
  readRunRetention,
  slotToEventId,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  SPEC_VERSION_SUPPORTS_SLOT_IDENTITY,
  START_HOOK_ADMISSION_REJECTED_CODE,
  START_HOOK_CANDIDATE_MAX_AGE_MS,
  StartHookSchema,
  startHookId,
  StepSchema,
  validateAttributeChanges,
  validateAttributeEventDataSize,
  WaitSchema,
  WorkflowRunSchema,
} from '@workflow/world';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { decodeTime, monotonicFactory } from 'ulid';
import {
  EARLIER_POSITION_FAILED,
  groupBatchRequests,
  RATE_DEFERRED,
  refusedItem,
} from './event-batch.js';
import type { EventFeed } from './event-feed.js';
import {
  assertRateKeyAllowed,
  decideReservation,
  decideWake,
  parseCreatedSlot,
  type RateDecision,
  type RateRequest,
  rateKeyDigest,
} from './rate-limits.js';
import { parseStoredEvents, resolveEventData } from './stored-event.js';
import { compact, debug, parseWithUint8Array, stringifyWithUint8Array } from './util.js';

interface RedisStorageConfig {
  redis: Redis;
  keyPrefix: string;
  /** See `RedisWorldConfig.maxEventsPerRun`. */
  maxEventsPerRun?: number;
  /** The version this World stamps on writes that carry none; defaults to
   * `mintedSpecVersion()`. */
  specVersion?: number;
  /** Enables `events.subscribe`; the World owns and closes it. */
  feed?: EventFeed;
}

/** Max retries for status-transition CAS loops. Statuses only move forward
 * (pending -> running -> terminal), so these settle in a few iterations. */
const MAX_CAS_ATTEMPTS = 5;

/** Slot events read per `events.subscribe` round trip. */
const SUBSCRIBE_PAGE = 100;

/** Re-read interval of `runs.waitForTerminalStatus`; a feed wake comes sooner. */
const TERMINAL_WAIT_POLL_MS = 1000;

/** Attribute merges contend arbitrarily: every parallel writer is allowed to
 * win eventually, so an 8-way fan-out can starve a 5-attempt loop. Those
 * loops get a higher ceiling plus jittered backoff (see casRetryDelay). */
const MAX_ATTR_CAS_ATTEMPTS = 12;

/** Immediate first retries, then decorrelated exponential backoff capped at
 * 50ms, mirroring world-postgres. */
function casRetryDelay(attempt: number): number {
  if (attempt < 2) return 0;
  return Math.random() * Math.min(50, 5 * 2 ** (attempt - 2));
}

/** Cap for the per-run event stream mirror (`events:stream:{runId}`), so the
 * observability mirror cannot grow unbounded. Trimming is approximate (`~`)
 * for efficiency. */
const EVENT_STREAM_MAXLEN = 1000;

/** Error reply of a script whose expected in-band count is stale. */
const IN_BAND_SUPERSEDED_REPLY = 'IN_BAND_SUPERSEDED';

/** Rate commits retry while other reservations move the key; each failed
 * attempt means another commit landed, so the key always makes progress. */
const MAX_RATE_ATTEMPTS = 64;

/** Step writes `create` accepts without reading their run (upstream parity). */
const SKIP_RUN_VALIDATION: ReadonlySet<string> = new Set(['step_completed', 'step_retrying']);

/** Replans a batch makes before it reports contention. */
const MAX_BATCH_ATTEMPTS = 32;

/** Lost commits on one rate key after which a batch defers its rate items. */
const RATE_DEFER_AFTER = 4;

/** wfApplyBatch's first payload ARGV. */
const BATCH_PAYLOAD_ARGV = 9;

/** A batch's own earlier append, as a correlation's latest event. */
const BATCH_APPEND = '\u0000batch';

/** Attempts at claiming a hook token before a changing owner is an error. */
const HOOK_CLAIM_ATTEMPTS = 8;

/** What a hook_created does about the token's current owner. */
interface HookCreatePlan {
  mode: 'create' | 'conflict' | 'claim' | 'replace';
  /** The owning hookId as read, '' when unclaimed. */
  expectedHookId: string;
  /** Another hook holding the token. */
  owner?: { hookId: string; runId: string; run?: WorkflowRun; state: HookOwnerState };
  /** A force claim refused because the owner's runtime cannot read it. */
  refused: boolean;
}

/** Whether a token's holder keeps it: its run is live, its run ended but
 * its retention still runs, or neither (the token is free to take). */
type HookOwnerState = 'live' | 'retained' | 'free';

/** Longest Hook retention accepted, as world-mysql's default. */
const HOOK_RETENTION_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;

/** A stored hook: the entity plus the retention end in epoch ms, which the
 * scripts read (HookSchema strips it on the way out). */
type StoredHook = Hook & { retainUntilMs?: number };

function storedHook(hook: Hook): StoredHook {
  const until = hook.tokenRetentionUntil;
  return until ? { ...hook, retainUntilMs: until.getTime() } : hook;
}

/** A token holder's state at `nowMs`; the scripts judge it the same way
 * (LUA_HOOK_OWNER_STATE_FN). */
function ownerState(hook: StoredHook, run: WorkflowRun | undefined, nowMs: number): HookOwnerState {
  if (run && !isTerminalWorkflowRunStatus(run.status)) return 'live';
  return (hook.retainUntilMs ?? 0) > nowMs ? 'retained' : 'free';
}

/** Refuse a retention past the limit before anything is claimed. */
function refuseRetentionBeyondLimit(until: Date | undefined, nowMs: number): void {
  if (until && until.getTime() > nowMs + HOOK_RETENTION_LIMIT_MS) {
    throw new WorkflowWorldError(
      `Hook minimum retention cannot exceed ${HOOK_RETENTION_LIMIT_MS / 86_400_000} days in this World.`,
      { status: 400 },
    );
  }
}

/** Per-run event ceiling reported to core, mirroring the Vercel World. */
const DEFAULT_MAX_EVENTS_PER_RUN = 25_000;

/** Resolve the per-run event ceiling surfaced as `EventResult.maxEvents`:
 * explicit config, then `WORKFLOW_MAX_EVENTS`, then the default. A
 * non-positive configured value throws rather than being ignored. */
function resolveMaxEventsPerRun(configured: number | undefined): number {
  if (configured !== undefined) {
    if (!Number.isInteger(configured) || configured <= 0) {
      throw new TypeError(
        `maxEventsPerRun must be a positive integer, received ${String(configured)}`,
      );
    }
    return configured;
  }
  const raw = process.env.WORKFLOW_MAX_EVENTS;
  const parsed = raw !== undefined ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_EVENTS_PER_RUN;
}

/** Epoch ms encoded in the trailing ULID of a legacy `wevt_<ulid>` event id.
 * Legacy (pre-slot) runs keep time-ordered scores; slot runs never use this. */
function eventIdTime(eventId: string): number {
  return decodeTime(eventId.slice(eventId.lastIndexOf('_') + 1));
}

/** True when the run's log predates slot identity. Covers true legacy runs
 * (spec <= 1 or unstamped) AND v4 event-sourced runs (spec 2..5): both hold
 * `wevt_` ULID logs scored by epoch ms, over which slot arithmetic would
 * mint an `evnt_` id at a nonsense position. The committing Lua enforces the
 * same boundary from the log tail itself. */
function isPreSlotSpecVersion(v: number | undefined): boolean {
  return v === undefined || v < SPEC_VERSION_SUPPORTS_SLOT_IDENTITY;
}

/** Digest of a stored entity's JSON, used as the compare value for the CAS
 * scripts. Sending the digest instead of the whole prior payload halves the
 * bytes on every entity update; the scripts hash the stored value with
 * `redis.sha1hex` and compare, so the check stays byte-exact. */
function casDigest(json: string): string {
  return createHash('sha1').update(json).digest('hex');
}

/** The refusal a run in terminal `status` gives an event; the idempotent
 * repeat of `run_cancelled` is the caller's to answer first. */
function refuseOnTerminalRun(
  data: CreateEventRequest | RunCreatedEventRequest,
  runId: string,
  status: string,
): void {
  if (data.eventType === 'run_started') {
    throw new RunExpiredError(`Workflow run "${runId}" is already in terminal state "${status}"`);
  }
  if (isTerminalRunEventType(data.eventType)) {
    throw new EntityConflictError(`Cannot transition run from terminal state "${status}"`);
  }
  // A lazy step_started creates a step, so it is refused here too.
  if (isChildEntityCreationEvent(data)) {
    throw new EntityConflictError(
      `Cannot create new entities on run in terminal state "${status}"`,
    );
  }
  if (data.eventType === 'attr_set') {
    throw new EntityConflictError(`Cannot set attributes on run in terminal state "${status}"`);
  }
}

/**
 * The refusal a step event (other than step_created) gets from its step and
 * run: `step` is null when absent, `runStatus` undefined when unread.
 */
function refuseStepEvent(
  data: CreateEventRequest | RunCreatedEventRequest,
  stepId: string,
  step: Step | null,
  lazyStart: boolean,
  runStatus: string | undefined,
): void {
  if (!step) {
    if (!lazyStart) throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
    return;
  }
  // Lazy start exactly-once gate: a lazy step_started always CREATES the
  // step. An existing step means a concurrent handler won the create;
  // EntityConflictError maps to `skipped` in the runtime's executeStep.
  if (lazyStart) throw new EntityConflictError(`Step "${stepId}" already created`);
  if (isTerminalStepStatus(step.status)) {
    throw new EntityConflictError(`Cannot modify step in terminal state "${step.status}"`);
  }
  // A step_started begins work nothing will consume on a finished run,
  // so it is refused even when a redelivery finds the step running.
  if (runStatus !== undefined && isTerminalWorkflowRunStatus(runStatus)) {
    if (step.status !== 'running' || data.eventType === 'step_started') {
      throw new RunExpiredError(
        `Cannot ${data.eventType === 'step_started' ? 'start' : 'modify non-running'} step on run in terminal state "${runStatus}"`,
      );
    }
  }
}

type StepUpdateRequest = Extract<
  CreateEventRequest,
  { eventType: 'step_started' | 'step_completed' | 'step_failed' | 'step_retrying' }
>;

/** The fields a step transition sets on its existing step. */
function stepUpdateFields(
  data: StepUpdateRequest,
  existing: Step,
  now: Date,
): Record<string, unknown> {
  switch (data.eventType) {
    case 'step_started':
      // Retry backoff gate: reject early starts so the queue redelivers
      // after the remaining backoff instead of burning retry attempts.
      if (existing.retryAfter && existing.retryAfter.getTime() > Date.now()) {
        throw new TooEarlyError(
          `Cannot start step "${data.correlationId}": retryAfter timestamp has not been reached yet`,
          { retryAfter: Math.ceil((existing.retryAfter.getTime() - Date.now()) / 1000) },
        );
      }
      return {
        status: 'running' as const,
        attempt: existing.attempt + 1,
        startedAt: existing.startedAt ?? now,
        retryAfter: undefined,
      };
    case 'step_completed':
      return { status: 'completed' as const, output: data.eventData?.result, completedAt: now };
    case 'step_failed':
      // The serialized error is stored verbatim.
      return { status: 'failed' as const, error: data.eventData.error, completedAt: now };
    case 'step_retrying':
      return {
        status: 'pending' as const,
        error: data.eventData.error,
        retryAfter: data.eventData.retryAfter,
      };
  }
}

/** A step as step_created (or, already started, a lazy step_started) creates it. */
function newStepEntity(
  runId: string,
  stepId: string,
  creation: { stepName: string; input: unknown },
  specVersion: number,
  now: Date,
  started: boolean,
): Record<string, unknown> {
  return {
    runId,
    stepId,
    stepName: creation.stepName,
    input: creation.input,
    ...(started
      ? { status: 'running' as const, attempt: 1, startedAt: now }
      : { status: 'pending' as const, attempt: 0 }),
    specVersion,
    createdAt: now,
    updatedAt: now,
  };
}

/** A wait as wait_created creates it. */
function newWaitEntity(
  runId: string,
  correlationId: string,
  resumeAt: Date,
  specVersion: number,
  now: Date,
): Record<string, unknown> {
  return {
    waitId: `${runId}-${correlationId}`,
    runId,
    status: 'waiting' as const,
    resumeAt,
    completedAt: undefined,
    createdAt: now,
    updatedAt: now,
    specVersion,
  };
}

/** The fields run_completed / run_failed set besides status and timestamps. */
function terminalRunFields(
  data: Extract<CreateEventRequest, { eventType: 'run_completed' | 'run_failed' }>,
): Record<string, unknown> {
  return data.eventType === 'run_completed'
    ? { output: data.eventData?.output, error: undefined }
    : { output: undefined, error: data.eventData.error, errorCode: data.eventData.errorCode };
}

/**
 * Filter hook data based on resolveData parameter
 */
function filterHookData(hook: Hook, resolveData: ResolveData): Hook {
  if (resolveData === 'none' && 'metadata' in hook) {
    const { metadata: _, ...rest } = hook;
    return { metadata: undefined, ...rest };
  }
  return hook;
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
    const { input: _, output: __, dynamicWorkflowCode: ___, ...rest } = run;
    return { input: undefined, output: undefined, ...rest };
  }
  return run;
}

/**
 * Refuse creating-write fields whose capability this World does not declare.
 * Core gates both on the capability, so reaching here means a caller skipped
 * the gate; dropping the field would lose user data silently.
 */
function refuseUndeclaredStartFields(eventData: { dynamicWorkflowCodeRef?: string }): void {
  if (eventData.dynamicWorkflowCodeRef !== undefined) {
    throw new WorkflowWorldError(
      'This World does not support deferred dynamic workflow code refs; send the code inline',
      { status: 400 },
    );
  }
}

/** A permanent refusal of a start Hook request. */
function startHookRejected(message: string, reason: string): WorkflowWorldError {
  return new WorkflowWorldError(message, {
    status: 400,
    code: START_HOOK_ADMISSION_REJECTED_CODE,
    reason,
  });
}

/** Whether a candidate run id was minted past the orphan bound. */
function startCandidateExpired(runId: string, nowMs: number): boolean {
  let minted: number;
  try {
    minted = decodeTime(runId.replace(/^wrun_/, ''));
  } catch {
    throw startHookRejected(`Start Hook candidate "${runId}" has no ULID time`, 'invalid');
  }
  return nowMs - minted > START_HOOK_CANDIDATE_MAX_AGE_MS;
}

/** How long a refused candidate's decision is kept: past the orphan bound
 * every later attempt is refused by age instead. */
const START_HOOK_DECISION_TTL_MS = START_HOOK_CANDIDATE_MAX_AGE_MS + 60 * 60 * 1000;

// ============================================================
// Lua Scripts for Atomic Multi-Key Writes
// ============================================================
// Each script encapsulates a multi-key write operation to ensure
// atomicity. Lua scripts execute as a single atomic operation in
// Redis, preventing partial writes on connection failures AND
// check-then-write races between concurrent replays.
//
// Every script that appends an event allocates the event's slot INSIDE the
// script: the read-max and the append happen in one EVAL, so two concurrent
// writers can never take the same position and the log stays dense from 1.

/**
 * Shared Lua helper: append an event at the next free slot of the run's log.
 * The by_run zset scores events by slot, so the max score + 1 IS the next
 * position. The event id is minted here (`evnt_` + zero-padded slot) and
 * substituted into the JSON payload via a caller-provided placeholder.
 *
 * Identity guard: a non-empty log whose tail is not an `evnt_` slot id is a
 * pre-slot (`wevt_` ULID) log scored by epoch ms. Slot arithmetic over such
 * scores would mint an `evnt_` id at a nonsense position, so the append
 * refuses instead. The guard lives here, at the commit, so it holds even
 * when a caller mis-routes.
 *
 * Empty-log guard: with no tail to inspect, the run entity settles the
 * question. Minting slot 1 requires a slot-era run (specVersion >=
 * SPEC_VERSION_SUPPORTS_SLOT_IDENTITY, guaranteed for runs this world
 * creates). A run entity stamped pre-slot refuses; a missing run entity is
 * an orphan log born slot-mode and is allowed (upstream parity).
 */
const LUA_APPEND_EVENT_FN = `
  local SLOT_SPEC = ${SPEC_VERSION_SUPPORTS_SLOT_IDENTITY}
  -- Every script that appends passes its run's in-band fence, mirror and
  -- expiry marker keys last, and the expected in-band count ('' for an
  -- out-of-band write) as its last ARGV. A stale count writes nothing.
  local inBand = nil
  if ARGV[#ARGV] ~= '' then
    inBand = tonumber(redis.call('GET', KEYS[#KEYS - 2]) or '${IN_BAND_SEQ_AT_RUN_CREATION}')
    if inBand ~= tonumber(ARGV[#ARGV]) then
      return redis.error_reply('${IN_BAND_SUPERSEDED_REPLY}')
    end
  end
  -- Mirror into the run's event stream unless the run's data was purged.
  -- An append to another run's log passes that run's pair explicitly.
  local function mirrorEvent(eventId, json, mirrorKey, expiredKey)
    if redis.call('EXISTS', expiredKey or KEYS[#KEYS]) == 1 then
      return
    end
    local eventType = string.match(json, '^{"eventType":"([^"]*)"')
      or cjson.decode(json)['eventType']
    redis.call('XADD', mirrorKey or KEYS[#KEYS - 1], 'MAXLEN', '~', ${EVENT_STREAM_MAXLEN}, '*',
      'eventId', eventId, 'eventType', eventType, 'payload', json)
  end
  local function appendEvent(byRunKey, byCorrKey, eventKeyPrefix, eventJson, placeholder, runKey,
      mirrorKey, expiredKey)
    local top = redis.call('ZREVRANGE', byRunKey, 0, 0, 'WITHSCORES')
    local slot = 1
    if top[2] then
      if string.sub(top[1], 1, 5) ~= 'evnt_' then
        error({err = 'event log identity conflict on ' .. byRunKey
          .. ': slot-mode append against pre-slot log tail ' .. top[1]
          .. '; refusing to mint an evnt_ id into a ULID log'})
      end
      slot = tonumber(top[2]) + 1
    else
      local runJson = redis.call('GET', runKey)
      if runJson then
        local sv = cjson.decode(runJson)['specVersion']
        if not sv or sv < SLOT_SPEC then
          error({err = 'event log identity conflict on ' .. byRunKey
            .. ': slot-mode append on pre-slot run (specVersion ' .. tostring(sv)
            .. ') with an empty log; refusing to mint slot 1'})
        end
      end
    end
    local body = tostring(slot)
    local eventId = 'evnt_' .. string.rep('0', 26 - #body) .. body
    local json = string.gsub(eventJson, placeholder, eventId)
    redis.call('SET', eventKeyPrefix .. eventId, json)
    redis.call('ZADD', byRunKey, slot, eventId)
    -- Wakes events.subscribe callers; the channel is the index key's name.
    redis.call('PUBLISH', byRunKey, slot)
    if byCorrKey ~= '' then
      redis.call('ZADD', byCorrKey, slot, eventId)
    end
    mirrorEvent(eventId, json, mirrorKey, expiredKey)
    -- In-band positions count only on the fenced run's own log.
    if inBand and not mirrorKey then
      inBand = inBand + 1
      redis.call('SET', KEYS[#KEYS - 2], inBand)
    end
    return eventId
  end
`;

/**
 * Append one event. Slot mode allocates the position at the commit; explicit
 * mode (pre-slot runs only) stores a caller-minted `wevt_` ULID with a
 * time-based score, keeping pre-slot logs internally consistent. Explicit
 * mode carries the mirror-image identity guard: a `wevt_` id never lands on
 * a log whose tail is a slot id.
 *
 * Terminal guard (ARGV[7]): externally-originated events (hook deliveries)
 * can race a terminal transition past the JS validation reads. With the flag
 * set, the commit re-reads the run and refuses when it is already terminal,
 * closing the check-then-append TOCTOU at the store.
 *
 * Existence guard (ARGV[8]): a hook delivery commits only while KEYS[4], the
 * hook entity, still exists, so a disposal or force claim refuses it.
 *
 * Disposal (ARGV[9]): a hook_disposed deletes KEYS[4], the hook, its index
 * entry and its token (while the token still names it) with its event.
 *
 * Resume claim (ARGV[12]): a keyed hook delivery answers with the event its
 * resume ID already claimed in KEYS[5], ahead of every guard, so a retry
 * after disposal or the run's end still converges. Otherwise it claims the
 * ID for the event it appends.
 *
 * KEYS[1] = events by run index key
 * KEYS[2] = events by correlation index key (or placeholder)
 * KEYS[3] = run key
 * KEYS[4] = guarded entity key (or placeholder)
 * KEYS[5] = the run's resume claims hash
 * KEYS[6] = in-band fence key
 * KEYS[7] = event mirror stream key
 * KEYS[8] = expiry marker key
 * ARGV[1] = event key prefix (event:{runId}:)
 * ARGV[2] = event JSON (with placeholder id in slot mode, final in explicit)
 * ARGV[3] = placeholder
 * ARGV[4] = has correlation ("1" or "0")
 * ARGV[5] = explicit event ID ('' = allocate a slot)
 * ARGV[6] = explicit score ('' unless explicit)
 * ARGV[7] = reject when the run is terminal ("1" or "0")
 * ARGV[8] = reject when KEYS[4] is missing ("1" or "0")
 * ARGV[9] = token key of the hook to dispose ('' = none)
 * ARGV[10] = hooks index key of the hook to dispose
 * ARGV[11] = hook ID to dispose
 * ARGV[12] = resume ID ('' = none)
 * ARGV[13] = hook ID the resume delivers to
 * ARGV[14] = payload digest of the resume ('' = none)
 * ARGV[15] = expected in-band count ('' = out of band)
 * Returns: [eventId, 0] when committed, [eventId, 1] for an earlier claim
 */
const LUA_APPEND_EVENT = `${LUA_APPEND_EVENT_FN}
  local function claimResume(eventId)
    if ARGV[12] ~= '' then
      local claim = {eventId = eventId, hookId = ARGV[13]}
      if ARGV[14] ~= '' then
        claim['digest'] = ARGV[14]
      end
      redis.call('HSET', KEYS[5], ARGV[12], cjson.encode(claim))
    end
    return {eventId, 0}
  end
  if ARGV[12] ~= '' then
    local raw = redis.call('HGET', KEYS[5], ARGV[12])
    if raw then
      local claim = cjson.decode(raw)
      if claim['hookId'] ~= ARGV[13] then
        error({err = 'resume claim conflict: ' .. ARGV[12] .. ' belongs to another hook'})
      end
      if ARGV[14] ~= '' and claim['digest'] and claim['digest'] ~= ARGV[14] then
        error({err = 'resume claim conflict: ' .. ARGV[12] .. ' carried another payload'})
      end
      return {claim['eventId'], 1}
    end
  end
  if ARGV[7] == '1' then
    local runJson = redis.call('GET', KEYS[3])
    if runJson then
      local status = cjson.decode(runJson)['status']
      if status == 'completed' or status == 'failed' or status == 'cancelled' then
        error({err = 'post-terminal append rejected on ' .. KEYS[1]
          .. ': run is ' .. status})
      end
    end
  end
  if ARGV[8] == '1' and redis.call('EXISTS', KEYS[4]) == 0 then
    error({err = 'guarded entity missing: ' .. KEYS[4]})
  end
  if ARGV[9] ~= '' then
    redis.call('DEL', KEYS[4])
    if redis.call('GET', ARGV[9]) == ARGV[11] then
      redis.call('DEL', ARGV[9])
    end
    redis.call('ZREM', ARGV[10], ARGV[11])
  end
  if ARGV[5] ~= '' then
    local top = redis.call('ZREVRANGE', KEYS[1], 0, 0)
    if top[1] and string.sub(top[1], 1, 5) == 'evnt_' then
      error({err = 'event log identity conflict on ' .. KEYS[1]
        .. ': legacy-mode append against slot log tail ' .. top[1]
        .. '; refusing to mint a wevt_ id into a slot log'})
    end
    redis.call('SET', ARGV[1] .. ARGV[5], ARGV[2])
    redis.call('ZADD', KEYS[1], tonumber(ARGV[6]), ARGV[5])
    if ARGV[4] == '1' then
      redis.call('ZADD', KEYS[2], tonumber(ARGV[6]), ARGV[5])
    end
    mirrorEvent(ARGV[5], ARGV[2])
    return claimResume(ARGV[5])
  end
  return claimResume(
    appendEvent(KEYS[1], ARGV[4] == '1' and KEYS[2] or '', ARGV[1], ARGV[2], ARGV[3], KEYS[3]))
`;

/**
 * Commit a rate limit decision: the key's new arrival time and the call's
 * event, refused when the run ended. A changed key or a call that gained an
 * event since the caller read them writes nothing, so the caller decides
 * again.
 *
 * KEYS[1] = events by run index key
 * KEYS[2] = events by correlation index key
 * KEYS[3] = run key
 * KEYS[4] = rate key
 * KEYS[5] = in-band fence key
 * KEYS[6] = event mirror stream key
 * KEYS[7] = expiry marker key
 * ARGV[1] = event key prefix
 * ARGV[2] = event JSON (placeholder id)
 * ARGV[3] = placeholder
 * ARGV[4] = the call's latest event ID read ('' = none)
 * ARGV[5] = the rate key's arrival time read ('' = none)
 * ARGV[6] = new arrival time in microseconds ('' = keep)
 * ARGV[7] = unix ms at which the new arrival time lapses
 * ARGV[8] = expected in-band count
 * Returns: [0, ''] when the key or the call moved, [1, eventId] when committed
 */
const LUA_RATE_EVENT = `${LUA_APPEND_EVENT_FN}
  local runJson = redis.call('GET', KEYS[3])
  local status = runJson and cjson.decode(runJson)['status']
  if not runJson or status == 'completed' or status == 'failed' or status == 'cancelled' then
    error({err = 'post-terminal append rejected on ' .. KEYS[1]})
  end
  local latest = redis.call('ZREVRANGE', KEYS[2], 0, 0)[1] or ''
  if latest ~= ARGV[4] or (redis.call('GET', KEYS[4]) or '') ~= ARGV[5] then
    return {0, ''}
  end
  if ARGV[6] ~= '' then
    redis.call('SET', KEYS[4], ARGV[6])
    redis.call('PEXPIREAT', KEYS[4], ARGV[7])
  end
  return {1, appendEvent(KEYS[1], KEYS[2], ARGV[1], ARGV[2], ARGV[3], KEYS[3])}
`;

/**
 * hookOwnerState(hookJson, runJson, nowMs): 'live' while the holder's run is
 * not terminal, 'retained' while its retention runs past that, else 'free'.
 * Mirrors `ownerState` in the storage.
 */
const LUA_HOOK_OWNER_STATE_FN = `
local function hookOwnerState(hookJson, runJson, nowMs)
  if runJson then
    local status = cjson.decode(runJson)['status']
    if status ~= 'completed' and status ~= 'failed' and status ~= 'cancelled' then
      return 'live'
    end
  end
  local retainUntil = hookJson and tonumber(cjson.decode(hookJson)['retainUntilMs'])
  if retainUntil and retainUntil > tonumber(nowMs) then
    return 'retained'
  end
  return 'free'
end
`;

/**
 * Atomically create a run entity with all its indexes AND its creation
 * event. An existing run arbitrates duplicates: NO index or event write
 * happens (a replayed run_created must not reset index scores, re-insert the
 * run into the pending status index, or append a second creation event).
 *
 * With a start Hook (ARGV[8]) the same execution admits it: a candidate
 * refused before stays refused (KEYS[10]); a token whose holder is live or
 * retained refuses it and records that; otherwise the start Hook takes the
 * token (replacing a lapsed holder) alongside the run.
 *
 * KEYS[1] = run key
 * KEYS[2] = runs index key
 * KEYS[3] = runs by name key
 * KEYS[4] = runs by status key (pending)
 * KEYS[5] = events by run index key
 * KEYS[6] = events by correlation index key (or placeholder)
 * KEYS[7] = start hook key
 * KEYS[8] = start hook token key
 * KEYS[9] = the run's hooks index key
 * KEYS[10] = refused-candidate decision key
 * KEYS[11] = in-band fence key
 * KEYS[12] = event mirror stream key
 * KEYS[13] = expiry marker key
 * ARGV[1] = run JSON
 * ARGV[2] = run ID
 * ARGV[3] = score (timestamp, also now for the holder's state)
 * ARGV[4] = event JSON (placeholder id)
 * ARGV[5] = placeholder
 * ARGV[6] = has correlation ("1" or "0")
 * ARGV[7] = event key prefix
 * ARGV[8] = start hook JSON ('' = no start hook)
 * ARGV[9] = start hook ID
 * ARGV[10] = hook key prefix
 * ARGV[11] = run key prefix
 * ARGV[12] = hooks index key prefix
 * ARGV[13] = refused decision TTL (ms)
 * Returns: [1, '', eventId] when created, [0, runJson, ''] on replay,
 *          [3, holderRunId, ''] when the start Hook is refused
 */
const LUA_CREATE_RUN_WITH_EVENT = `${LUA_APPEND_EVENT_FN}${LUA_HOOK_OWNER_STATE_FN}
  local existing = redis.call('GET', KEYS[1])
  if existing then
    return {0, existing, ''}
  end
  if ARGV[8] ~= '' then
    local refusedBy = redis.call('GET', KEYS[10])
    if refusedBy then
      return {3, refusedBy, ''}
    end
    local holder = redis.call('GET', KEYS[8])
    local holderJson = holder and redis.call('GET', ARGV[10] .. holder)
    if holderJson then
      local holderRunId = cjson.decode(holderJson)['runId']
      local state = hookOwnerState(holderJson, redis.call('GET', ARGV[11] .. holderRunId), ARGV[3])
      if state ~= 'free' then
        redis.call('SET', KEYS[10], holderRunId, 'PX', ARGV[13])
        return {3, holderRunId, ''}
      end
      redis.call('DEL', ARGV[10] .. holder)
      redis.call('ZREM', ARGV[12] .. holderRunId, holder)
    end
    redis.call('SET', KEYS[8], ARGV[9])
    redis.call('SET', KEYS[7], ARGV[8])
    redis.call('ZADD', KEYS[9], tonumber(ARGV[3]), ARGV[9])
  end
  redis.call('SET', KEYS[1], ARGV[1])
  local score = tonumber(ARGV[3])
  redis.call('ZADD', KEYS[2], score, ARGV[2])
  redis.call('ZADD', KEYS[3], score, ARGV[2])
  redis.call('ZADD', KEYS[4], score, ARGV[2])
  local eventId = appendEvent(KEYS[5], ARGV[6] == '1' and KEYS[6] or '', ARGV[7], ARGV[4], ARGV[5], KEYS[1])
  return {1, '', eventId}
`;

/**
 * Atomically create a step entity with its index AND its creation event.
 * SETNX arbitrates duplicates: a replayed step_created appends nothing, and
 * the same claim is the exactly-once gate for lazy step_started creation,
 * which passes its step_started event too so the claim, the synthetic
 * step_created, and the start commit together. A run already in a terminal
 * status index refuses, closing the window after the JS validation read.
 *
 * KEYS[1] = step key
 * KEYS[2] = steps index key
 * KEYS[3] = events by run index key
 * KEYS[4] = events by correlation index key
 * KEYS[5] = run key
 * KEYS[6..8] = completed, failed, cancelled run status index keys
 * KEYS[9] = in-band fence key
 * KEYS[10] = event mirror stream key
 * KEYS[11] = expiry marker key
 * ARGV[1] = step JSON
 * ARGV[2] = step ID (correlationId)
 * ARGV[3] = score (timestamp)
 * ARGV[4] = event JSON (placeholder id)
 * ARGV[5] = placeholder
 * ARGV[6] = event key prefix
 * ARGV[7] = step_started event JSON for a lazy start ('' = none)
 * ARGV[8] = step_started placeholder
 * ARGV[9] = run ID
 * Returns: [1, '', eventId, startedEventId] when created,
 *          [0, stepJson, '', ''] on replay, [2, '', '', ''] on a terminal run
 */
const LUA_CREATE_STEP_WITH_EVENT = `${LUA_APPEND_EVENT_FN}
  for i = 6, 8 do
    if redis.call('ZSCORE', KEYS[i], ARGV[9]) then
      return {2, '', '', ''}
    end
  end
  local wasCreated = redis.call('SETNX', KEYS[1], ARGV[1])
  if wasCreated == 0 then
    return {0, redis.call('GET', KEYS[1]), '', ''}
  end
  redis.call('ZADD', KEYS[2], tonumber(ARGV[3]), ARGV[2])
  local eventId = appendEvent(KEYS[3], KEYS[4], ARGV[6], ARGV[4], ARGV[5], KEYS[5])
  local startedEventId = ''
  if ARGV[7] ~= '' then
    startedEventId = appendEvent(KEYS[3], KEYS[4], ARGV[6], ARGV[7], ARGV[8], KEYS[5])
  end
  return {1, '', eventId, startedEventId}
`;

/**
 * Atomically update an entity (step or run) via compare-and-swap, with no
 * index moves.
 *
 * KEYS[1] = entity key
 * ARGV[1] = SHA-1 of the expected current JSON
 * ARGV[2] = updated JSON
 * Returns: nil if the entity doesn't exist, 0 on CAS mismatch, 1 on success
 */
const LUA_CAS_UPDATE_ENTITY = `
  local existing = redis.call('GET', KEYS[1])
  if not existing then
    return nil
  end
  if redis.sha1hex(existing) ~= ARGV[1] then
    return 0
  end
  redis.call('SET', KEYS[1], ARGV[2])
  return 1
`;

/**
 * Atomically claim a hook token and create the hook entity, indexes, and
 * creation event, taking the token from another run when forced. The caller
 * reads the current owner first and states what it saw (ARGV[8] owning hookId
 * or '', ARGV[9] the owner's state as of ARGV[12]); if either changed the
 * script writes nothing and returns 3 so the caller re-plans. ARGV[7] mode:
 * - create: no other owner; claim the token.
 * - conflict: keep the owner; append ARGV[4], a hook_conflict, instead.
 * - replace: the owner is free; delete its hook and take the token.
 * - claim: append ARGV[10], the owner's hook_disposed{forceClaimedBy}, to the
 *   owner's log while its run is live, delete the owner's hook, re-point
 *   the token, then create ours. Deleting the owner's hook is what refuses
 *   any later hook_received for it (see the append script's guard).
 *
 * KEYS[1] = hook key
 * KEYS[2] = hooks by token key
 * KEYS[3] = hooks index key
 * KEYS[4] = events by run index key
 * KEYS[5] = events by correlation index key
 * KEYS[6] = run key
 * KEYS[7..13] = owner's hook, run, hooks index, events index, correlation
 *   index, mirror stream and expiry marker keys (placeholders when unowned)
 * KEYS[14] = in-band fence key
 * KEYS[15] = event mirror stream key
 * KEYS[16] = expiry marker key
 * ARGV[1] = hook JSON
 * ARGV[2] = hook ID (correlationId)
 * ARGV[3] = score (timestamp)
 * ARGV[4] = event JSON (placeholder id)
 * ARGV[5] = placeholder
 * ARGV[6] = event key prefix
 * ARGV[7] = mode
 * ARGV[8] = expected owning hook ID
 * ARGV[9] = expected owner state (live, retained or free)
 * ARGV[10] = owner's disposal event JSON (placeholder id)
 * ARGV[11] = owner's event key prefix
 * ARGV[12] = now (epoch ms) the owner state is judged at
 * Returns: [3, '', ''] when the owner changed,
 *          [2, owningHookId, eventId] on a recorded conflict,
 *          [0, hookJson, ''] when the hook already exists,
 *          [1, '', eventId] on success
 */
const LUA_CREATE_HOOK_WITH_EVENT = `${LUA_APPEND_EVENT_FN}${LUA_HOOK_OWNER_STATE_FN}
  local existing = redis.call('GET', KEYS[1])
  if existing then
    return {0, existing, ''}
  end
  local owner = redis.call('GET', KEYS[2])
  if (owner or '') ~= ARGV[8] then
    return {3, '', ''}
  end
  if owner and owner ~= ARGV[2] then
    local state = hookOwnerState(redis.call('GET', KEYS[7]), redis.call('GET', KEYS[8]), ARGV[12])
    if state ~= ARGV[9] then
      return {3, '', ''}
    end
    if ARGV[7] == 'conflict' then
      return {2, owner, appendEvent(KEYS[4], KEYS[5], ARGV[6], ARGV[4], ARGV[5], KEYS[6])}
    end
    if ARGV[7] ~= 'claim' and not (ARGV[7] == 'replace' and state == 'free') then
      error({err = 'hook create planned as ' .. ARGV[7] .. ' over ' .. state .. ' owner ' .. owner})
    end
    if state == 'live' then
      appendEvent(KEYS[10], KEYS[11], ARGV[11], ARGV[10], ARGV[5], KEYS[8], KEYS[12], KEYS[13])
    end
    redis.call('DEL', KEYS[7])
    redis.call('ZREM', KEYS[9], owner)
  end
  redis.call('SET', KEYS[2], ARGV[2])
  redis.call('SET', KEYS[1], ARGV[1])
  redis.call('ZADD', KEYS[3], tonumber(ARGV[3]), ARGV[2])
  local eventId = appendEvent(KEYS[4], KEYS[5], ARGV[6], ARGV[4], ARGV[5], KEYS[6])
  return {1, '', eventId}
`;

/**
 * Atomically create a wait entity with its index AND its creation event.
 * SETNX arbitrates duplicates so concurrent replays cannot append a second
 * wait_created event.
 *
 * KEYS[1] = wait key
 * KEYS[2] = waits by run index key
 * KEYS[3] = events by run index key
 * KEYS[4] = events by correlation index key
 * KEYS[5] = run key
 * KEYS[6] = in-band fence key
 * KEYS[7] = event mirror stream key
 * KEYS[8] = expiry marker key
 * ARGV[1] = wait JSON
 * ARGV[2] = wait correlation ID
 * ARGV[3] = score (timestamp)
 * ARGV[4] = event JSON (placeholder id)
 * ARGV[5] = placeholder
 * ARGV[6] = event key prefix
 * Returns: [1, '', eventId] when created, [0, waitJson, ''] on replay
 * Refuses on a terminal run here too, closing the gap after the JS check.
 */
const LUA_CREATE_WAIT_WITH_EVENT = `${LUA_APPEND_EVENT_FN}
  local runJson = redis.call('GET', KEYS[5])
  if runJson then
    local status = cjson.decode(runJson)['status']
    if status == 'completed' or status == 'failed' or status == 'cancelled' then
      error({err = 'post-terminal append rejected on ' .. KEYS[3]
        .. ': run is ' .. status})
    end
  end
  local wasCreated = redis.call('SETNX', KEYS[1], ARGV[1])
  if wasCreated == 0 then
    return {0, redis.call('GET', KEYS[1]), ''}
  end
  redis.call('ZADD', KEYS[2], tonumber(ARGV[3]), ARGV[2])
  local eventId = appendEvent(KEYS[3], KEYS[4], ARGV[6], ARGV[4], ARGV[5], KEYS[5])
  return {1, '', eventId}
`;

/**
 * Atomically complete a wait via compare-and-swap AND store its
 * wait_completed event. The CAS makes concurrent completions lose cleanly:
 * the loser re-reads, sees status 'completed', and rejects with
 * EntityConflictError instead of appending a duplicate event.
 *
 * KEYS[1] = wait key
 * KEYS[2] = events by run index key
 * KEYS[3] = events by correlation index key
 * KEYS[4] = run key
 * KEYS[5] = in-band fence key
 * KEYS[6] = event mirror stream key
 * KEYS[7] = expiry marker key
 * ARGV[1] = SHA-1 of the expected current wait JSON
 * ARGV[2] = updated wait JSON
 * ARGV[3] = event JSON (placeholder id)
 * ARGV[4] = placeholder
 * ARGV[5] = event key prefix
 * Returns: [-1, ''] if the wait doesn't exist, [0, ''] on CAS mismatch,
 *          [1, eventId] on success
 * Completions originate outside the run (timers/callbacks), so the commit
 * re-checks the run status and refuses to land behind a terminal event.
 */
const LUA_CAS_COMPLETE_WAIT_WITH_EVENT = `${LUA_APPEND_EVENT_FN}
  local runJson = redis.call('GET', KEYS[4])
  if runJson then
    local status = cjson.decode(runJson)['status']
    if status == 'completed' or status == 'failed' or status == 'cancelled' then
      error({err = 'post-terminal append rejected on ' .. KEYS[2]
        .. ': run is ' .. status})
    end
  end
  local existing = redis.call('GET', KEYS[1])
  if not existing then
    return {-1, ''}
  end
  if redis.sha1hex(existing) ~= ARGV[1] then
    return {0, ''}
  end
  redis.call('SET', KEYS[1], ARGV[2])
  local eventId = appendEvent(KEYS[2], KEYS[3], ARGV[5], ARGV[3], ARGV[4], KEYS[4])
  return {1, eventId}
`;

/**
 * A single-orchestrator run's in-band wait_completed, decided from the log:
 * the run's end deletes wait entities, yet the completion must still land.
 * The wait's correlation index says whether it was created and completed.
 *
 * KEYS[1..7] = as LUA_CAS_COMPLETE_WAIT_WITH_EVENT
 * ARGV[1] = SHA-1 of the wait JSON read, '' when there was none
 * ARGV[2] = updated wait JSON
 * ARGV[3..5] = as LUA_CAS_COMPLETE_WAIT_WITH_EVENT
 * Returns: [-1, ''] with no wait_created, [0, ''] when already completed,
 *          [2, ''] when the wait entity changed, [1, eventId] on success
 */
const LUA_COMPLETE_WAIT_FROM_LOG = `${LUA_APPEND_EVENT_FN}
  local created = false
  for _, id in ipairs(redis.call('ZRANGE', KEYS[3], 0, -1)) do
    local raw = redis.call('GET', ARGV[5] .. id)
    if raw then
      local eventType = string.match(raw, '^{"eventType":"([^"]*)"')
        or cjson.decode(raw)['eventType']
      if eventType == 'wait_completed' then return {0, ''} end
      if eventType == 'wait_created' then created = true end
    end
  end
  if not created then return {-1, ''} end
  local existing = redis.call('GET', KEYS[1])
  if (existing and redis.sha1hex(existing) or '') ~= ARGV[1] then return {2, ''} end
  if existing then redis.call('SET', KEYS[1], ARGV[2]) end
  local eventId = appendEvent(KEYS[2], KEYS[3], ARGV[5], ARGV[3], ARGV[4], KEYS[4])
  return {1, eventId}
`;

/**
 * Atomically apply an attr_set: dedup claim, run CAS, and event append in one
 * failure domain. The claim is written only in the same execution that
 * commits the merge and the event, so a crash or CAS exhaustion can never
 * leave a claim behind for an update that was not applied, while a genuine
 * duplicate (claim present) still dedups.
 *
 * KEYS[1] = run key
 * KEYS[2] = attr claim key (or placeholder)
 * KEYS[3] = events by run index key
 * KEYS[4] = events by correlation index key (or placeholder)
 * KEYS[5] = in-band fence key
 * KEYS[6] = event mirror stream key
 * KEYS[7] = expiry marker key
 * ARGV[1] = SHA-1 of the expected current run JSON
 * ARGV[2] = updated run JSON
 * ARGV[3] = event JSON (placeholder id)
 * ARGV[4] = placeholder
 * ARGV[5] = event key prefix
 * ARGV[6] = has claim ("1" or "0")
 * ARGV[7] = has correlation ("1" or "0")
 * Returns: [-2, ''] on duplicate claim, [-1, ''] if the run doesn't exist,
 *          [0, ''] on CAS mismatch, [1, eventId] on success
 */
const LUA_ATTR_SET_WITH_EVENT = `${LUA_APPEND_EVENT_FN}
  if ARGV[6] == '1' and redis.call('EXISTS', KEYS[2]) == 1 then
    return {-2, ''}
  end
  local existing = redis.call('GET', KEYS[1])
  if not existing then
    return {-1, ''}
  end
  if redis.sha1hex(existing) ~= ARGV[1] then
    return {0, ''}
  end
  redis.call('SET', KEYS[1], ARGV[2])
  if ARGV[6] == '1' then
    redis.call('SET', KEYS[2], '1')
  end
  local eventId = appendEvent(KEYS[3], ARGV[7] == '1' and KEYS[4] or '', ARGV[5], ARGV[3], ARGV[4], KEYS[1])
  return {1, eventId}
`;

/**
 * Shared Lua helpers for zero retention (`$retention` = 0).
 *
 * `purgeRunData` deletes a finished run's user data in place and sets the
 * expiry marker that every later write checks. Steps and events are rebuilt
 * from an allowlist of scalar fields, so no payload survives and a purged
 * event still carries its id, type, correlation, and time. Stream entries
 * keep their ids and eof flag with empty data, so readers still see where a
 * stream ends. Resume claims go too, so a later retry meets the expired run.
 * The caller writes the purged run entity itself.
 */
const LUA_PURGE_RUN_FN = `
  local PURGED_STEP_FIELDS = {'runId', 'stepId', 'stepName', 'status', 'attempt',
    'startedAt', 'completedAt', 'createdAt', 'updatedAt', 'retryAfter', 'specVersion'}
  local PURGED_EVENT_FIELDS = {'eventId', 'eventType', 'correlationId', 'runId',
    'createdAt', 'specVersion', 'resumeId'}
  local function keepFields(json, fields)
    local source = cjson.decode(json)
    local kept = {}
    for _, field in ipairs(fields) do
      local value = source[field]
      if value ~= nil and value ~= cjson.null then
        kept[field] = value
      end
    end
    return cjson.encode(kept)
  end
  local function purgeRunData(markerKey, stepsIdx, stepKeyPrefix, eventsIdx, eventKeyPrefix,
      streamsByRun, streamKeyPrefix, mirrorKey, resumesKey)
    redis.call('SET', markerKey, '1')
    redis.call('DEL', resumesKey)
    for _, stepId in ipairs(redis.call('ZRANGE', stepsIdx, 0, -1)) do
      local key = stepKeyPrefix .. stepId
      local raw = redis.call('GET', key)
      if raw then
        redis.call('SET', key, keepFields(raw, PURGED_STEP_FIELDS))
      end
    end
    for _, eventId in ipairs(redis.call('ZRANGE', eventsIdx, 0, -1)) do
      local key = eventKeyPrefix .. eventId
      local raw = redis.call('GET', key)
      if raw then
        redis.call('SET', key, keepFields(raw, PURGED_EVENT_FIELDS))
      end
    end
    for _, name in ipairs(redis.call('SMEMBERS', streamsByRun)) do
      local key = streamKeyPrefix .. name
      local entries = redis.call('XRANGE', key, '-', '+')
      if #entries > 0 then
        redis.call('DEL', key)
        for _, entry in ipairs(entries) do
          local fields = entry[2]
          local eof = 'false'
          for i = 1, #fields, 2 do
            if fields[i] == 'eof' then
              eof = fields[i + 1]
            end
          end
          redis.call('XADD', key, entry[1], 'data', '', 'eof', eof)
        end
      end
    end
    redis.call('DEL', mirrorKey)
  end
`;

/**
 * Release a finished run's hooks (keeping, until it lapses, a hook whose
 * retention runs past nowMs), its waits and its snapshot.
 */
const LUA_RELEASE_RUN_FN = `
  local function releaseRun(hooksIdx, waitsIdx, snapshotKey, hookPrefix, tokenPrefix, waitPrefix,
      nowMs)
    local keptUntil = 0
    for _, hookId in ipairs(redis.call('ZRANGE', hooksIdx, 0, -1)) do
      local hookKey = hookPrefix .. hookId
      local raw = redis.call('GET', hookKey)
      local hook = raw and cjson.decode(raw) or {}
      local tokenKey = type(hook['token']) == 'string' and tokenPrefix .. hook['token'] or nil
      local owns = tokenKey and redis.call('GET', tokenKey) == hookId
      local retainUntil = tonumber(hook['retainUntilMs'])
      if retainUntil and retainUntil > tonumber(nowMs) then
        -- Retained: readable, refusing deliveries, holding its token.
        redis.call('PEXPIREAT', hookKey, retainUntil)
        if owns then
          redis.call('PEXPIREAT', tokenKey, retainUntil)
        end
        keptUntil = math.max(keptUntil, retainUntil)
      else
        if owns then
          redis.call('DEL', tokenKey)
        end
        redis.call('DEL', hookKey)
        redis.call('ZREM', hooksIdx, hookId)
      end
    end
    if keptUntil > 0 then
      redis.call('PEXPIREAT', hooksIdx, keptUntil)
    else
      redis.call('DEL', hooksIdx)
    end
    for _, correlationId in ipairs(redis.call('ZRANGE', waitsIdx, 0, -1)) do
      redis.call('DEL', waitPrefix .. correlationId)
    end
    redis.call('DEL', waitsIdx)
    redis.call('DEL', snapshotKey)
  end
`;

/**
 * Atomically transition a run (CAS + status index move) AND append its
 * event. Terminal transitions also release the run's hooks (but keep a hook
 * whose retention runs past ARGV[4], expiring then) and waits, and
 * with zero retention purge its user data, all in the same execution: no
 * reader can see the terminal event without the cleanup, and no late write
 * can land between the terminal commit and the purge.
 *
 * KEYS[1] = run key
 * KEYS[2] = old status index key
 * KEYS[3] = new status index key
 * KEYS[4] = events by run index key
 * KEYS[5] = hooks by run index key
 * KEYS[6] = waits by run index key
 * KEYS[7] = run expiry marker key
 * KEYS[8] = steps by run index key
 * KEYS[9] = streams by run set key
 * KEYS[10] = snapshot key
 * KEYS[11] = resume claims hash
 * KEYS[12] = in-band fence key
 * KEYS[13] = event mirror stream key
 * KEYS[14] = expiry marker key
 * ARGV[1] = SHA-1 of the expected current run JSON
 * ARGV[2] = updated run JSON
 * ARGV[3] = run ID
 * ARGV[4] = status index score
 * ARGV[5] = event JSON (placeholder id; '' = record no event)
 * ARGV[6] = placeholder
 * ARGV[7] = event key prefix
 * ARGV[8] = release hooks, waits and the snapshot ("1" or "0")
 * ARGV[9] = purged run JSON ('' = keep the data)
 * ARGV[10] = hook key prefix
 * ARGV[11] = hook token key prefix
 * ARGV[12] = wait key prefix (run-scoped)
 * ARGV[13] = step key prefix (run-scoped)
 * ARGV[14] = stream key prefix
 * Returns: [-1, ''] if the run doesn't exist, [0, ''] on CAS mismatch,
 *          [1, eventId] on success
 */
const LUA_RUN_TRANSITION_WITH_EVENT = `${LUA_APPEND_EVENT_FN}${LUA_PURGE_RUN_FN}${LUA_RELEASE_RUN_FN}
  local existing = redis.call('GET', KEYS[1])
  if not existing then
    return {-1, ''}
  end
  if redis.sha1hex(existing) ~= ARGV[1] then
    return {0, ''}
  end
  redis.call('SET', KEYS[1], ARGV[2])
  redis.call('ZREM', KEYS[2], ARGV[3])
  redis.call('ZADD', KEYS[3], tonumber(ARGV[4]), ARGV[3])
  local eventId = ''
  if ARGV[5] ~= '' then
    eventId = appendEvent(KEYS[4], '', ARGV[7], ARGV[5], ARGV[6], KEYS[1])
  end
  if ARGV[8] == '1' then
    releaseRun(KEYS[5], KEYS[6], KEYS[10], ARGV[10], ARGV[11], ARGV[12], ARGV[4])
  end
  if ARGV[9] ~= '' then
    redis.call('SET', KEYS[1], ARGV[9])
    purgeRunData(KEYS[7], KEYS[8], ARGV[13], KEYS[4], ARGV[7], KEYS[9], ARGV[14], KEYS[#KEYS - 1],
      KEYS[11])
  end
  return {1, eventId}
`;

/**
 * Atomically transition a step (CAS) AND append its event. A run whose data
 * was purged stores the caller's scrubbed variants instead, so a step that
 * finishes after its run cannot write user data back. With the refuse flag,
 * a run already in a terminal status index refuses the write.
 *
 * KEYS[1] = step key
 * KEYS[2] = events by run index key
 * KEYS[3] = events by correlation index key
 * KEYS[4] = run key
 * KEYS[5] = run expiry marker key
 * KEYS[6..8] = completed, failed, cancelled run status index keys
 * KEYS[9] = in-band fence key
 * KEYS[10] = event mirror stream key
 * KEYS[11] = expiry marker key
 * ARGV[1] = SHA-1 of the expected current step JSON
 * ARGV[2] = updated step JSON
 * ARGV[3] = updated step JSON without user data
 * ARGV[4] = event JSON (placeholder id)
 * ARGV[5] = event JSON without user data (placeholder id)
 * ARGV[6] = placeholder
 * ARGV[7] = event key prefix
 * ARGV[8] = run ID
 * ARGV[9] = refuse when the run is terminal ("1" or "0")
 * Returns: [-2, ''] when refused on a terminal run, [-1, ''] if the step
 *          doesn't exist, [0, ''] on CAS mismatch, [1, eventId] on success,
 *          [2, eventId] when the scrubbed variants were stored
 */
const LUA_STEP_TRANSITION_WITH_EVENT = `${LUA_APPEND_EVENT_FN}
  if ARGV[9] == '1' then
    for i = 6, 8 do
      if redis.call('ZSCORE', KEYS[i], ARGV[8]) then
        return {-2, ''}
      end
    end
  end
  local existing = redis.call('GET', KEYS[1])
  if not existing then
    return {-1, ''}
  end
  if redis.sha1hex(existing) ~= ARGV[1] then
    return {0, ''}
  end
  local expired = redis.call('EXISTS', KEYS[5]) == 1
  redis.call('SET', KEYS[1], expired and ARGV[3] or ARGV[2])
  local eventId = appendEvent(KEYS[2], KEYS[3], ARGV[7], expired and ARGV[5] or ARGV[4], ARGV[6], KEYS[4])
  return {expired and 2 or 1, eventId}
`;

/**
 * Delete a finished run's user data on demand (`runs.deleteDataMany`). The
 * CAS pins the run the caller checked for a terminal status.
 *
 * KEYS[1] = run key
 * KEYS[2] = run expiry marker key
 * KEYS[3] = steps by run index key
 * KEYS[4] = events by run index key
 * KEYS[5] = streams by run set key
 * KEYS[6] = event mirror stream key
 * KEYS[7] = resume claims hash
 * ARGV[1] = SHA-1 of the expected current run JSON
 * ARGV[2] = purged run JSON
 * ARGV[3] = step key prefix (run-scoped)
 * ARGV[4] = event key prefix
 * ARGV[5] = stream key prefix
 * Returns: -1 if the run doesn't exist, 0 on CAS mismatch, 1 on success
 */
const LUA_PURGE_RUN = `${LUA_PURGE_RUN_FN}
  local existing = redis.call('GET', KEYS[1])
  if not existing then
    return -1
  end
  if redis.sha1hex(existing) ~= ARGV[1] then
    return 0
  end
  redis.call('SET', KEYS[1], ARGV[2])
  purgeRunData(KEYS[2], KEYS[3], ARGV[3], KEYS[4], ARGV[4], KEYS[5], ARGV[5], KEYS[6], KEYS[7])
  return 1
`;

/**
 * Store a run's snapshot envelope unless the run has ended; the terminal
 * transition deletes the snapshot in its own script, so none outlives it.
 *
 * KEYS[1] = run key
 * KEYS[2..4] = completed, failed, cancelled run status index keys
 * KEYS[5] = snapshot key
 * ARGV[1] = run ID
 * ARGV[2] = envelope bytes
 * Returns: -1 if the run doesn't exist, 0 if it has ended, 1 when stored
 */
const LUA_SAVE_SNAPSHOT = `
  if redis.call('EXISTS', KEYS[1]) == 0 then
    return -1
  end
  for i = 2, 4 do
    if redis.call('ZSCORE', KEYS[i], ARGV[1]) then
      return 0
    end
  end
  redis.call('SET', KEYS[5], ARGV[2])
  return 1
`;

/**
 * Resolve a pagination cursor to its rank in the index. A cursor that no
 * longer resolves (bogus input, or the entity was deleted while paginating)
 * fails loudly instead of silently skipping the first item of the index.
 */
async function resolveCursorRank(
  redis: Redis,
  indexKey: string,
  cursor: string,
  direction: 'asc' | 'desc',
): Promise<number> {
  const rank =
    direction === 'desc'
      ? await redis.zrevrank(indexKey, cursor)
      : await redis.zrank(indexKey, cursor);
  if (rank === null) {
    throw new WorkflowWorldError(`Invalid pagination cursor "${cursor}"`, { status: 400 });
  }
  return rank + 1;
}

// ============================================================
// Script registration (EVALSHA)
// ============================================================

/** Registered via `defineCommand` so ioredis dispatches with `EVALSHA` rather
 * than shipping the script body on every call. */
/**
 * Commit a planned event batch in one execution: every guard the plan was
 * decided under is checked before anything is written, so the block lands at
 * consecutive slots with no other writer in between, or not at all.
 *
 * KEYS[1] = events by run index key
 * KEYS[2] = run key
 * KEYS[3] = hooks by run index key
 * KEYS[4] = waits by run index key
 * KEYS[5] = steps by run index key
 * KEYS[6] = streams by run set key
 * KEYS[7] = snapshot key
 * KEYS[8] = resume claims hash
 * KEYS[9] = in-band fence key
 * KEYS[10] = event mirror stream key
 * KEYS[11] = expiry marker key
 * ARGV[1] = plan JSON: {guards: [kind, key, expected][], ops: op[]}. A 'get'
 *   guard expects the SHA-1 of the key's value ('' = absent), a 'top' guard
 *   the latest member of a correlation index ('' = empty).
 * ARGV[2] = event key prefix
 * ARGV[3] = now (ms), for hook retention
 * ARGV[4..8] = hook, hook token, wait, step and stream key prefixes
 * ARGV[9..] = payloads the ops name by ARGV index; the last ARGV is the fence
 * Ops (ARGV indexes as numbers, 0 = none):
 *   {'append', corrKey|'', event, scrubbedEvent, placeholder}
 *   {'set', key, value, scrubbedValue}
 *   {'zadd', key, score, member} / {'zrem', key, member}
 *   {'tat', key, value, expireAtMs}
 *   {'release'} / {'purge', purgedRun}
 * The scrubbed variants are stored once the run's data was purged.
 * Returns: [0, key] when a guard failed (nothing written), else
 *          [1, eventId, scrubbed (0|1), ...] per append
 */
const LUA_APPLY_BATCH = `${LUA_APPEND_EVENT_FN}${LUA_PURGE_RUN_FN}${LUA_RELEASE_RUN_FN}
  local plan = cjson.decode(ARGV[1])
  for _, guard in ipairs(plan.guards) do
    local have
    if guard[1] == 'top' then
      have = redis.call('ZREVRANGE', guard[2], 0, 0)[1] or ''
    else
      local raw = redis.call('GET', guard[2])
      have = raw and redis.sha1hex(raw) or ''
    end
    if have ~= guard[3] then
      return {0, guard[2]}
    end
  end
  local function pick(full, scrubbed)
    if scrubbed > 0 and redis.call('EXISTS', KEYS[11]) == 1 then
      return ARGV[scrubbed], 1
    end
    return ARGV[full], 0
  end
  local reply = {1}
  for _, op in ipairs(plan.ops) do
    local kind = op[1]
    if kind == 'append' then
      local json, scrubbed = pick(op[3], op[4])
      reply[#reply + 1] = appendEvent(KEYS[1], op[2], ARGV[2], json, op[5], KEYS[2])
      reply[#reply + 1] = scrubbed
    elseif kind == 'set' then
      redis.call('SET', op[2], (pick(op[3], op[4])))
    elseif kind == 'zadd' then
      redis.call('ZADD', op[2], op[3], op[4])
    elseif kind == 'zrem' then
      redis.call('ZREM', op[2], op[3])
    elseif kind == 'tat' then
      redis.call('SET', op[2], op[3])
      redis.call('PEXPIREAT', op[2], op[4])
    elseif kind == 'release' then
      releaseRun(KEYS[3], KEYS[4], KEYS[7], ARGV[4], ARGV[5], ARGV[6], ARGV[3])
    elseif kind == 'purge' then
      redis.call('SET', KEYS[2], ARGV[op[2]])
      purgeRunData(KEYS[11], KEYS[5], ARGV[7], KEYS[1], ARGV[2], KEYS[6], ARGV[8], KEYS[10],
        KEYS[8])
    else
      error({err = 'unknown batch op ' .. tostring(kind)})
    end
  end
  return reply
`;

const SCRIPTS = {
  wfAppendEvent: { numberOfKeys: 8, lua: LUA_APPEND_EVENT },
  wfCreateRunWithEvent: { numberOfKeys: 13, lua: LUA_CREATE_RUN_WITH_EVENT },
  wfCreateStepWithEvent: { numberOfKeys: 11, lua: LUA_CREATE_STEP_WITH_EVENT },
  wfCasUpdateEntity: { numberOfKeys: 1, lua: LUA_CAS_UPDATE_ENTITY },
  wfCreateHookWithEvent: { numberOfKeys: 16, lua: LUA_CREATE_HOOK_WITH_EVENT },
  wfCreateWaitWithEvent: { numberOfKeys: 8, lua: LUA_CREATE_WAIT_WITH_EVENT },
  wfCasCompleteWaitWithEvent: { numberOfKeys: 7, lua: LUA_CAS_COMPLETE_WAIT_WITH_EVENT },
  wfCompleteWaitFromLog: { numberOfKeys: 7, lua: LUA_COMPLETE_WAIT_FROM_LOG },
  wfAttrSetWithEvent: { numberOfKeys: 7, lua: LUA_ATTR_SET_WITH_EVENT },
  wfRunTransitionWithEvent: { numberOfKeys: 14, lua: LUA_RUN_TRANSITION_WITH_EVENT },
  wfStepTransitionWithEvent: { numberOfKeys: 11, lua: LUA_STEP_TRANSITION_WITH_EVENT },
  wfPurgeRun: { numberOfKeys: 7, lua: LUA_PURGE_RUN },
  wfSaveSnapshot: { numberOfKeys: 5, lua: LUA_SAVE_SNAPSHOT },
  wfRateEvent: { numberOfKeys: 7, lua: LUA_RATE_EVENT },
  wfApplyBatch: { numberOfKeys: 11, lua: LUA_APPLY_BATCH },
} as const;

type ScriptName = keyof typeof SCRIPTS;
type ScriptFn = (...args: (string | Buffer)[]) => Promise<unknown>;
type RedisWithScripts = Redis & Record<ScriptName, ScriptFn>;

/** Clients that already have the scripts attached; every storage factory calls
 * this with the same shared connection, so it must be idempotent. */
const scriptedClients = new WeakSet<Redis>();

function withScripts(redis: Redis): RedisWithScripts {
  if (!scriptedClients.has(redis)) {
    for (const [name, def] of Object.entries(SCRIPTS)) {
      redis.defineCommand(name, { numberOfKeys: def.numberOfKeys, lua: def.lua });
    }
    scriptedClients.add(redis);
  }
  return redis as RedisWithScripts;
}

/** Placeholder factory for the event id substituted inside the Lua scripts.
 * The ULID makes the token unique per call, so it cannot collide with
 * payload bytes; the characters are alphanumeric, so it is inert as a Lua
 * gsub pattern. */
const placeholderUlid = monotonicFactory();
function eventIdPlaceholder(): string {
  return `EVNTIDPLACEHOLDER${placeholderUlid()}`;
}

/**
 * Create storage for workflow runs using Redis strings and sorted sets
 */
export function createRunsStorage(config: RedisStorageConfig): Storage['runs'] {
  const { redis, keyPrefix } = config;
  const scripts = withScripts(redis);

  const runKey = (id: string) => `${keyPrefix}run:${id}`;
  const runsIndexKey = () => `${keyPrefix}runs:index`;
  const runsByNameKey = (name: string) => `${keyPrefix}runs:by_name:${name}`;
  const runsByStatusKey = (status: string) => `${keyPrefix}runs:by_status:${status}`;

  // Helper: Select appropriate index key based on filters. With a name, the
  // name index is read and statuses are filtered in memory.
  function selectIndexKey(params: ListWorkflowRunsParams | undefined, statuses?: string[]): string {
    if (params?.workflowName) {
      return runsByNameKey(params.workflowName);
    }
    if (statuses?.length === 1) {
      return runsByStatusKey(statuses[0]);
    }
    return runsIndexKey();
  }

  // Helper: Fetch and parse runs from pipeline results
  function parseRunsFromPipeline(
    results: [error: Error | null, result: unknown][] | null,
    params: ListWorkflowRunsParams | undefined,
    statuses: string[] | undefined,
  ): (WorkflowRun | WorkflowRunWithoutData)[] {
    const runs: (WorkflowRun | WorkflowRunWithoutData)[] = [];

    for (const result of results ?? []) {
      if (!result?.[1]) {
        continue;
      }

      const run: WorkflowRun = parseWithUint8Array<WorkflowRun>(result[1] as string);

      // Apply filters
      const statusMatches = !statuses || statuses.includes(run.status);
      const nameMatches = !params?.workflowName || run.workflowName === params.workflowName;

      if (statusMatches && nameMatches) {
        const resolveData = params?.resolveData ?? 'all';
        const parsed = WorkflowRunSchema.parse(compact(run));
        runs.push(filterRunData(parsed, resolveData));
      }
    }

    return runs;
  }

  /**
   * Lists runs in any of several statuses by merging the status indexes, so
   * recovering active runs never scans the finished ones. Each status index
   * scores a run by its last status change, so the merge orders by that
   * time, newest first, the same order a single-status listing uses. The
   * cursor is `<score>:<runId>` because the cursor run may since have moved
   * to another index.
   */
  async function listByStatuses(
    statuses: string[],
    limit: number,
    cursor: string | undefined,
    params: ListWorkflowRunsParams | undefined,
  ) {
    let after: { score: number; runId: string } | undefined;
    if (cursor) {
      const match = /^(\d+):(.+)$/.exec(cursor);
      if (!match) {
        throw new WorkflowWorldError(`Invalid pagination cursor "${cursor}"`, { status: 400 });
      }
      after = { score: Number(match[1]), runId: match[2] };
    }

    const want = limit + 1;
    const candidates: { score: number; runId: string }[] = [];
    await Promise.all(
      statuses.map(async (status) => {
        let offset = 0;
        let taken = 0;
        while (taken < want) {
          const raw = await redis.zrevrangebyscore(
            runsByStatusKey(status),
            after ? after.score : '+inf',
            '-inf',
            'WITHSCORES',
            'LIMIT',
            offset,
            want,
          );
          for (let i = 0; i < raw.length; i += 2) {
            const runId = raw[i];
            const score = Number(raw[i + 1]);
            // Ties at the cursor's score sort by runId descending; skip
            // those at or before the cursor.
            if (after && score === after.score && runId >= after.runId) continue;
            candidates.push({ score, runId });
            taken++;
          }
          if (raw.length < want * 2) break;
          offset += want;
        }
      }),
    );
    candidates.sort((a, b) =>
      a.score !== b.score ? b.score - a.score : a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0,
    );

    const page = candidates.slice(0, limit);
    const hasMore = candidates.length > limit;
    const pipeline = redis.pipeline();
    for (const { runId } of page) {
      pipeline.get(runKey(runId));
    }
    // A run that changed status after the index read is filtered out here.
    const data =
      page.length > 0 ? parseRunsFromPipeline(await pipeline.exec(), params, statuses) : [];
    const last = page.at(-1);
    return {
      data,
      hasMore,
      cursor: hasMore && last ? `${last.score}:${last.runId}` : null,
    };
  }

  const experimentalSetAttributes: NonNullable<
    Storage['runs']['experimentalSetAttributes']
  > = async (runId, changes, options) => {
    for (let attempt = 0; attempt < MAX_ATTR_CAS_ATTEMPTS; attempt++) {
      const delay = casRetryDelay(attempt);
      if (delay > 0) {
        await sleep(delay);
      }
      const existingData = await redis.get(runKey(runId));
      if (!existingData) {
        throw new WorkflowRunNotFoundError(runId);
      }
      const existing = parseWithUint8Array<WorkflowRun>(existingData);
      // Same newer-spec refusal as the event path: a run stamped beyond this
      // world's spec must not be mutated by an older build.
      const specVersion = existing.specVersion;
      if (specVersion !== undefined && specVersion > SPEC_VERSION_RATE_LIMITS) {
        throw new RunNotSupportedError(specVersion, SPEC_VERSION_RATE_LIMITS);
      }
      const currentAttributes = existing.attributes ?? {};
      validateAttributeChanges(changes, {
        existingKeys: Object.keys(currentAttributes),
        allowReservedAttributes: options?.allowReservedAttributes === true,
      });
      const attributes = applyAttributeChanges(currentAttributes, changes);
      const updated = { ...existing, attributes, updatedAt: new Date() };
      const result = await scripts.wfCasUpdateEntity(
        runKey(runId),
        casDigest(existingData),
        stringifyWithUint8Array(updated),
      );
      if (result === null) {
        throw new WorkflowRunNotFoundError(runId);
      }
      if (result === 1) {
        return { attributes };
      }
    }
    throw new WorkflowWorldError(`Concurrent update contention on run "${runId}"`, {
      status: 500,
    });
  };

  /**
   * Delete one finished run's user data exactly as zero retention does at
   * terminal. An already deleted run is swept again (a late step write may
   * have landed) and keeps its original `expiredAt`.
   */
  async function deleteRunData(runId: string): Promise<DeleteRunDataResult> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const existingJson = await redis.get(runKey(runId));
      if (!existingJson) return { runId, outcome: 'not_found' };
      const existing = parseWithUint8Array<Record<string, unknown>>(existingJson);
      const status = existing.status;
      if (typeof status !== 'string') {
        throw new WorkflowWorldError(`Stored run "${runId}" has no status`, { status: 500 });
      }
      if (!isTerminalWorkflowRunStatus(status)) {
        return { runId, outcome: 'skipped', reason: 'run_not_terminal', status };
      }
      const previous = existing.expiredAt;
      const alreadyDeleted = typeof previous === 'string' || previous instanceof Date;
      const {
        input: _input,
        output: _output,
        error: _error,
        dynamicWorkflowCode: _code,
        ...rest
      } = existing;
      const result = await scripts.wfPurgeRun(
        runKey(runId),
        `${keyPrefix}run_expired:${runId}`,
        `${keyPrefix}steps:by_run:${runId}`,
        `${keyPrefix}events:by_run:${runId}`,
        `${keyPrefix}streams:by_run:${runId}`,
        `${keyPrefix}events:stream:${runId}`,
        `${keyPrefix}hook_resumes:${runId}`,
        casDigest(existingJson),
        stringifyWithUint8Array({ ...rest, expiredAt: alreadyDeleted ? previous : new Date() }),
        `${keyPrefix}step:${runId}:`,
        `${keyPrefix}event:${runId}:`,
        `${keyPrefix}stream:`,
      );
      if (result === -1) return { runId, outcome: 'not_found' };
      if (result === 1) return { runId, outcome: alreadyDeleted ? 'already_deleted' : 'deleted' };
      await sleep(casRetryDelay(attempt));
    }
    throw new WorkflowWorldError(`Concurrent update contention on run "${runId}"`, {
      status: 500,
    });
  }

  function parseRun(data: string, params: GetWorkflowRunParams | undefined) {
    const parsed = WorkflowRunSchema.parse(compact(parseWithUint8Array<WorkflowRun>(data)));
    return filterRunData(parsed, params?.resolveData ?? 'all');
  }

  async function getRun(id: string, params?: GetWorkflowRunParams) {
    const data = await redis.get(runKey(id));
    if (!data) throw new WorkflowRunNotFoundError(id);
    return parseRun(data, params);
  }

  /** Resolves after `ms`, on a feed wake for the run, or on abort. */
  function pause(id: string, ms: number, signal: AbortSignal | undefined) {
    return new Promise<void>((resolve) => {
      let listening: ReturnType<EventFeed['listen']> | undefined;
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        listening?.stop();
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
      // A lost or closed feed leaves only the timer; the loop re-reads either way.
      if (!config.feed || signal?.aborted) return;
      try {
        listening = config.feed.listen(`${keyPrefix}events:by_run:${id}`, {
          onMessage: done,
          onLost: () => {},
        });
        listening.ready.catch(() => {});
      } catch {
        listening = undefined;
      }
    });
  }

  async function cancelOne(
    events: Storage['events'],
    runId: string,
    cancelReason: string | undefined,
  ): Promise<BulkCancelWorkflowRunResult> {
    // events.create records a cancel on a cancelled or missing run too, so
    // classify from a read first; the transition itself re-checks atomically.
    const settled = async (): Promise<BulkCancelWorkflowRunResult | undefined> => {
      const { status } = await getRun(runId, { resolveData: 'none' });
      if (status === 'cancelled') return { runId, outcome: 'already_cancelled' };
      if (isTerminalWorkflowRunStatus(status)) return { runId, outcome: 'not_cancellable', status };
      return undefined;
    };
    try {
      const before = await settled();
      if (before) return before;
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
      return (
        (await settled()) ?? {
          runId,
          outcome: 'failed',
          code: 'run_not_cancelled',
          retryable: true,
        }
      );
    } catch (error) {
      if (WorkflowRunNotFoundError.is(error)) return { runId, outcome: 'not_found' };
      if (WorkflowWorldError.is(error) && error.status !== undefined) {
        return {
          runId,
          outcome: 'failed',
          code: error.code ?? 'cancel_failed',
          retryable: error.status >= 500 || error.status === 429,
        };
      }
      console.error(`[workflow] failed to cancel run "${runId}"`, error);
      return { runId, outcome: 'failed', code: 'cancel_failed', retryable: true };
    }
  }

  return {
    get: getRun as Storage['runs']['get'],

    getMany: (async (ids: readonly string[], params?: GetWorkflowRunParams) => {
      if (ids.length === 0) return [];
      const values = await redis.mget(ids.map(runKey));
      return values.map((data) => (data ? parseRun(data, params) : null));
    }) as NonNullable<Storage['runs']['getMany']>,

    waitForTerminalStatus: (async (id: string, params?: WaitForTerminalRunStatusParams) => {
      const deadline = Date.now() + Math.max(0, params?.timeoutMs ?? 0);
      for (;;) {
        // Listen before reading so a terminal commit between the read and
        // the pause still wakes it.
        const remaining = deadline - Date.now();
        const paused =
          remaining > 0 && !params?.signal?.aborted
            ? pause(id, Math.min(remaining, TERMINAL_WAIT_POLL_MS), params?.signal)
            : undefined;
        const run = await getRun(id, params);
        if (isTerminalWorkflowRunStatus(run.status) || !paused) return run;
        await paused;
      }
    }) as NonNullable<Storage['runs']['waitForTerminalStatus']>,

    async cancelMany(
      request: BulkCancelWorkflowRunsRequest,
    ): Promise<BulkCancelWorkflowRunsResult> {
      const { runIds, cancelReason } = BulkCancelWorkflowRunsRequestSchema.parse(request);
      const events = createEventsStorage(config);
      const results = await Promise.all(
        runIds.map((runId) => cancelOne(events, runId, cancelReason)),
      );
      const count = (outcome: BulkCancelWorkflowRunResult['outcome']) =>
        results.filter((result) => result.outcome === outcome).length;
      return {
        summary: {
          requested: runIds.length,
          cancelled: count('cancelled'),
          alreadyCancelled: count('already_cancelled'),
          notCancellable: count('not_cancellable'),
          notFound: count('not_found'),
          failed: count('failed'),
        },
        results,
      };
    },

    async deleteDataMany(request: DeleteRunsDataRequest): Promise<DeleteRunsDataResult> {
      const { runIds } = DeleteRunsDataRequestSchema.parse(request);
      const results = await Promise.all(
        runIds.map(async (runId): Promise<DeleteRunDataResult> => {
          try {
            return await deleteRunData(runId);
          } catch (cause) {
            console.error(`[workflow] failed to delete the data of run "${runId}"`, cause);
            return { runId, outcome: 'failed', code: 'internal_error', retryable: true };
          }
        }),
      );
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

    list: (async (params?: ListWorkflowRunsParams) => {
      const limit = params?.pagination?.limit ?? 20;
      const fromCursor = params?.pagination?.cursor;
      const statuses =
        params?.status === undefined
          ? undefined
          : [...new Set(Array.isArray(params.status) ? params.status : [params.status])];

      // `status: []` matches nothing, like SQL `IN ()`.
      if (statuses?.length === 0) {
        return { data: [], hasMore: false, cursor: null };
      }
      if (statuses && statuses.length > 1 && !params?.workflowName) {
        return listByStatuses(statuses, limit, fromCursor, params);
      }

      const indexKey = selectIndexKey(params, statuses);
      let start = fromCursor ? await resolveCursorRank(redis, indexKey, fromCursor, 'desc') : 0;

      // Window through the index until we have limit+1 matches or the index
      // is exhausted. A single fetch of limit+1 candidates under-fetches when
      // the in-memory status filter (used for combined workflowName+status
      // listings) rejects candidates, silently dropping matching runs.
      const runs: (WorkflowRun | WorkflowRunWithoutData)[] = [];
      const batchSize = limit + 1;
      while (runs.length <= limit) {
        const runIds = await redis.zrevrange(indexKey, start, start + batchSize - 1);
        if (runIds.length === 0) break;

        const pipeline = redis.pipeline();
        for (const runId of runIds) {
          pipeline.get(runKey(runId));
        }
        const results = await pipeline.exec();
        runs.push(...parseRunsFromPipeline(results, params, statuses));

        start += runIds.length;
        if (runIds.length < batchSize) break;
      }

      const values = runs.slice(0, limit);
      const hasMore = runs.length > limit;

      return {
        data: values,
        hasMore,
        cursor: values.at(-1)?.runId ?? null,
      };
    }) as Storage['runs']['list'],

    experimentalSetAttributes,
  };
}

/**
 * Create storage for workflow events using Redis strings and sorted sets
 */
export function createEventsStorage(config: RedisStorageConfig): Storage['events'] {
  const { redis, keyPrefix } = config;
  const scripts = withScripts(redis);
  const ulid = monotonicFactory();
  const maxEventsPerRun = resolveMaxEventsPerRun(config.maxEventsPerRun);
  const declaredSpecVersion = config.specVersion ?? mintedSpecVersion();

  // Slot ids are only unique within a run, so every event key and correlation
  // index is scoped by runId.
  const eventKey = (runId: string, eventId: string) => `${keyPrefix}event:${runId}:${eventId}`;
  const eventKeyPrefix = (runId: string) => `${keyPrefix}event:${runId}:`;
  const eventsIndexKey = (runId: string) => `${keyPrefix}events:by_run:${runId}`;
  const eventsByCorrelationKey = (runId: string, correlationId: string) =>
    `${keyPrefix}events:by_correlation:${runId}:${correlationId}`;

  // Run key helpers (needed for event-sourced entity mutations)
  const runKey = (id: string) => `${keyPrefix}run:${id}`;
  const runsIndexKey = () => `${keyPrefix}runs:index`;
  const runsByNameKey = (name: string) => `${keyPrefix}runs:by_name:${name}`;
  const runsByStatusKey = (status: string) => `${keyPrefix}runs:by_status:${status}`;
  const terminalStatusKeys = () =>
    [
      runsByStatusKey('completed'),
      runsByStatusKey('failed'),
      runsByStatusKey('cancelled'),
    ] as const;
  // Set once a run's user data is purged; every later write checks it.
  const runExpiredKey = (runId: string) => `${keyPrefix}run_expired:${runId}`;
  const streamsByRunKey = (runId: string) => `${keyPrefix}streams:by_run:${runId}`;
  const eventMirrorKey = (runId: string) => `${keyPrefix}events:stream:${runId}`;
  /** The run's in-band write count; missing means only run_created. */
  const inBandFenceKey = (runId: string) => `${keyPrefix}in_band:${runId}`;
  // resumeId -> {eventId, hookId, digest?} for each keyed hook delivery.
  const hookResumesKey = (runId: string) => `${keyPrefix}hook_resumes:${runId}`;

  // Step key helpers
  const stepKey = (runId: string, stepId: string) => `${keyPrefix}step:${runId}:${stepId}`;
  const stepsIndexKey = (runId: string) => `${keyPrefix}steps:by_run:${runId}`;

  // Hook key helpers
  const hookKey = (hookId: string) => `${keyPrefix}hook:${hookId}`;
  const hooksByTokenKey = (token: string) => `${keyPrefix}hooks:by_token:${token}`;
  const hooksIndexKey = (runId: string) => `${keyPrefix}hooks:by_run:${runId}`;
  const startHookRefusedKey = (runId: string) => `${keyPrefix}start_hook:refused:${runId}`;

  // Wait key helpers
  const waitKey = (runId: string, correlationId: string) =>
    `${keyPrefix}wait:${runId}:${correlationId}`;
  const waitsIndexKey = (runId: string) => `${keyPrefix}waits:by_run:${runId}`;

  // Dedup claim for workflow-writer attr_set events, keyed by correlationId.
  const attrClaimKey = (runId: string, correlationId: string) =>
    `${keyPrefix}attr_claim:${runId}:${correlationId}`;

  // Helper: Fetch event IDs with proper sort order
  async function fetchEventIds(
    indexKey: string,
    start: number,
    limit: number,
    sortOrder: 'asc' | 'desc',
  ): Promise<string[]> {
    const stop = start + limit;
    return sortOrder === 'desc'
      ? redis.zrevrange(indexKey, start, stop)
      : redis.zrange(indexKey, start, stop.toString());
  }

  // Helper: Raw stored events from pipeline results
  function parseEventsFromPipeline(
    results: [error: Error | null, result: unknown][] | null,
  ): Record<string, unknown>[] {
    const events: Record<string, unknown>[] = [];

    for (const result of results ?? []) {
      if (typeof result?.[1] === 'string') {
        events.push(parseWithUint8Array<Record<string, unknown>>(result[1]));
      }
    }

    return events;
  }

  /** Parse one run's stored events, tolerating purged ones. */
  async function parseRunEvents(
    runId: string,
    values: readonly Record<string, unknown>[],
  ): Promise<Event[]> {
    return parseStoredEvents(values, async () => (await redis.exists(runExpiredKey(runId))) === 1);
  }

  /** An event object as persisted (before schema validation). */
  interface StoredEventShape {
    eventType: string;
    runId: string;
    eventId: string;
    createdAt: Date;
    specVersion: number;
    correlationId?: string;
    eventData?: unknown;
    resumeId?: string;
  }

  /** A keyed hook delivery's resume identity. */
  interface ResumeClaim {
    resumeId: string;
    hookId: string;
    digest?: string;
  }

  /** The resume identity a keyed hook delivery carries, if any. */
  function resumeClaimOf(
    data: CreateEventRequest | RunCreatedEventRequest,
    params: CreateEventParams | undefined,
  ): ResumeClaim | undefined {
    if (data.eventType !== 'hook_received' || params?.resumeId === undefined) return undefined;
    return {
      resumeId: params.resumeId,
      hookId: data.correlationId,
      ...(params.resumePayloadDigest !== undefined ? { digest: params.resumePayloadDigest } : {}),
    };
  }

  function resumeClaimArgs(resume: ResumeClaim | undefined): string[] {
    return resume ? [resume.resumeId, resume.hookId, resume.digest ?? ''] : ['', '', ''];
  }

  /** The script's reply: the committed event, or the one a resume claimed. */
  async function settleAppend(
    event: Omit<StoredEventShape, 'eventId'>,
    reply: unknown,
  ): Promise<StoredEventShape | Record<string, unknown>> {
    if (!Array.isArray(reply) || typeof reply[0] !== 'string') {
      throw new WorkflowWorldError(`Unexpected append reply ${JSON.stringify(reply)}`, {
        status: 500,
      });
    }
    const [eventId, claimed] = reply;
    if (claimed !== 1) return { ...event, eventId };
    const json = await redis.get(eventKey(event.runId, eventId));
    if (!json) {
      throw new WorkflowWorldError(
        `Resume ${event.resumeId} claims event ${eventId}, which run "${event.runId}" lacks`,
        { status: 500 },
      );
    }
    return parseWithUint8Array<Record<string, unknown>>(json);
  }

  /** Map the append script's resume refusals to the SQL worlds' conflict. */
  function rethrowResumeConflict(err: unknown, resumeId: string | undefined): void {
    if (!resumeId || !(err instanceof Error) || !err.message.includes('resume claim conflict')) {
      return;
    }
    const reuse = err.message.includes('another hook')
      ? 'for a different hook'
      : 'with a different payload';
    throw new EntityConflictError(`hook_received resumeId "${resumeId}" already recorded ${reuse}`);
  }

  /** Append an event at the next free slot (allocated inside the Lua script,
   * at the commit, mirror included). Returns the event under its committed id.
   * With `rejectIfRunTerminal` the commit refuses on a terminal run, mapped
   * to EntityConflictError as a permanent rejection. With `requireKey` it
   * refuses once that key is gone, reported through `onMissing`. With
   * `resume` an earlier claim of the resume ID wins, returned as stored. */
  async function appendEventAtNextSlot(
    event: Omit<StoredEventShape, 'eventId'>,
    opts?: {
      rejectIfRunTerminal?: boolean;
      requireKey?: { key: string; onMissing: () => Promise<never> };
      dispose?: { hookKey: string; tokenKey: string; indexKey: string; hookId: string };
      resume?: ResumeClaim;
      fence?: string;
    },
  ): Promise<StoredEventShape | Record<string, unknown>> {
    const placeholder = eventIdPlaceholder();
    const payload = { ...event, eventId: placeholder };
    let reply: unknown;
    try {
      reply = await scripts.wfAppendEvent(
        eventsIndexKey(event.runId),
        event.correlationId
          ? eventsByCorrelationKey(event.runId, event.correlationId)
          : '__unused__',
        runKey(event.runId),
        opts?.requireKey?.key ?? opts?.dispose?.hookKey ?? '__unused__',
        hookResumesKey(event.runId),
        inBandFenceKey(event.runId),
        eventMirrorKey(event.runId),
        runExpiredKey(event.runId),
        eventKeyPrefix(event.runId),
        stringifyWithUint8Array(payload),
        placeholder,
        event.correlationId ? '1' : '0',
        '',
        '',
        opts?.rejectIfRunTerminal ? '1' : '0',
        opts?.requireKey ? '1' : '0',
        opts?.dispose?.tokenKey ?? '',
        opts?.dispose?.indexKey ?? '',
        opts?.dispose?.hookId ?? '',
        ...resumeClaimArgs(opts?.resume),
        opts?.fence ?? '',
      );
    } catch (err) {
      rethrowResumeConflict(err, opts?.resume?.resumeId);
      if (
        opts?.requireKey &&
        err instanceof Error &&
        err.message.includes('guarded entity missing')
      ) {
        return opts.requireKey.onMissing();
      }
      if (err instanceof Error && err.message.includes('post-terminal append rejected')) {
        throw new EntityConflictError(
          `Cannot append ${event.eventType} to run "${event.runId}" in a terminal state`,
        );
      }
      throw err;
    }
    return settleAppend(event, reply);
  }

  /** The token's current owner and what the create should do about it, or
   * undefined when the owner moved between reads (the caller re-plans). */
  /** A start Hook request, checked and shaped for the run-create script. */
  interface StartHookAdmission {
    token: string;
    hookId: string;
    /** What run.startHook and the stored run_created carry. */
    echo: { token: string; hookId: string; tokenRetentionUntil?: Date };
    hookJson: string;
  }

  function prepareStartHook(
    runId: string,
    request: unknown,
    specVersion: number,
    now: Date,
  ): StartHookAdmission {
    const parsed = StartHookSchema.safeParse(request);
    const hookId = startHookId(runId);
    if (
      !parsed.success ||
      !parsed.data.token ||
      (parsed.data.hookId !== undefined && parsed.data.hookId !== hookId) ||
      (parsed.data.tokenRetentionUntil?.getTime() ?? 0) > now.getTime() + HOOK_RETENTION_LIMIT_MS
    ) {
      throw startHookRejected('Invalid start Hook or retention beyond the limit', 'invalid');
    }
    const { token, tokenRetentionUntil, metadata } = parsed.data;
    const retention = tokenRetentionUntil ? { tokenRetentionUntil } : {};
    const hook: Hook = {
      runId,
      hookId,
      token,
      ownerId: '',
      projectId: '',
      environment: '',
      metadata,
      isWebhook: false,
      specVersion,
      createdAt: now,
      ...retention,
    };
    return {
      token,
      hookId,
      echo: { token, hookId, ...retention },
      hookJson: stringifyWithUint8Array(storedHook(hook)),
    };
  }

  /** KEYS and the start Hook ARGV tail of the run-create script. */
  function runCreationKeys(
    runId: string,
    workflowName: string,
    correlationId: string | undefined,
    admission: StartHookAdmission | undefined,
  ): string[] {
    return [
      runKey(runId),
      runsIndexKey(),
      runsByNameKey(workflowName),
      runsByStatusKey('pending'),
      eventsIndexKey(runId),
      correlationId ? eventsByCorrelationKey(runId, correlationId) : '__unused__',
      admission ? hookKey(admission.hookId) : '__unused__',
      admission ? hooksByTokenKey(admission.token) : '__unused__',
      admission ? hooksIndexKey(runId) : '__unused__',
      admission ? startHookRefusedKey(runId) : '__unused__',
      inBandFenceKey(runId),
      eventMirrorKey(runId),
      runExpiredKey(runId),
    ];
  }
  function startHookArgs(admission: StartHookAdmission | undefined): string[] {
    return admission
      ? [
          admission.hookJson,
          admission.hookId,
          hookKey(''),
          runKey(''),
          hooksIndexKey(''),
          String(START_HOOK_DECISION_TTL_MS),
        ]
      : ['', '', '', '', '', ''];
  }

  async function planHookCreate(
    token: string,
    hookId: string,
    force: boolean | undefined,
    nowMs: number,
  ): Promise<HookCreatePlan | undefined> {
    const ownerHookId = await redis.get(hooksByTokenKey(token));
    if (!ownerHookId || ownerHookId === hookId) {
      return { mode: 'create', expectedHookId: ownerHookId ?? '', refused: false };
    }
    const ownerJson = await redis.get(hookKey(ownerHookId));
    if (!ownerJson) return undefined;
    const ownerHook = parseWithUint8Array<StoredHook>(ownerJson);
    const runJson = await redis.get(runKey(ownerHook.runId));
    const run = runJson ? parseWithUint8Array<WorkflowRun>(runJson) : undefined;
    const state = ownerState(ownerHook, run, nowMs);
    const refused =
      force === true &&
      state === 'live' &&
      (run?.specVersion ?? 0) < SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM;
    const mode =
      force === true ? (refused ? 'conflict' : 'claim') : state === 'free' ? 'replace' : 'conflict';
    return {
      mode,
      expectedHookId: ownerHookId,
      owner: { hookId: ownerHookId, runId: ownerHook.runId, run, state },
      refused,
    };
  }

  /** Refuse a delivery to a hook that no longer exists. A hook taken by a
   * force claim answers with its successor so the caller can follow it. */
  async function missingHook(runId: string, hookId: string): Promise<never> {
    const [lastId] = await redis.zrevrange(eventsByCorrelationKey(runId, hookId), 0, 0);
    const lastJson = lastId ? await redis.get(eventKey(runId, lastId)) : null;
    const last = lastJson ? parseWithUint8Array<Partial<Event>>(lastJson) : undefined;
    if (last?.eventType === 'hook_disposed' && last.eventData?.forceClaimedBy) {
      const { forceClaimedBy, token } = last.eventData;
      const successorId = token ? await redis.get(hooksByTokenKey(token)) : null;
      const successorJson = successorId ? await redis.get(hookKey(successorId)) : null;
      const successor = successorJson ? parseWithUint8Array<Hook>(successorJson) : undefined;
      throw new HookForceClaimedError(
        token ?? '',
        successor?.runId ?? forceClaimedBy.runId,
        successor?.hookId ?? forceClaimedBy.hookId,
      );
    }
    throw new HookNotFoundError(hookId);
  }

  /** Append a legacy (`wevt_` ULID) event with a time-based score. Only
   * pre-slot runs (specVersion < SPEC_VERSION_SUPPORTS_SLOT_IDENTITY) take
   * this path. */
  async function appendLegacyEvent(
    event: StoredEventShape,
    resume?: ResumeClaim,
  ): Promise<StoredEventShape | Record<string, unknown>> {
    let reply: unknown;
    try {
      reply = await scripts.wfAppendEvent(
        eventsIndexKey(event.runId),
        event.correlationId
          ? eventsByCorrelationKey(event.runId, event.correlationId)
          : '__unused__',
        runKey(event.runId),
        '__unused__',
        hookResumesKey(event.runId),
        inBandFenceKey(event.runId),
        eventMirrorKey(event.runId),
        runExpiredKey(event.runId),
        eventKeyPrefix(event.runId),
        stringifyWithUint8Array(event),
        event.eventId,
        event.correlationId ? '1' : '0',
        event.eventId,
        eventIdTime(event.eventId).toString(),
        '0',
        '0',
        '',
        '',
        '',
        ...resumeClaimArgs(resume),
        '',
      );
    } catch (err) {
      rethrowResumeConflict(err, resume?.resumeId);
      throw err;
    }
    return settleAppend(event, reply);
  }

  /** The run with its user data removed, as zero retention leaves it. */
  function purgedRun(run: Record<string, unknown>, expiredAt: Date): Record<string, unknown> {
    const {
      input: _input,
      output: _output,
      error: _error,
      dynamicWorkflowCode: _code,
      ...rest
    } = run;
    return { ...rest, expiredAt };
  }

  /** Whether a finishing run asked for its user data to be deleted. An
   * unsupported value keeps the data and says so (upstream parity). */
  function purgesOnFinish(runId: string, attributes: Record<string, string> | undefined): boolean {
    const retention = readRunRetention(attributes);
    if (retention.unsupported) {
      console.warn(
        `[workflow] run "${runId}" requested retention "${retention.raw}", ` +
          (retention.wellFormed
            ? 'a duration this World cannot scale yet (only "0" is implemented)'
            : 'which this World does not recognize') +
          '; keeping the data.',
      );
    }
    return retention.mode === 'none';
  }

  /**
   * Commit a run transition and its event in one script. Terminal
   * transitions also release hooks and waits and, with zero retention, purge
   * the run's user data in the same execution. Returns null on a CAS
   * mismatch so the caller re-reads.
   */
  async function commitRunTransition(args: {
    runId: string;
    existingJson: string;
    updatedRun: Record<string, unknown>;
    oldStatus: string;
    newStatus: string;
    now: Date;
    /** Undefined records no event: a pre-slot run's ULID log takes none. */
    event: Omit<StoredEventShape, 'eventId'> | undefined;
    purged?: Record<string, unknown>;
    fence?: string;
  }): Promise<StoredEventShape | null | undefined> {
    const { runId, now } = args;
    const placeholder = eventIdPlaceholder();
    const terminal = isTerminalWorkflowRunStatus(args.newStatus);
    const result = (await scripts.wfRunTransitionWithEvent(
      runKey(runId),
      runsByStatusKey(args.oldStatus),
      runsByStatusKey(args.newStatus),
      eventsIndexKey(runId),
      hooksIndexKey(runId),
      waitsIndexKey(runId),
      runExpiredKey(runId),
      stepsIndexKey(runId),
      streamsByRunKey(runId),
      `${keyPrefix}snapshot:${runId}`,
      hookResumesKey(runId),
      inBandFenceKey(runId),
      eventMirrorKey(runId),
      runExpiredKey(runId),
      casDigest(args.existingJson),
      stringifyWithUint8Array(args.updatedRun),
      runId,
      now.getTime().toString(),
      args.event ? stringifyWithUint8Array({ ...args.event, eventId: placeholder }) : '',
      placeholder,
      eventKeyPrefix(runId),
      terminal ? '1' : '0',
      args.purged ? stringifyWithUint8Array(args.purged) : '',
      hookKey(''),
      hooksByTokenKey(''),
      waitKey(runId, ''),
      stepKey(runId, ''),
      `${keyPrefix}stream:`,
      args.fence ?? '',
    )) as [number, string];
    if (result[0] === -1) {
      throw new WorkflowRunNotFoundError(runId);
    }
    if (result[0] === 0) {
      return null;
    }
    if (!args.event) return undefined;
    const stored = { ...args.event, eventId: result[1] };
    return stored;
  }

  /**
   * Apply a terminal run transition (completed/failed/cancelled) and its
   * event atomically, with CAS semantics: concurrent terminal events cannot
   * overwrite each other, and the status indexes stay consistent.
   * Returns the updated run (before any zero-retention purge, as upstream
   * does) and the committed event. With no event committed (cancelled-on-cancelled, or
   * no run entity) the caller appends it.
   */
  async function applyTerminalRunTransition(
    runId: string,
    eventType: 'run_completed' | 'run_failed' | 'run_cancelled',
    newStatus: 'completed' | 'failed' | 'cancelled',
    now: Date,
    event: Omit<StoredEventShape, 'eventId'>,
    fence: string,
    mutate: () => Record<string, unknown>,
  ): Promise<{ run?: WorkflowRun; event?: StoredEventShape }> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const existingData = await redis.get(runKey(runId));
      // No run entity: the caller still logs the event (upstream parity).
      if (!existingData) return {};
      const existing = parseWithUint8Array<WorkflowRun>(existingData);

      if (isTerminalWorkflowRunStatus(existing.status)) {
        if (eventType === 'run_cancelled' && existing.status === 'cancelled') {
          // Idempotent: cancelling an already-cancelled run returns the
          // current state (the caller still records the event).
          return { run: WorkflowRunSchema.parse(compact(existing)) };
        }
        throw new EntityConflictError(
          `Cannot transition run from terminal state "${existing.status}"`,
        );
      }

      const updatedRun = {
        ...existing,
        ...mutate(),
        status: newStatus,
        completedAt: now,
        updatedAt: now,
      };
      const committed = await commitRunTransition({
        runId,
        existingJson: existingData,
        updatedRun,
        oldStatus: existing.status,
        newStatus,
        now,
        event,
        fence,
        purged: purgesOnFinish(runId, existing.attributes) ? purgedRun(updatedRun, now) : undefined,
      });
      if (committed) {
        return { run: WorkflowRunSchema.parse(compact(updatedRun)), event: committed };
      }
    }
    throw new WorkflowWorldError(`Concurrent update contention on run "${runId}"`, {
      status: 500,
    });
  }

  /**
   * Apply a step transition and its event atomically, with CAS semantics.
   * `build` may throw (e.g. TooEarlyError for retryAfter gating); a fresh
   * terminal state on any iteration rejects with EntityConflictError so
   * replays and concurrent transitions cannot resurrect or overwrite a
   * finished step. On a run whose data was purged the script stores the
   * step and event without user data, and that is what is returned.
   */
  async function applyStepUpdate(
    runId: string,
    stepId: string,
    now: Date,
    event: Omit<StoredEventShape, 'eventId'>,
    opts: { refuseIfRunTerminal: boolean; fence: string },
    build: (existing: Step) => Record<string, unknown>,
  ): Promise<{ step: Step; event: StoredEventShape }> {
    const { eventData: _eventData, ...scrubbedEvent } = event;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const existingData = await redis.get(stepKey(runId, stepId));
      if (!existingData) {
        throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
      }
      const existing = StepSchema.parse(compact(parseWithUint8Array<Step>(existingData)));

      if (isTerminalStepStatus(existing.status)) {
        throw new EntityConflictError(`Cannot modify step in terminal state "${existing.status}"`);
      }

      const updatedStep = { ...existing, ...build(existing), updatedAt: now };
      const { input: _input, output: _output, error: _error, ...scrubbedStep } = updatedStep;
      const placeholder = eventIdPlaceholder();
      const [status, eventId] = (await scripts.wfStepTransitionWithEvent(
        stepKey(runId, stepId),
        eventsIndexKey(runId),
        eventsByCorrelationKey(runId, stepId),
        runKey(runId),
        runExpiredKey(runId),
        ...terminalStatusKeys(),
        inBandFenceKey(runId),
        eventMirrorKey(runId),
        runExpiredKey(runId),
        casDigest(existingData),
        stringifyWithUint8Array(updatedStep),
        stringifyWithUint8Array(scrubbedStep),
        stringifyWithUint8Array({ ...event, eventId: placeholder }),
        stringifyWithUint8Array({ ...scrubbedEvent, eventId: placeholder }),
        placeholder,
        eventKeyPrefix(runId),
        runId,
        opts.refuseIfRunTerminal ? '1' : '0',
        opts.fence,
      )) as [number, string];
      if (status === -2) {
        throw new RunExpiredError(`Cannot start step on run "${runId}" in a terminal state`);
      }
      if (status === -1) {
        throw new WorkflowWorldError(`Step "${stepId}" not found`, { status: 404 });
      }
      if (status === 1 || status === 2) {
        const stored = status === 1 ? { ...event, eventId } : { ...scrubbedEvent, eventId };
        return {
          step: StepSchema.parse(compact(status === 1 ? updatedStep : scrubbedStep)),
          event: stored,
        };
      }
    }
    throw new WorkflowWorldError(`Concurrent update contention on step "${stepId}"`, {
      status: 500,
    });
  }

  /**
   * Handle events for pre-slot runs: true legacy runs (specVersion <= 1) and
   * v4 event-sourced runs (specVersion 2..5). Both keep `wevt_` ULID logs, so
   * appends here mint ULIDs and unsupported event types refuse loudly.
   */
  async function handleLegacyEvent(
    runId: string,
    data: CreateEventRequest | RunCreatedEventRequest,
    currentRun: { status: string; specVersion?: number },
    params?: CreateEventParams,
  ): Promise<EventResult> {
    const resolveData = params?.resolveData ?? 'all';

    switch (data.eventType) {
      case 'run_cancelled': {
        // A pre-slot log takes no slot event, so the CAS, index move and
        // hook and wait release commit in one script with no event.
        const now = new Date();
        for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
          const existingData = await redis.get(runKey(runId));
          if (!existingData) return {};
          const existing = parseWithUint8Array<WorkflowRun>(existingData);
          if (existing.status === 'cancelled') {
            const parsed = WorkflowRunSchema.parse(compact(existing));
            return { run: filterRunData(parsed, entityResolveData(resolveData)) as WorkflowRun };
          }
          const updatedRun = {
            ...existing,
            status: 'cancelled' as const,
            completedAt: now,
            updatedAt: now,
          };
          const committed = await commitRunTransition({
            runId,
            existingJson: existingData,
            updatedRun,
            oldStatus: existing.status,
            newStatus: 'cancelled',
            now,
            event: undefined,
          });
          if (committed !== null) {
            const parsed = WorkflowRunSchema.parse(compact(updatedRun));
            return { run: filterRunData(parsed, entityResolveData(resolveData)) as WorkflowRun };
          }
        }
        throw new WorkflowWorldError(`Concurrent update contention on run "${runId}"`, {
          status: 500,
        });
      }

      case 'wait_completed':
      case 'hook_received': {
        // Legacy: Store event only (no entity mutation). Legacy runs keep
        // ULID event ids, so the log's identity scheme stays uniform.
        const resume = resumeClaimOf(data, params);
        const event = {
          ...data,
          runId,
          eventId: `wevt_${ulid()}`,
          createdAt: new Date(),
          specVersion: declaredSpecVersion,
          ...(resume ? { resumeId: resume.resumeId } : {}),
        };
        const stored = await appendLegacyEvent(event, resume);
        const [parsed] = await parseRunEvents(runId, [{ ...stored }]);
        return { event: resolveEventData(parsed, resolveData) };
      }

      default:
        throw new Error(
          `Event type '${data.eventType}' not supported for pre-slot run "${runId}" ` +
            `(specVersion: ${currentRun.specVersion ?? 'undefined'}). ` +
            `Its ULID event log cannot be replayed by this runtime; ` +
            `drain the run on the build that created it.`,
        );
    }
  }

  /** The run's fence counters, or undefined for a pre-slot or empty log. */
  async function readSnapshot(runId: string): Promise<EventLogSnapshot | undefined> {
    const replies = await redis
      .multi()
      .zrevrange(eventsIndexKey(runId), 0, 0, 'WITHSCORES')
      .get(inBandFenceKey(runId))
      .exec();
    if (!replies) throw new Error(`Snapshot read for run "${runId}" was aborted`);
    for (const [err] of replies) if (err) throw err;
    const top = replies[0]?.[1];
    const fence = replies[1]?.[1];
    if (!Array.isArray(top) || typeof top[0] !== 'string' || !top[0].startsWith('evnt_')) {
      return undefined;
    }
    return {
      seq: Number(top[1]),
      seqInBand: typeof fence === 'string' ? Number(fence) : IN_BAND_SEQ_AT_RUN_CREATION,
    };
  }

  /** Map a script's stale-count reply to the error that names the counters. */
  async function rethrowSuperseded(runId: string | null, err: unknown): Promise<never> {
    if (runId && err instanceof Error && err.message.includes(IN_BAND_SUPERSEDED_REPLY)) {
      throw new InBandSupersededError(
        `The in-band writer for run "${runId}" was superseded`,
        await readSnapshot(runId),
      );
    }
    throw err;
  }

  /**
   * Decide a rate call against the key and commit the outcome with the key's
   * new arrival time in one script, deciding again whenever another commit
   * moved the key or the call first.
   */
  async function commitRateEvent(
    runId: string,
    request: RateRequest,
    fence: string,
    createdAt: Date,
    specVersion: number,
  ): Promise<StoredEventShape> {
    const corrKey = eventsByCorrelationKey(runId, request.correlationId);
    for (let attempt = 0; attempt < MAX_RATE_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(casRetryDelay(Math.min(attempt, 12)));
      const [latest] = await redis.zrevrange(corrKey, 0, 0);
      const nowMs = Date.now();
      let decide: (tatUs: number | undefined) => RateDecision;
      let rateKey: string;
      if (request.eventType === 'rate_created') {
        if (latest) throw new EntityConflictError('The rate limit call was already recorded');
        assertRateKeyAllowed(request.eventData);
        rateKey = request.eventData.key;
        decide = (tatUs) => decideReservation(request.eventData, tatUs, 0, createdAt, nowMs);
      } else {
        const createdSlot = parseCreatedSlot(request);
        const createdId = slotToEventId(createdSlot);
        const raw = await redis.get(eventKey(runId, createdId));
        const created = raw
          ? EventSchema.parse(compact(parseWithUint8Array<Record<string, unknown>>(raw)))
          : undefined;
        const wake = decideWake(request, createdSlot, created, latest !== createdId, nowMs);
        if (wake.kind === 'settled') {
          const event = await commitRate(
            runId,
            corrKey,
            request,
            wake.decision,
            latest,
            undefined,
            '',
            fence,
            createdAt,
            specVersion,
          );
          if (event) return event;
          continue;
        }
        rateKey = wake.reservation.key;
        decide = (tatUs) =>
          decideReservation(wake.reservation, tatUs, wake.lateWakes, createdAt, nowMs);
      }
      const tatKey = `${keyPrefix}rate:${rateKeyDigest(rateKey)}`;
      const tat = await redis.get(tatKey);
      const decision = decide(tat === null ? undefined : Number(tat));
      const event = await commitRate(
        runId,
        corrKey,
        request,
        decision,
        latest,
        tatKey,
        tat ?? '',
        fence,
        createdAt,
        specVersion,
      );
      if (event) return event;
    }
    throw new Error(
      `Rate limit call "${request.correlationId}" kept losing its key to other calls`,
    );
  }

  async function commitRate(
    runId: string,
    corrKey: string,
    request: RateRequest,
    decision: RateDecision,
    latest: string | undefined,
    tatKey: string | undefined,
    tat: string,
    fence: string,
    createdAt: Date,
    specVersion: number,
  ): Promise<StoredEventShape | null> {
    const placeholder = eventIdPlaceholder();
    const event = {
      ...decision.event,
      correlationId: request.correlationId,
      runId,
      createdAt,
      specVersion,
    };
    let result: [number, string];
    try {
      result = (await scripts.wfRateEvent(
        eventsIndexKey(runId),
        corrKey,
        runKey(runId),
        tatKey ?? '__unused__',
        inBandFenceKey(runId),
        eventMirrorKey(runId),
        runExpiredKey(runId),
        eventKeyPrefix(runId),
        stringifyWithUint8Array({ ...event, eventId: placeholder }),
        placeholder,
        latest ?? '',
        tat,
        decision.tatUs === undefined ? '' : String(decision.tatUs),
        // A lapsed arrival time decides like none, so the key expires then.
        decision.tatUs === undefined ? '' : String(Math.ceil(decision.tatUs / 1000) + 1),
        fence,
      )) as [number, string];
    } catch (err) {
      if (err instanceof Error && err.message.includes('post-terminal append rejected')) {
        throw new EntityConflictError(
          `Cannot append ${event.eventType} to run "${runId}" in a terminal state`,
        );
      }
      throw err;
    }
    return result[0] === 1 ? { ...event, eventId: result[1] } : null;
  }

  /** A no-op in-band write still answers to the fence. */
  async function assertInBandCurrent(runId: string, fence: string): Promise<void> {
    if (fence === '') return;
    const current = (await redis.get(inBandFenceKey(runId))) ?? String(IN_BAND_SEQ_AT_RUN_CREATION);
    if (current !== fence) await rethrowSuperseded(runId, new Error(IN_BAND_SUPERSEDED_REPLY));
  }

  /** Read one page of a run's event log, `events.list` semantics. */
  async function listEvents(params: ListEventsParams): Promise<PaginatedResponse<Event>> {
    const limit = params?.pagination?.limit ?? 100;
    const sortOrder = params.pagination?.sortOrder || 'asc';
    const fromCursor = params?.pagination?.cursor;

    // Read before the page, so the counters never run ahead of it.
    const snapshot = await readSnapshot(params.runId);
    const indexKey = eventsIndexKey(params.runId);
    const start = fromCursor ? await resolveCursorRank(redis, indexKey, fromCursor, sortOrder) : 0;
    const eventIds = await fetchEventIds(indexKey, start, limit, sortOrder);

    // Fetch events via pipeline
    const eventPipeline = redis.pipeline();
    for (const eid of eventIds) {
      eventPipeline.get(eventKey(params.runId, eid));
    }
    const results = await eventPipeline.exec();

    const events = parseEventsFromPipeline(results);
    const values = events.slice(0, limit);
    const hasMore = events.length > limit;

    const resolveData = params?.resolveData ?? 'all';
    const parsed = await parseRunEvents(params.runId, values);
    return {
      data: parsed.map((event) => resolveEventData(event, resolveData)),
      cursor: parsed.at(-1)?.eventId ?? null,
      hasMore,
      ...(snapshot ? { snapshot } : {}),
    };
  }

  /** Load a run's full event log for the run_started preload. */
  async function preloadAllEvents(
    runId: string,
    resolveData: EventsResolveData,
  ): Promise<{ events: Event[]; cursor: string | null; hasMore: false }> {
    const allEventIds = await redis.zrange(eventsIndexKey(runId), 0, '-1');
    if (allEventIds.length === 0) {
      return { events: [], cursor: null, hasMore: false };
    }
    const eventPipeline = redis.pipeline();
    for (const eid of allEventIds) {
      eventPipeline.get(eventKey(runId, eid));
    }
    const pipelineResults = await eventPipeline.exec();
    const events = (await parseRunEvents(runId, parseEventsFromPipeline(pipelineResults))).map(
      (event) => resolveEventData(event, resolveData),
    );
    return { events, cursor: events.at(-1)?.eventId ?? null, hasMore: false };
  }

  /**
   * The report half of bump-and-report: when the committed slot exceeds
   * `eventCount + 1`, return the events occupying the skipped span so the
   * writer learns its snapshot was stale without the write being rejected.
   * `cursor` is the last reported event, as on an `events.list` page.
   */
  async function reportSkippedSlots(
    result: EventResult,
    askedFor: number,
    resolveData: EventsResolveData,
  ): Promise<EventResult> {
    if (!result.event) {
      return result;
    }
    const committedSlot = eventIdToSlot(result.event.eventId);
    // eventCount 0 is legitimate (the writer expected FIRST_EVENT_SLOT), so
    // it must report too. Negatives clamp to 0: understating the writer's
    // position reports more events, never fewer.
    // Deliberate divergence: upstream world-local suppresses the report at 0,
    // which violates the skill's bump-and-report contract, so we do not.
    const asked = Math.max(askedFor, FIRST_EVENT_SLOT - 1);
    if (committedSlot === null || committedSlot <= asked + 1) {
      return result;
    }
    const span = committedSlot - asked - 1;
    const runId = result.event.runId;
    const skippedIds = await redis.zrangebyscore(
      eventsIndexKey(runId),
      asked + 1,
      committedSlot - 1,
    );
    const pipeline = redis.pipeline();
    for (const eid of skippedIds) {
      pipeline.get(eventKey(runId, eid));
    }
    const results = await pipeline.exec();
    const events = (await parseRunEvents(runId, parseEventsFromPipeline(results))).map((event) =>
      resolveEventData(event, resolveData),
    );
    return {
      ...result,
      events,
      // A report of what was skipped, not a page read to the end.
      cursor: null,
      hasMore: events.length < span,
    };
  }

  async function createImpl(
    runId: string | null,
    data: CreateEventRequest | RunCreatedEventRequest,
    params?: CreateEventParams,
  ): Promise<EventResult> {
    // An in-band write is stamped with the time the workflow observed.
    const now = params?.occurredAt ?? new Date();
    const resolveData = params?.resolveData ?? 'all';
    // The expected in-band count every script checks, '' when out of band.
    const fence =
      params?.inBand && data.eventType !== 'run_created' ? String(params.expectedSeqInBand) : '';

    // For run_created events, generate runId server-side if null or empty
    let effectiveRunId: string;
    if (data.eventType === 'run_created' && (!runId || runId === '')) {
      effectiveRunId = `wrun_${ulid()}`;
    } else if (!runId) {
      throw new Error('runId is required for non-run_created events');
    } else {
      effectiveRunId = runId;
    }

    const effectiveSpecVersion = data.specVersion ?? declaredSpecVersion;
    if (effectiveSpecVersion > SPEC_VERSION_RATE_LIMITS) {
      throw new RunNotSupportedError(effectiveSpecVersion, SPEC_VERSION_RATE_LIMITS);
    }

    // Track entity created/updated for EventResult
    let run: WorkflowRun | undefined;
    let step: Step | undefined;
    let hook: Hook | undefined;
    let wait: Wait | undefined;
    // Set when a lazy step_started atomically created its step: the runtime's
    // exactly-once inline-execution ownership signal.
    let stepCreatedLazily = false;

    // ============================================================
    // VALIDATION: Terminal state and event ordering checks
    // ============================================================

    let currentRun: {
      status: string;
      specVersion?: number;
    } | null = null;
    // The raw run JSON from the validation read, kept so the branches below
    // can reuse it instead of issuing a second GET for the same key. CAS
    // retries still re-read, since the point of a retry is a fresh snapshot.
    let validationRunJson: string | null = null;
    if (data.eventType !== 'run_created' && !SKIP_RUN_VALIDATION.has(data.eventType)) {
      const runData = await redis.get(runKey(effectiveRunId));
      if (runData) {
        validationRunJson = runData;
        const parsed = parseWithUint8Array<WorkflowRun>(runData);
        currentRun = {
          status: parsed.status,
          specVersion: parsed.specVersion,
        };
      }
    }

    // This world only creates slot-identity runs. Seeding an `evnt_` log
    // under a pre-slot stamp would trip the identity guard one append later,
    // so refuse at creation instead. Existing pre-slot runs are unaffected:
    // they route to the legacy path below.
    if (
      (data.eventType === 'run_created' || (data.eventType === 'run_started' && !currentRun)) &&
      isPreSlotSpecVersion(effectiveSpecVersion)
    ) {
      throw new WorkflowWorldError(
        `Cannot create run "${effectiveRunId}" with pre-slot specVersion ` +
          `${effectiveSpecVersion}: this world only creates slot-identity runs ` +
          `(specVersion >= ${SPEC_VERSION_SUPPORTS_SLOT_IDENTITY})`,
        { status: 400 },
      );
    }

    // The queued copy of an admitted start must name the start Hook its run
    // was admitted with.
    if (data.eventType === 'run_started' && validationRunJson && data.eventData?.startHook) {
      const admitted = parseWithUint8Array<WorkflowRun>(validationRunJson).startHook;
      if (admitted?.token !== data.eventData.startHook.token) {
        throw startHookRejected('No matching start Hook admission', 'token_mismatch');
      }
    }

    // ============================================================
    // RESILIENT START: Bootstrap run from run_started eventData
    // ============================================================
    if (data.eventType === 'run_started' && !currentRun && 'eventData' in data && data.eventData) {
      const runInputData = data.eventData;
      if (
        runInputData.deploymentId &&
        runInputData.workflowName &&
        runInputData.input !== undefined
      ) {
        refuseUndeclaredStartFields(runInputData);
        validateAttributeChanges(
          Object.entries(runInputData.attributes ?? {}).map(([key, value]) => ({ key, value })),
          { allowReservedAttributes: runInputData.allowReservedAttributes === true },
        );
        let admission: StartHookAdmission | undefined;
        if (runInputData.startHook !== undefined) {
          admission = prepareStartHook(
            effectiveRunId,
            runInputData.startHook,
            effectiveSpecVersion,
            now,
          );
          if (startCandidateExpired(effectiveRunId, now.getTime())) {
            throw startHookRejected('Start Hook candidate is too old', 'expired');
          }
        }
        const newRun = {
          runId: effectiveRunId,
          deploymentId: runInputData.deploymentId,
          workflowName: runInputData.workflowName,
          specVersion: effectiveSpecVersion,
          input: runInputData.input,
          executionContext: runInputData.executionContext,
          status: 'pending' as const,
          output: undefined,
          error: undefined,
          completedAt: undefined,
          startedAt: undefined,
          attributes: runInputData.attributes ?? {},
          encryptionPublicKey: runInputData.encryptionPublicKey,
          dynamicWorkflowCode: runInputData.dynamicWorkflowCode,
          ...(admission ? { startHook: admission.echo } : {}),
          createdAt: now,
          updatedAt: now,
        };
        // Synthetic run_created event, written atomically with the run
        // entity: exactly one run_created event lands regardless of how the
        // run_created/run_started race resolves. It takes the earlier slot,
        // so it replays first.
        const placeholder = eventIdPlaceholder();
        const runCreatedEvent = {
          eventType: 'run_created' as const,
          eventData: {
            deploymentId: runInputData.deploymentId,
            workflowName: runInputData.workflowName,
            input: runInputData.input,
            executionContext: runInputData.executionContext,
            attributes: runInputData.attributes,
            allowReservedAttributes: runInputData.allowReservedAttributes,
            encryptionPublicKey: runInputData.encryptionPublicKey,
            ...(admission ? { startHook: admission.echo } : {}),
          },
          runId: effectiveRunId,
          eventId: placeholder,
          createdAt: now,
          specVersion: effectiveSpecVersion,
        };
        const result = (await scripts.wfCreateRunWithEvent(
          ...runCreationKeys(effectiveRunId, runInputData.workflowName, undefined, admission),
          stringifyWithUint8Array(newRun),
          effectiveRunId,
          now.getTime().toString(),
          stringifyWithUint8Array(runCreatedEvent),
          placeholder,
          '0',
          eventKeyPrefix(effectiveRunId),
          ...startHookArgs(admission),
          '',
        )) as [number, string, string];
        if (result[0] === 3 && admission) {
          throw new HookConflictError(admission.token, result[1], { kind: 'start' });
        }
        if (result[0] === 1) {
          currentRun = { status: 'pending', specVersion: effectiveSpecVersion };
          validationRunJson = null;
        } else {
          // Run already exists: re-read state from Lua result
          const parsed = parseWithUint8Array<WorkflowRun>(result[1]);
          currentRun = { status: parsed.status, specVersion: parsed.specVersion };
          validationRunJson = result[1];
        }
      }
    }

    // Match the first-party worlds: these events reject on a non-existent run
    // rather than persisting an orphan event.
    if (
      !currentRun &&
      (data.eventType === 'run_failed' ||
        data.eventType === 'attr_set' ||
        data.eventType === 'run_started')
    ) {
      throw new WorkflowRunNotFoundError(effectiveRunId);
    }

    // ============================================================
    // VERSION COMPATIBILITY: Check run spec version
    // ============================================================
    if (currentRun) {
      if ((currentRun.specVersion ?? 0) > SPEC_VERSION_RATE_LIMITS) {
        throw new RunNotSupportedError(currentRun.specVersion ?? 0, SPEC_VERSION_RATE_LIMITS);
      }

      // Route on the pre-slot boundary, not the legacy one: v4 stamped spec
      // 2..5 on ULID-logged runs, and slot mode would corrupt those logs.
      if (isPreSlotSpecVersion(currentRun.specVersion)) {
        return handleLegacyEvent(effectiveRunId, data, currentRun, params);
      }
    }

    // Requests are untyped on the wire; the World alone decides failures.
    const requestedType: string = data.eventType;
    if (requestedType === 'rate_failed') {
      throw new WorkflowWorldError('Only the World can write rate_failed', { status: 400 });
    }
    if (data.eventType === 'rate_created' || data.eventType === 'rate_acquired') {
      if (fence === '' || (currentRun?.specVersion ?? 0) < SPEC_VERSION_RATE_LIMITS) {
        throw new WorkflowWorldError('Rate events require an in-band write on a spec 10 run', {
          status: 400,
        });
      }
      const event = await commitRateEvent(effectiveRunId, data, fence, now, effectiveSpecVersion);
      return { event: resolveEventData(EventSchema.parse(event), resolveData) };
    }

    // Lazy step start: a step_started carrying step-creation data (stepName +
    // input) may arrive with no prior step_created and creates the step on
    // the fly, mirroring the resilient run_started path.
    const createsChildEntity = isChildEntityCreationEvent(data);
    const lazyStepStart = createsChildEntity && data.eventType === 'step_started';

    // Run terminal state validation
    if (currentRun && isTerminalWorkflowRunStatus(currentRun.status)) {
      // Idempotent operation: run_cancelled on already cancelled run is allowed
      if (data.eventType === 'run_cancelled' && currentRun.status === 'cancelled') {
        const fullRunData = validationRunJson ?? (await redis.get(runKey(effectiveRunId)));

        // Create the event (still record it)
        const stored = await appendEventAtNextSlot(
          {
            ...data,
            runId: effectiveRunId,
            createdAt: now,
            specVersion: effectiveSpecVersion,
          },
          { fence },
        );

        const parsed = EventSchema.parse(stored);
        return {
          event: resolveEventData(parsed, resolveData),
          run: fullRunData
            ? (filterRunData(
                WorkflowRunSchema.parse(compact(parseWithUint8Array<WorkflowRun>(fullRunData))),
                entityResolveData(resolveData),
              ) as WorkflowRun)
            : undefined,
          maxEvents: maxEventsPerRun,
        };
      }

      refuseOnTerminalRun(data, effectiveRunId, currentRun.status);
    }

    // Step-related event validation (ordering and terminal state)
    let validatedStep: Step | null = null;
    const stepEventRequiresExistingStep =
      isStepEventType(data.eventType) && data.eventType !== 'step_created';
    if (stepEventRequiresExistingStep && data.correlationId) {
      const stepData = await redis.get(stepKey(effectiveRunId, data.correlationId));
      if (stepData) {
        validatedStep = StepSchema.parse(compact(parseWithUint8Array<Step>(stepData)));
      }

      refuseStepEvent(data, data.correlationId, validatedStep, lazyStepStart, currentRun?.status);
    }

    // Hook-related event validation (ordering). A keyed delivery skips it:
    // its retry answers from the resume claim even after the hook is gone,
    // and the append script still refuses a fresh one to a missing hook.
    const resume = resumeClaimOf(data, params);
    if (!resume && isHookEventRequiringExistence(data.eventType) && data.correlationId) {
      const existingHook = await redis.get(hookKey(data.correlationId));
      if (!existingHook) {
        await missingHook(effectiveRunId, data.correlationId);
      }
    }

    // ============================================================
    // Entity creation events: entity + creation event are written in one
    // atomic Lua script. Duplicates reject with EntityConflictError (which
    // the runtime treats as benign) instead of appending a second creation
    // event and corrupting the log.
    // ============================================================

    // Handle run_created event: create the run entity + event atomically
    if (data.eventType === 'run_created') {
      const eventData = data.eventData;
      refuseUndeclaredStartFields(eventData);
      validateAttributeChanges(
        Object.entries(eventData.attributes ?? {}).map(([key, value]) => ({ key, value })),
        { allowReservedAttributes: eventData.allowReservedAttributes === true },
      );
      // The orphan bound answers first, even for a decided candidate: start()
      // retries only with a new candidate, so nothing waits on it past there.
      const admission =
        eventData.startHook === undefined
          ? undefined
          : prepareStartHook(effectiveRunId, eventData.startHook, effectiveSpecVersion, now);
      if (admission && startCandidateExpired(effectiveRunId, now.getTime())) {
        throw startHookRejected('Start Hook candidate is too old', 'expired');
      }

      const newRun = {
        runId: effectiveRunId,
        deploymentId: eventData.deploymentId,
        workflowName: eventData.workflowName,
        specVersion: effectiveSpecVersion,
        input: eventData.input,
        executionContext: eventData.executionContext,
        status: 'pending' as const,
        output: undefined,
        error: undefined,
        completedAt: undefined,
        startedAt: undefined,
        attributes: eventData.attributes ?? {},
        encryptionPublicKey: eventData.encryptionPublicKey,
        // Kept on the run only: every replay reads it from runs.get, and a
        // second copy in the log would double what retention has to purge.
        dynamicWorkflowCode: eventData.dynamicWorkflowCode,
        ...(admission ? { startHook: admission.echo } : {}),
        createdAt: now,
        updatedAt: now,
      };
      const {
        dynamicWorkflowCode: _code,
        startHook: _startHook,
        ...eventDataWithoutCode
      } = eventData;
      const placeholder = eventIdPlaceholder();
      const event = {
        ...data,
        // The start Hook's metadata lives on the Hook, not in the log.
        eventData: admission
          ? { ...eventDataWithoutCode, startHook: admission.echo }
          : eventDataWithoutCode,
        runId: effectiveRunId,
        eventId: placeholder,
        createdAt: now,
        specVersion: effectiveSpecVersion,
      };

      const result = (await scripts.wfCreateRunWithEvent(
        ...runCreationKeys(effectiveRunId, eventData.workflowName, data.correlationId, admission),
        stringifyWithUint8Array(newRun),
        effectiveRunId,
        now.getTime().toString(),
        stringifyWithUint8Array(event),
        placeholder,
        data.correlationId ? '1' : '0',
        eventKeyPrefix(effectiveRunId),
        ...startHookArgs(admission),
        '',
      )) as [number, string, string];

      debug('run_created lua result', { wasCreated: result[0], runId: effectiveRunId });

      if (result[0] === 3 && admission) {
        throw new HookConflictError(admission.token, result[1], { kind: 'start' });
      }
      if (result[0] === 0) {
        // An admitted candidate's retry gets its run back: the start Hook
        // decision for it is the run itself.
        const existing = parseWithUint8Array<WorkflowRun>(result[1]);
        if (admission && existing.startHook?.token === admission.token) {
          return { run: WorkflowRunSchema.parse(compact(existing)), maxEvents: maxEventsPerRun };
        }
        throw new EntityConflictError(`Workflow run "${effectiveRunId}" already exists`);
      }

      const storedEvent = { ...event, eventId: result[2] };
      run = WorkflowRunSchema.parse(compact(newRun));
      const parsed = EventSchema.parse(storedEvent);
      return { event: resolveEventData(parsed, resolveData), run, maxEvents: maxEventsPerRun };
    }

    // Handle step_created event: create step entity + event atomically
    if (data.eventType === 'step_created') {
      const eventData = data.eventData;

      const newStep = newStepEntity(
        effectiveRunId,
        data.correlationId,
        eventData,
        effectiveSpecVersion,
        now,
        false,
      );
      const placeholder = eventIdPlaceholder();
      const event = {
        ...data,
        runId: effectiveRunId,
        eventId: placeholder,
        createdAt: now,
        specVersion: effectiveSpecVersion,
      };

      const result = (await scripts.wfCreateStepWithEvent(
        stepKey(effectiveRunId, data.correlationId),
        stepsIndexKey(effectiveRunId),
        eventsIndexKey(effectiveRunId),
        eventsByCorrelationKey(effectiveRunId, data.correlationId),
        runKey(effectiveRunId),
        ...terminalStatusKeys(),
        inBandFenceKey(effectiveRunId),
        eventMirrorKey(effectiveRunId),
        runExpiredKey(effectiveRunId),
        stringifyWithUint8Array(newStep),
        data.correlationId,
        now.getTime().toString(),
        stringifyWithUint8Array(event),
        placeholder,
        eventKeyPrefix(effectiveRunId),
        '',
        '',
        effectiveRunId,
        fence,
      )) as [number, string, string, string];

      debug('step_created lua result', { wasCreated: result[0], stepId: data.correlationId });

      if (result[0] === 2) {
        throw new EntityConflictError(
          `Cannot create new entities on run "${effectiveRunId}" in a terminal state`,
        );
      }
      if (result[0] === 0) {
        throw new EntityConflictError(`Step "${data.correlationId}" already exists`);
      }

      const storedEvent = { ...event, eventId: result[2] };
      step = StepSchema.parse(compact(newStep));
      const parsed = EventSchema.parse(storedEvent);
      return { event: resolveEventData(parsed, resolveData), step };
    }

    // Handle hook_created event: claim token + create hook entity + event
    // atomically
    if (data.eventType === 'hook_created') {
      const eventData = data.eventData;
      refuseRetentionBeyondLimit(eventData.tokenRetentionUntil, now.getTime());
      if (isStartHookId(effectiveRunId, data.correlationId)) {
        throw new WorkflowWorldError('The start Hook id is reserved', { status: 400 });
      }

      const newHook: Hook = {
        runId: effectiveRunId,
        hookId: data.correlationId,
        token: eventData.token,
        ownerId: '',
        projectId: '',
        environment: '',
        metadata: eventData.metadata,
        specVersion: effectiveSpecVersion,
        createdAt: now,
        ...(eventData.isSystem !== undefined ? { isSystem: eventData.isSystem } : {}),
        ...(eventData.isWebhook !== undefined ? { isWebhook: eventData.isWebhook } : {}),
        ...(eventData.tokenRetentionUntil
          ? { tokenRetentionUntil: eventData.tokenRetentionUntil }
          : {}),
      };
      const placeholder = eventIdPlaceholder();
      const event = {
        ...data,
        runId: effectiveRunId,
        eventId: placeholder,
        createdAt: now,
        specVersion: effectiveSpecVersion,
      };

      for (let attempt = 0; attempt < HOOK_CLAIM_ATTEMPTS; attempt++) {
        const nowMs = Date.now();
        const plan = await planHookCreate(
          eventData.token,
          data.correlationId,
          eventData.force,
          nowMs,
        );
        if (!plan) continue;
        const owner = plan.owner;
        const claimedFrom: HookClaimedFrom | undefined =
          plan.mode === 'claim' && owner
            ? compact({
                runId: owner.runId,
                hookId: owner.hookId,
                workflowName: owner.run?.workflowName,
                deploymentId: owner.run?.deploymentId,
                runSpecVersion: owner.run?.specVersion,
              })
            : undefined;
        const committed =
          plan.mode === 'conflict' && owner
            ? {
                eventType: 'hook_conflict' as const,
                correlationId: data.correlationId,
                eventData: {
                  token: eventData.token,
                  conflictingRunId: owner.runId,
                  ...(plan.refused ? { forceRefusedReason: 'victim-spec-version' as const } : {}),
                },
                runId: effectiveRunId,
                eventId: placeholder,
                createdAt: now,
                specVersion: effectiveSpecVersion,
              }
            : claimedFrom
              ? { ...event, eventData: { ...eventData, forceClaimedFrom: claimedFrom } }
              : event;
        const disposal =
          plan.mode === 'claim' && owner
            ? {
                eventType: 'hook_disposed' as const,
                correlationId: owner.hookId,
                eventData: {
                  token: eventData.token,
                  forceClaimedBy: { runId: effectiveRunId, hookId: data.correlationId },
                },
                runId: owner.runId,
                eventId: placeholder,
                createdAt: now,
                specVersion: owner.run?.specVersion ?? effectiveSpecVersion,
              }
            : undefined;
        const ownerRunId = owner?.runId ?? effectiveRunId;
        const ownerKeys = owner
          ? [
              hookKey(owner.hookId),
              runKey(ownerRunId),
              hooksIndexKey(ownerRunId),
              eventsIndexKey(ownerRunId),
              eventsByCorrelationKey(ownerRunId, owner.hookId),
              eventMirrorKey(ownerRunId),
              runExpiredKey(ownerRunId),
            ]
          : Array.from({ length: 7 }, () => '__unused__');
        const result = (await scripts.wfCreateHookWithEvent(
          hookKey(data.correlationId),
          hooksByTokenKey(eventData.token),
          hooksIndexKey(effectiveRunId),
          eventsIndexKey(effectiveRunId),
          eventsByCorrelationKey(effectiveRunId, data.correlationId),
          runKey(effectiveRunId),
          ...ownerKeys,
          inBandFenceKey(effectiveRunId),
          eventMirrorKey(effectiveRunId),
          runExpiredKey(effectiveRunId),
          stringifyWithUint8Array(storedHook(claimedFrom ? { ...newHook, claimedFrom } : newHook)),
          data.correlationId,
          now.getTime().toString(),
          stringifyWithUint8Array(committed),
          placeholder,
          eventKeyPrefix(effectiveRunId),
          plan.mode,
          plan.expectedHookId,
          owner?.state ?? '',
          disposal ? stringifyWithUint8Array(disposal) : '',
          eventKeyPrefix(ownerRunId),
          nowMs.toString(),
          fence,
        )) as [number, string, string];

        debug('hook_created lua result', { result: result[0], hookId: data.correlationId });
        if (result[0] === 3) continue;

        if (result[0] === 0) {
          // Same (runId, hookId) already fully created: entity and event are
          // written atomically, so the event is already in the log. The
          // runtime's concurrent-replay path swallows this.
          throw new EntityConflictError(`Hook "${data.correlationId}" already created`);
        }

        const parsed = EventSchema.parse({ ...committed, eventId: result[2] });
        if (result[0] === 2) {
          return { event: resolveEventData(parsed, resolveData), hook: undefined };
        }
        hook = HookSchema.parse(compact(claimedFrom ? { ...newHook, claimedFrom } : newHook));
        return { event: resolveEventData(parsed, resolveData), hook };
      }
      throw new WorkflowWorldError(
        `Hook token for "${data.correlationId}" changed owner ${HOOK_CLAIM_ATTEMPTS} times while it was being claimed`,
      );
    }
    // Handle wait_created event: create wait entity + event atomically
    if (data.eventType === 'wait_created') {
      const eventData = data.eventData;
      const newWait = newWaitEntity(
        effectiveRunId,
        data.correlationId,
        eventData.resumeAt,
        effectiveSpecVersion,
        now,
      );
      const placeholder = eventIdPlaceholder();
      const event = {
        ...data,
        runId: effectiveRunId,
        eventId: placeholder,
        createdAt: now,
        specVersion: effectiveSpecVersion,
      };

      const result = (await scripts
        .wfCreateWaitWithEvent(
          waitKey(effectiveRunId, data.correlationId),
          waitsIndexKey(effectiveRunId),
          eventsIndexKey(effectiveRunId),
          eventsByCorrelationKey(effectiveRunId, data.correlationId),
          runKey(effectiveRunId),
          inBandFenceKey(effectiveRunId),
          eventMirrorKey(effectiveRunId),
          runExpiredKey(effectiveRunId),
          stringifyWithUint8Array(newWait),
          data.correlationId,
          now.getTime().toString(),
          stringifyWithUint8Array(event),
          placeholder,
          eventKeyPrefix(effectiveRunId),
          fence,
        )
        .catch((err: unknown) => {
          if (err instanceof Error && err.message.includes('post-terminal append rejected')) {
            throw new EntityConflictError(
              `Cannot create new entities on run in terminal state (${err.message})`,
            );
          }
          throw err;
        })) as [number, string, string];

      debug('wait_created lua result', { wasCreated: result[0], waitId: data.correlationId });

      if (result[0] === 0) {
        throw new EntityConflictError(`Wait "${data.correlationId}" already exists`);
      }

      const storedEvent = { ...event, eventId: result[2] };
      wait = WaitSchema.parse(compact(newWait));
      const parsed = EventSchema.parse(storedEvent);
      return { event: resolveEventData(parsed, resolveData), wait };
    }

    if (
      data.eventType === 'wait_completed' &&
      (currentRun?.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR &&
      params?.inBand !== true
    ) {
      throw new WorkflowWorldError('Only the run orchestrator can complete this wait', {
        status: 409,
        code: 'wait-completion-in-band-only',
      });
    }

    // A single-orchestrator run's completion is decided from the log, so it
    // still lands after the run's end deleted the wait entity.
    if (
      data.eventType === 'wait_completed' &&
      (currentRun?.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR
    ) {
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        const existingData = await redis.get(waitKey(effectiveRunId, data.correlationId));
        const updatedWait = existingData
          ? {
              ...WaitSchema.parse(compact(parseWithUint8Array<Wait>(existingData))),
              status: 'completed' as const,
              completedAt: now,
              updatedAt: now,
            }
          : undefined;
        const placeholder = eventIdPlaceholder();
        const event = {
          ...data,
          runId: effectiveRunId,
          eventId: placeholder,
          createdAt: now,
          specVersion: effectiveSpecVersion,
        };
        const result = (await scripts.wfCompleteWaitFromLog(
          waitKey(effectiveRunId, data.correlationId),
          eventsIndexKey(effectiveRunId),
          eventsByCorrelationKey(effectiveRunId, data.correlationId),
          runKey(effectiveRunId),
          inBandFenceKey(effectiveRunId),
          eventMirrorKey(effectiveRunId),
          runExpiredKey(effectiveRunId),
          existingData ? casDigest(existingData) : '',
          updatedWait ? stringifyWithUint8Array(updatedWait) : '',
          stringifyWithUint8Array(event),
          placeholder,
          eventKeyPrefix(effectiveRunId),
          fence,
        )) as [number, string];
        if (result[0] === 1) {
          if (updatedWait) wait = WaitSchema.parse(compact(updatedWait));
          return {
            event: resolveEventData(
              EventSchema.parse({ ...event, eventId: result[1] }),
              resolveData,
            ),
            ...(wait && { wait }),
          };
        }
        if (result[0] === 0) {
          throw new EntityConflictError(`Wait "${data.correlationId}" already completed`);
        }
        if (result[0] === -1) {
          throw new WorkflowWorldError(`Wait "${data.correlationId}" not found`, { status: 404 });
        }
      }
      throw new WorkflowWorldError(`Concurrent update contention on wait "${data.correlationId}"`, {
        status: 500,
      });
    }

    // Handle wait_completed event: transition wait + event atomically,
    // rejecting duplicates so concurrent replays cannot append a second
    // wait_completed event for the same correlationId.
    if (data.eventType === 'wait_completed') {
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        const existingData = await redis.get(waitKey(effectiveRunId, data.correlationId));
        if (!existingData) {
          throw new WorkflowWorldError(`Wait "${data.correlationId}" not found`, {
            status: 404,
          });
        }
        const existing = WaitSchema.parse(compact(parseWithUint8Array<Wait>(existingData)));
        if (existing.status === 'completed') {
          throw new EntityConflictError(`Wait "${data.correlationId}" already completed`);
        }

        const updatedWait = {
          ...existing,
          status: 'completed' as const,
          completedAt: now,
          updatedAt: now,
        };
        const placeholder = eventIdPlaceholder();
        const event = {
          ...data,
          runId: effectiveRunId,
          eventId: placeholder,
          createdAt: now,
          specVersion: effectiveSpecVersion,
        };

        // The Lua commit re-checks the run status: a completion that lost a
        // race to a terminal transition is refused, not appended. The refusal
        // is EntityConflictError, the only one core's wakeUpRun treats as
        // benign rather than folding into an AggregateError for the caller.
        let result: [number, string];
        try {
          result = (await scripts.wfCasCompleteWaitWithEvent(
            waitKey(effectiveRunId, data.correlationId),
            eventsIndexKey(effectiveRunId),
            eventsByCorrelationKey(effectiveRunId, data.correlationId),
            runKey(effectiveRunId),
            inBandFenceKey(effectiveRunId),
            eventMirrorKey(effectiveRunId),
            runExpiredKey(effectiveRunId),
            casDigest(existingData),
            stringifyWithUint8Array(updatedWait),
            stringifyWithUint8Array(event),
            placeholder,
            eventKeyPrefix(effectiveRunId),
            fence,
          )) as [number, string];
        } catch (err) {
          if (err instanceof Error && err.message.includes('post-terminal append rejected')) {
            throw new EntityConflictError(
              `Cannot complete wait "${data.correlationId}" on run "${effectiveRunId}" in a terminal state`,
            );
          }
          throw err;
        }

        if (result[0] === 1) {
          const storedEvent = { ...event, eventId: result[1] };
          wait = WaitSchema.parse(compact(updatedWait));
          const parsed = EventSchema.parse(storedEvent);
          return { event: resolveEventData(parsed, resolveData), wait };
        }
        if (result[0] === -1) {
          throw new WorkflowWorldError(`Wait "${data.correlationId}" not found`, {
            status: 404,
          });
        }
        // CAS mismatch: re-read (a concurrent completion will surface as
        // EntityConflictError on the next iteration).
      }
      throw new WorkflowWorldError(`Concurrent update contention on wait "${data.correlationId}"`, {
        status: 500,
      });
    }

    // ============================================================
    // Entity transition events (entity updated via CAS, then the event is
    // appended by the generic store below)
    // ============================================================

    // The event as stored. Transitions commit it in the same script as the
    // entity change; anything else is appended at the end.
    const eventBody: Omit<StoredEventShape, 'eventId'> = {
      ...data,
      runId: effectiveRunId,
      createdAt: now,
      specVersion: effectiveSpecVersion,
      ...(resume ? { resumeId: resume.resumeId } : {}),
    };
    // Strip eventData from run_started events before storage
    if (data.eventType === 'run_started' && 'eventData' in eventBody) {
      delete eventBody.eventData;
    }
    let committedEvent: StoredEventShape | undefined;

    // Handle run_started event: transition run to running via CAS
    if (data.eventType === 'run_started') {
      // Core reads the per-run event ceiling only from the run_started response, so
      // omitting it here would drop the limit on every replay after the first.
      if (currentRun?.status === 'running') {
        // Resume path, hit on every re-invocation: the validation read above
        // already holds the body. Idempotent: no duplicate event is appended.
        const existingData = validationRunJson ?? (await redis.get(runKey(effectiveRunId)));
        if (!existingData) {
          throw new WorkflowRunNotFoundError(effectiveRunId);
        }
        const parsed = WorkflowRunSchema.parse(
          compact(parseWithUint8Array<WorkflowRun>(existingData)),
        );
        if (params?.skipPreload) {
          return {
            run: filterRunData(parsed, entityResolveData(resolveData)) as WorkflowRun,
            maxEvents: maxEventsPerRun,
          };
        }
        const preloaded = await preloadAllEvents(effectiveRunId, resolveData);
        return {
          run: filterRunData(parsed, entityResolveData(resolveData)) as WorkflowRun,
          events: preloaded.events,
          cursor: preloaded.cursor,
          hasMore: preloaded.hasMore,
          maxEvents: maxEventsPerRun,
        };
      }

      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS && !run; attempt++) {
        const existingData =
          attempt === 0 && validationRunJson
            ? validationRunJson
            : await redis.get(runKey(effectiveRunId));
        if (!existingData) {
          throw new WorkflowRunNotFoundError(effectiveRunId);
        }
        const existing = parseWithUint8Array<WorkflowRun>(existingData);
        if (existing.status === 'running') {
          await assertInBandCurrent(effectiveRunId, fence);
          const parsed = WorkflowRunSchema.parse(compact(existing));
          if (params?.skipPreload) {
            return {
              run: filterRunData(parsed, entityResolveData(resolveData)) as WorkflowRun,
              maxEvents: maxEventsPerRun,
            };
          }
          const preloaded = await preloadAllEvents(effectiveRunId, resolveData);
          return {
            run: filterRunData(parsed, entityResolveData(resolveData)) as WorkflowRun,
            events: preloaded.events,
            cursor: preloaded.cursor,
            hasMore: preloaded.hasMore,
            maxEvents: maxEventsPerRun,
          };
        }
        if (isTerminalWorkflowRunStatus(existing.status)) {
          throw new RunExpiredError(
            `Workflow run "${effectiveRunId}" is already in terminal state "${existing.status}"`,
          );
        }

        const updatedRun = {
          ...existing,
          status: 'running' as const,
          startedAt: existing.startedAt ?? now,
          output: undefined,
          error: undefined,
          completedAt: undefined,
          updatedAt: now,
        };
        committedEvent =
          (await commitRunTransition({
            runId: effectiveRunId,
            existingJson: existingData,
            updatedRun,
            oldStatus: existing.status,
            newStatus: 'running',
            now,
            event: eventBody,
            fence,
          })) ?? undefined;
        if (committedEvent) {
          run = WorkflowRunSchema.parse(compact(updatedRun));
        }
      }
      if (!run) {
        throw new WorkflowWorldError(`Concurrent update contention on run "${effectiveRunId}"`, {
          status: 500,
        });
      }
    }

    // run_completed / run_failed: CAS transition + cleanup hooks/waits. A
    // run_failed error payload is serialized data and is stored verbatim.
    if (data.eventType === 'run_completed' || data.eventType === 'run_failed') {
      ({ run, event: committedEvent } = await applyTerminalRunTransition(
        effectiveRunId,
        data.eventType,
        data.eventType === 'run_completed' ? 'completed' : 'failed',
        now,
        eventBody,
        fence,
        () => terminalRunFields(data),
      ));
    }

    // Handle run_cancelled event: CAS transition + cleanup hooks/waits
    if (data.eventType === 'run_cancelled') {
      ({ run, event: committedEvent } = await applyTerminalRunTransition(
        effectiveRunId,
        'run_cancelled',
        'cancelled',
        now,
        eventBody,
        fence,
        () => ({
          output: undefined,
          error: undefined,
        }),
      ));
    }

    // Handle attr_set event: merge the changes onto the run entity via CAS.
    // Claim, CAS, and event append are fused into one atomic script, so the
    // dedup claim exists exactly when the update and its event committed. A
    // failed application (crash, CAS exhaustion) leaves no claim and a retry
    // works; a genuine duplicate still dedups.
    if (data.eventType === 'attr_set') {
      const eventData = data.eventData;
      validateAttributeEventDataSize(eventData);
      const claimId =
        data.correlationId && eventData.writer.type === 'workflow' ? data.correlationId : null;
      for (let attempt = 0; ; attempt++) {
        if (attempt >= MAX_ATTR_CAS_ATTEMPTS) {
          throw new WorkflowWorldError(`Concurrent update contention on run "${effectiveRunId}"`, {
            status: 500,
          });
        }
        const delay = casRetryDelay(attempt);
        if (delay > 0) {
          await sleep(delay);
        }
        const existingData = await redis.get(runKey(effectiveRunId));
        if (!existingData) {
          throw new WorkflowRunNotFoundError(effectiveRunId);
        }
        const existing = parseWithUint8Array<WorkflowRun>(existingData);
        validateAttributeChanges(eventData.changes, {
          existingKeys: Object.keys(existing.attributes ?? {}),
          allowReservedAttributes: eventData.allowReservedAttributes === true,
        });
        const updated = {
          ...existing,
          attributes: applyAttributeChanges(existing.attributes ?? {}, eventData.changes),
          updatedAt: now,
        };
        const placeholder = eventIdPlaceholder();
        const event = {
          ...data,
          runId: effectiveRunId,
          eventId: placeholder,
          createdAt: now,
          specVersion: effectiveSpecVersion,
        };
        const result = (await scripts.wfAttrSetWithEvent(
          runKey(effectiveRunId),
          claimId ? attrClaimKey(effectiveRunId, claimId) : '__unused__',
          eventsIndexKey(effectiveRunId),
          data.correlationId
            ? eventsByCorrelationKey(effectiveRunId, data.correlationId)
            : '__unused__',
          inBandFenceKey(effectiveRunId),
          eventMirrorKey(effectiveRunId),
          runExpiredKey(effectiveRunId),
          casDigest(existingData),
          stringifyWithUint8Array(updated),
          stringifyWithUint8Array(event),
          placeholder,
          eventKeyPrefix(effectiveRunId),
          claimId ? '1' : '0',
          data.correlationId ? '1' : '0',
          fence,
        )) as [number, string];
        if (result[0] === -2) {
          throw new EntityConflictError(`Attribute event "${data.correlationId}" already exists`);
        }
        if (result[0] === -1) {
          throw new WorkflowRunNotFoundError(effectiveRunId);
        }
        if (result[0] === 1) {
          const storedEvent = { ...event, eventId: result[1] };
          run = WorkflowRunSchema.parse(compact(updated));
          const parsedEvent = EventSchema.parse(storedEvent);
          return {
            event: resolveEventData(parsedEvent, resolveData),
            run,
            maxEvents: maxEventsPerRun,
          };
        }
        // Result 0: CAS mismatch, retry with a fresh snapshot.
      }
    }

    // Handle step_started event: increment attempt, set status to 'running'.
    // The lazy path first creates the step (SETNX is the exactly-once
    // ownership claim) plus a synthetic step_created event at the prior slot.
    if (data.eventType === 'step_started' && data.correlationId) {
      const stepId = data.correlationId;
      if (!validatedStep && lazyStepStart) {
        const lazyData = data.eventData as { stepName: string; input: unknown };
        // Created already started: the claim, the synthetic step_created,
        // and the step_started commit in one script.
        const newStep = newStepEntity(
          effectiveRunId,
          stepId,
          lazyData,
          effectiveSpecVersion,
          now,
          true,
        );
        const placeholder = eventIdPlaceholder();
        const stepCreatedEvent = {
          eventType: 'step_created' as const,
          runId: effectiveRunId,
          eventId: placeholder,
          createdAt: now,
          specVersion: effectiveSpecVersion,
          correlationId: stepId,
          eventData: { stepName: lazyData.stepName, input: lazyData.input },
        };
        // Before spec 9 the input lives on a synthetic step_created; a spec 9
        // run logs the step_started alone, input included.
        const creationOnStart = (currentRun?.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR;
        const { input: _lazyInput, ...startedData } = data.eventData ?? {};
        const startedEvent = creationOnStart ? eventBody : { ...eventBody, eventData: startedData };
        const startedPlaceholder = eventIdPlaceholder();
        const result = (await scripts.wfCreateStepWithEvent(
          stepKey(effectiveRunId, stepId),
          stepsIndexKey(effectiveRunId),
          eventsIndexKey(effectiveRunId),
          eventsByCorrelationKey(effectiveRunId, stepId),
          runKey(effectiveRunId),
          ...terminalStatusKeys(),
          inBandFenceKey(effectiveRunId),
          eventMirrorKey(effectiveRunId),
          runExpiredKey(effectiveRunId),
          stringifyWithUint8Array(newStep),
          stepId,
          now.getTime().toString(),
          stringifyWithUint8Array(
            creationOnStart ? { ...startedEvent, eventId: placeholder } : stepCreatedEvent,
          ),
          placeholder,
          eventKeyPrefix(effectiveRunId),
          creationOnStart
            ? ''
            : stringifyWithUint8Array({ ...startedEvent, eventId: startedPlaceholder }),
          startedPlaceholder,
          effectiveRunId,
          fence,
        )) as [number, string, string, string];
        if (result[0] === 2) {
          throw new EntityConflictError(
            `Cannot create new entities on run "${effectiveRunId}" in a terminal state`,
          );
        }
        if (result[0] === 0) {
          // A concurrent handler won the create claim: the runtime maps this
          // to `skipped`, so the loser never runs the step body.
          throw new EntityConflictError(`Step "${stepId}" already created`);
        }
        committedEvent = { ...startedEvent, eventId: creationOnStart ? result[2] : result[3] };
        step = StepSchema.parse(compact(newStep));
        stepCreatedLazily = true;
      } else {
        ({ step, event: committedEvent } = await applyStepUpdate(
          effectiveRunId,
          stepId,
          now,
          eventBody,
          { refuseIfRunTerminal: true, fence },
          (existing) => stepUpdateFields(data, existing, now),
        ));
      }
    }

    // step_completed, step_failed and step_retrying patch the step in place.
    if (
      (data.eventType === 'step_completed' ||
        data.eventType === 'step_failed' ||
        data.eventType === 'step_retrying') &&
      data.correlationId
    ) {
      ({ step, event: committedEvent } = await applyStepUpdate(
        effectiveRunId,
        data.correlationId,
        now,
        eventBody,
        { refuseIfRunTerminal: false, fence },
        (existing) => stepUpdateFields(data, existing, now),
      ));
    }

    // hook_disposed deletes the hook in the script that logs it.
    let dispose:
      | { hookKey: string; tokenKey: string; indexKey: string; hookId: string }
      | undefined;
    if (data.eventType === 'hook_disposed' && data.correlationId) {
      const hookData = await redis.get(hookKey(data.correlationId));
      if (hookData) {
        dispose = {
          hookKey: hookKey(data.correlationId),
          tokenKey: hooksByTokenKey(parseWithUint8Array<Hook>(hookData).token),
          indexKey: hooksIndexKey(effectiveRunId),
          hookId: data.correlationId,
        };
      }
    }

    // Store the event unless a transition above already committed it: the
    // slot is allocated at the commit, so a terminal event dominates
    // everything already in the log.
    // Hook deliveries originate outside the run and can race a terminal
    // transition past the validation reads above; the commit re-checks.
    // hook_disposed is deliberately not refused on a terminal run: both
    // references append it there, and core issues it after terminal
    // transitions by design.
    const storedEvent =
      committedEvent ??
      (await appendEventAtNextSlot(eventBody, {
        fence,
        dispose,
        resume,
        rejectIfRunTerminal: data.eventType === 'hook_received',
        ...(data.eventType === 'hook_received' && data.correlationId
          ? {
              requireKey: {
                key: hookKey(data.correlationId),
                onMissing: () => missingHook(effectiveRunId, data.correlationId),
              },
            }
          : {}),
      }));
    const [parsed] = await parseRunEvents(effectiveRunId, [{ ...storedEvent }]);

    // Preload all events for run_started to reduce TTFB
    let eventPage: { events: Event[]; cursor: string | null; hasMore: boolean } | undefined;
    if (data.eventType === 'run_started' && run && !params?.skipPreload) {
      eventPage = await preloadAllEvents(effectiveRunId, resolveData);
    }

    const base: EventResult = {
      event: resolveEventData(parsed, resolveData),
      run,
      step,
      hook,
      wait,
      ...(stepCreatedLazily ? { stepCreated: true as const } : {}),
      // Server-owned per-run event ceiling; the runtime enforces it. Only
      // meaningful when a run entity is attached (run-lifecycle responses).
      ...(run ? { maxEvents: maxEventsPerRun } : {}),
    };
    if (!eventPage) {
      return base;
    }
    return {
      ...base,
      events: eventPage.events,
      cursor: eventPage.cursor,
      hasMore: eventPage.hasMore,
    };
  }

  // ============================================================
  // Event batches: JS decides every item against a snapshot it reads, and one
  // wfApplyBatch execution commits the decisions only if nothing it read has
  // moved. A moved read replans the whole batch.
  // ============================================================

  type BatchGuard = [kind: 'get' | 'top', key: string, expected: string];
  type BatchOp =
    | [kind: 'append', corrKey: string, event: number, scrubbed: number, placeholder: string]
    | [kind: 'set', key: string, value: number, scrubbed: number]
    | [kind: 'zadd', key: string, score: string, member: string]
    | [kind: 'zrem', key: string, member: string]
    | [kind: 'tat', key: string, value: string, expireAtMs: string]
    | [kind: 'release']
    | [kind: 'purge', purgedRun: number];

  /** What a planned item answers with once its block commits. */
  interface PlannedItem {
    /** Position of the item's (last) append among the block's appends. */
    append: number;
    event: Omit<StoredEventShape, 'eventId'>;
    scrubbedEvent: Omit<StoredEventShape, 'eventId'>;
    step?: { full: Record<string, unknown>; scrubbed: Record<string, unknown> };
    wait?: Record<string, unknown>;
    run?: Record<string, unknown>;
  }

  /** A batch's reads (each recorded as a guard) and planned writes. */
  class BatchPlan {
    readonly guards = new Map<string, BatchGuard>();
    readonly ops: BatchOp[] = [];
    readonly payloads: string[] = [];
    appends = 0;
    /** Rate arrival-time keys, by the first item that decided against each. */
    readonly rateKeys = new Map<string, number>();
    private readonly read = new Map<string, string | null>();
    private readonly readTops = new Map<string, string>();
    private readonly readTypes = new Map<string, string[]>();
    private written = new Map<string, string | null>();
    private appended = new Map<string, string[]>();
    private released = false;

    constructor(readonly runId: string) {}

    /** A key's value as the batch leaves it so far. */
    async get(key: string): Promise<string | null> {
      if (this.written.has(key)) return this.written.get(key) ?? null;
      if (this.released && key.startsWith(waitKey(this.runId, ''))) return null;
      if (!this.read.has(key)) {
        const raw = await redis.get(key);
        this.read.set(key, raw);
        this.guards.set(`get:${key}`, ['get', key, raw === null ? '' : casDigest(raw)]);
      }
      return this.read.get(key) ?? null;
    }

    /** The latest event id of a correlation; '' none, a sentinel for this batch's. */
    async latest(corrKey: string): Promise<string> {
      let top = this.readTops.get(corrKey);
      if (top === undefined) {
        [top = ''] = await redis.zrevrange(corrKey, 0, 0);
        this.readTops.set(corrKey, top);
        this.guards.set(`top:${corrKey}`, ['top', corrKey, top]);
      }
      return this.appended.get(corrKey)?.length ? BATCH_APPEND : top;
    }

    /** The event types logged under a correlation, this batch's included. */
    async types(corrKey: string): Promise<string[]> {
      await this.latest(corrKey);
      let types = this.readTypes.get(corrKey);
      if (!types) {
        // Bodies are immutable once written; the top guard covers new ones.
        const ids = await redis.zrange(corrKey, 0, '-1');
        const bodies = ids.length
          ? await redis.mget(ids.map((id) => eventKey(this.runId, id)))
          : [];
        types = bodies.map((body) => {
          if (body === null) throw new Error(`An event of "${corrKey}" is indexed but missing`);
          return parseWithUint8Array<{ eventType: string }>(body).eventType;
        });
        this.readTypes.set(corrKey, types);
      }
      return [...types, ...(this.appended.get(corrKey) ?? [])];
    }

    private payload(json: string): number {
      this.payloads.push(json);
      return BATCH_PAYLOAD_ARGV + this.payloads.length - 1;
    }

    set(key: string, value: Record<string, unknown>, scrubbed?: Record<string, unknown>): void {
      const json = stringifyWithUint8Array(value);
      this.ops.push([
        'set',
        key,
        this.payload(json),
        scrubbed ? this.payload(stringifyWithUint8Array(scrubbed)) : 0,
      ]);
      this.written.set(key, json);
    }

    zadd(key: string, score: number, member: string): void {
      this.ops.push(['zadd', key, String(score), member]);
    }

    zrem(key: string, member: string): void {
      this.ops.push(['zrem', key, member]);
    }

    tat(key: string, tatUs: number): void {
      // A lapsed arrival time decides like none, so the key expires then.
      this.ops.push(['tat', key, String(tatUs), String(Math.ceil(tatUs / 1000) + 1)]);
      this.written.set(key, String(tatUs));
    }

    /** Append an event; returns its position among the block's appends. */
    append(
      correlationId: string | undefined,
      event: Omit<StoredEventShape, 'eventId'>,
      scrubbed?: Omit<StoredEventShape, 'eventId'>,
    ): number {
      const placeholder = eventIdPlaceholder();
      const corrKey = correlationId ? eventsByCorrelationKey(this.runId, correlationId) : '';
      this.ops.push([
        'append',
        corrKey,
        this.payload(stringifyWithUint8Array({ ...event, eventId: placeholder })),
        scrubbed ? this.payload(stringifyWithUint8Array({ ...scrubbed, eventId: placeholder })) : 0,
        placeholder,
      ]);
      if (corrKey)
        this.appended.set(corrKey, [...(this.appended.get(corrKey) ?? []), event.eventType]);
      return this.appends++;
    }

    release(): void {
      this.ops.push(['release']);
      this.released = true;
    }

    purge(run: Record<string, unknown>): void {
      this.ops.push(['purge', this.payload(stringifyWithUint8Array(run))]);
    }

    /** Undo the writes planned since `mark()`; reads (and their guards) stay. */
    mark(): () => void {
      const { ops, payloads, appends, released } = this;
      const [opCount, payloadCount] = [ops.length, payloads.length];
      const written = new Map(this.written);
      const appended = new Map(this.appended);
      return () => {
        ops.length = opCount;
        payloads.length = payloadCount;
        this.appends = appends;
        this.released = released;
        this.written = written;
        this.appended = appended;
      };
    }
  }

  /**
   * Decide one batch item as its single `create` would, planning its writes.
   * Throws the error the single write would have refused with.
   */
  async function planBatchItem(
    plan: BatchPlan,
    request: BatchEventRequest,
    index: number,
    inBand: boolean,
  ): Promise<PlannedItem> {
    const { runId } = plan;
    const data = request.event;
    const now = request.occurredAt ?? new Date();
    const specVersion = data.specVersion ?? declaredSpecVersion;
    if (specVersion > SPEC_VERSION_RATE_LIMITS) {
      throw new RunNotSupportedError(specVersion, SPEC_VERSION_RATE_LIMITS);
    }
    const runJson = await plan.get(runKey(runId));
    if (!runJson) throw new WorkflowRunNotFoundError(runId);
    const run = parseWithUint8Array<WorkflowRun>(runJson);
    // The single path reads no run for these, so a finished run lets them land.
    const runStatus = SKIP_RUN_VALIDATION.has(data.eventType) ? undefined : run.status;
    const event: Omit<StoredEventShape, 'eventId'> = {
      ...data,
      runId,
      createdAt: now,
      specVersion,
    };
    const { eventData: _eventData, ...scrubbedEvent } = event;

    if (data.eventType === 'rate_created' || data.eventType === 'rate_acquired') {
      if (!inBand || (run.specVersion ?? 0) < SPEC_VERSION_RATE_LIMITS) {
        throw new WorkflowWorldError('Rate events require an in-band write on a spec 10 run', {
          status: 400,
        });
      }
      return planRateItem(plan, data, run, now, specVersion, index);
    }
    if (runStatus !== undefined && isTerminalWorkflowRunStatus(runStatus)) {
      refuseOnTerminalRun(data, runId, runStatus);
    }

    switch (data.eventType) {
      case 'step_created': {
        const key = stepKey(runId, data.correlationId);
        if (await plan.get(key)) {
          throw new EntityConflictError(`Step "${data.correlationId}" already exists`);
        }
        const step = newStepEntity(
          runId,
          data.correlationId,
          data.eventData,
          specVersion,
          now,
          false,
        );
        plan.set(key, step);
        plan.zadd(stepsIndexKey(runId), now.getTime(), data.correlationId);
        const append = plan.append(data.correlationId, event);
        return { append, event, scrubbedEvent, step: { full: step, scrubbed: step } };
      }
      case 'step_started':
      case 'step_completed':
      case 'step_failed':
      case 'step_retrying': {
        const stepId = data.correlationId;
        const key = stepKey(runId, stepId);
        const raw = await plan.get(key);
        const existing = raw ? StepSchema.parse(compact(parseWithUint8Array<Step>(raw))) : null;
        const lazy =
          data.eventType === 'step_started' && isChildEntityCreationEvent(data) ? data : undefined;
        refuseStepEvent(data, stepId, existing, lazy !== undefined, runStatus);
        if (!existing && lazy) {
          const creation = lazy.eventData;
          const step = newStepEntity(runId, stepId, creation, specVersion, now, true);
          plan.set(key, step);
          plan.zadd(stepsIndexKey(runId), now.getTime(), stepId);
          // Before spec 9 the input lives on a synthetic step_created; a spec 9
          // run logs the step_started alone, input included.
          let started = event;
          if ((run.specVersion ?? 0) < SPEC_VERSION_SINGLE_ORCHESTRATOR) {
            plan.append(stepId, {
              eventType: 'step_created',
              runId,
              createdAt: now,
              specVersion,
              correlationId: stepId,
              eventData: { stepName: creation.stepName, input: creation.input },
            });
            const { input: _input, ...startedData } = creation;
            started = { ...event, eventData: startedData };
          }
          const append = plan.append(stepId, started);
          return { append, event: started, scrubbedEvent, step: { full: step, scrubbed: step } };
        }
        if (!existing) throw new Error(`Step "${stepId}" passed validation while missing`);
        const updated = { ...existing, ...stepUpdateFields(data, existing, now), updatedAt: now };
        const { input: _input, output: _output, error: _error, ...scrubbed } = updated;
        plan.set(key, updated, scrubbed);
        const append = plan.append(stepId, event, scrubbedEvent);
        return { append, event, scrubbedEvent, step: { full: updated, scrubbed } };
      }
      case 'wait_created': {
        const key = waitKey(runId, data.correlationId);
        if (await plan.get(key)) {
          throw new EntityConflictError(`Wait "${data.correlationId}" already exists`);
        }
        const wait = newWaitEntity(
          runId,
          data.correlationId,
          data.eventData.resumeAt,
          specVersion,
          now,
        );
        plan.set(key, wait);
        plan.zadd(waitsIndexKey(runId), now.getTime(), data.correlationId);
        const append = plan.append(data.correlationId, event);
        return { append, event, scrubbedEvent, wait };
      }
      case 'wait_completed': {
        const waitId = data.correlationId;
        const raw = await plan.get(waitKey(runId, waitId));
        const existing = raw ? WaitSchema.parse(compact(parseWithUint8Array<Wait>(raw))) : null;
        let wait: Record<string, unknown> | undefined;
        if ((run.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR) {
          if (!inBand) {
            throw new WorkflowWorldError('Only the run orchestrator can complete this wait', {
              status: 409,
              code: 'wait-completion-in-band-only',
            });
          }
          // Decided from the log, so it lands after the run's end deleted the wait.
          const types = await plan.types(eventsByCorrelationKey(runId, waitId));
          if (types.includes('wait_completed')) {
            throw new EntityConflictError(`Wait "${waitId}" already completed`);
          }
          if (!types.includes('wait_created')) {
            throw new WorkflowWorldError(`Wait "${waitId}" not found`, { status: 404 });
          }
        } else {
          if (!existing)
            throw new WorkflowWorldError(`Wait "${waitId}" not found`, { status: 404 });
          if (existing.status === 'completed') {
            throw new EntityConflictError(`Wait "${waitId}" already completed`);
          }
          if (isTerminalWorkflowRunStatus(run.status)) {
            throw new EntityConflictError(
              `Cannot complete wait "${waitId}" on run "${runId}" in a terminal state`,
            );
          }
        }
        if (existing) {
          wait = { ...existing, status: 'completed' as const, completedAt: now, updatedAt: now };
          plan.set(waitKey(runId, waitId), wait);
        }
        const append = plan.append(waitId, event);
        return { append, event, scrubbedEvent, ...(wait && { wait }) };
      }
      case 'run_completed':
      case 'run_failed': {
        const status = data.eventType === 'run_completed' ? 'completed' : 'failed';
        const updated = {
          ...run,
          ...terminalRunFields(data),
          status,
          completedAt: now,
          updatedAt: now,
        };
        plan.set(runKey(runId), updated);
        plan.zrem(runsByStatusKey(run.status), runId);
        plan.zadd(runsByStatusKey(status), now.getTime(), runId);
        const append = plan.append(undefined, event);
        plan.release();
        if (purgesOnFinish(runId, run.attributes)) plan.purge(purgedRun(updated, now));
        return { append, event, scrubbedEvent, run: updated };
      }
      default:
        throw new WorkflowWorldError(`Unsupported batch event "${data.eventType}"`, {
          status: 400,
        });
    }
  }

  /** Decide a rate call against its key as `commitRateEvent` does. */
  async function planRateItem(
    plan: BatchPlan,
    data: Extract<CreateEventRequest, { eventType: 'rate_created' | 'rate_acquired' }>,
    run: WorkflowRun,
    createdAt: Date,
    specVersion: number,
    index: number,
  ): Promise<PlannedItem> {
    const { runId } = plan;
    const latest = await plan.latest(eventsByCorrelationKey(runId, data.correlationId));
    const nowMs = Date.now();
    let tatKey: string | undefined;
    const readTat = async (key: string): Promise<number | undefined> => {
      tatKey = `${keyPrefix}rate:${rateKeyDigest(key)}`;
      if (!plan.rateKeys.has(tatKey)) plan.rateKeys.set(tatKey, index);
      const tat = await plan.get(tatKey);
      return tat === null ? undefined : Number(tat);
    };
    let decision: RateDecision;
    if (data.eventType === 'rate_created') {
      if (latest) throw new EntityConflictError('The rate limit call was already recorded');
      assertRateKeyAllowed(data.eventData);
      decision = decideReservation(
        data.eventData,
        await readTat(data.eventData.key),
        0,
        createdAt,
        nowMs,
      );
    } else {
      const createdSlot = parseCreatedSlot(data);
      const createdId = slotToEventId(createdSlot);
      // An event body never changes once written; the correlation guard covers the rest.
      const raw = await redis.get(eventKey(runId, createdId));
      const created = raw
        ? EventSchema.parse(compact(parseWithUint8Array<Record<string, unknown>>(raw)))
        : undefined;
      const wake = decideWake(data, createdSlot, created, latest !== createdId, nowMs);
      if (wake.kind === 'settled') {
        decision = wake.decision;
      } else {
        decision = decideReservation(
          wake.reservation,
          await readTat(wake.reservation.key),
          wake.lateWakes,
          createdAt,
          nowMs,
        );
      }
    }
    if (isTerminalWorkflowRunStatus(run.status)) {
      throw new EntityConflictError(
        `Cannot append ${data.eventType} to run "${runId}" in a terminal state`,
      );
    }
    if (decision.tatUs !== undefined && tatKey) plan.tat(tatKey, decision.tatUs);
    const event = {
      ...decision.event,
      correlationId: data.correlationId,
      runId,
      createdAt,
      specVersion,
    };
    const { eventData: _eventData, ...scrubbedEvent } = event;
    return { append: plan.append(data.correlationId, event), event, scrubbedEvent };
  }

  /**
   * `events.createBatch`: plan the batch against what it reads, then commit
   * the plan in one script that first re-checks every read. Another writer
   * moving anything the plan read replans the batch; persistent contention on
   * a rate key defers that and every later rate item (503, nothing reserved).
   */
  async function createBatch(
    runId: string,
    requests: BatchEventRequest[],
    params?: CreateEventBatchParams,
  ): Promise<EventBatchResult> {
    const groups = groupBatchRequests(requests, params);
    const inBand = params?.inBand === true;
    const fence = inBand ? String(params?.expectedSeqInBand) : '';
    const resolveData = params?.resolveData ?? 'all';
    const rateConflicts = new Map<string, number>();
    let deferFrom = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < MAX_BATCH_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(casRetryDelay(Math.min(attempt, 12)));
      const plan = new BatchPlan(runId);
      const runJson = await plan.get(runKey(runId));
      if (!runJson) throw new WorkflowRunNotFoundError(runId);
      const runSpec = parseWithUint8Array<WorkflowRun>(runJson).specVersion ?? 0;
      if (runSpec > SPEC_VERSION_RATE_LIMITS) {
        throw new RunNotSupportedError(runSpec, SPEC_VERSION_RATE_LIMITS);
      }
      if (isPreSlotSpecVersion(runSpec)) {
        throw new WorkflowWorldError(`Run "${runId}" predates event batches`, { status: 400 });
      }

      const outcomes: (PlannedItem | BatchEventItemResult)[] = [];
      const refused = new Set<string>();
      for (const group of groups) {
        if (refused.has(group.key)) {
          for (const { index } of group.items) outcomes[index] = EARLIER_POSITION_FAILED;
          continue;
        }
        if (group.items[0] && group.items[0].index >= deferFrom) {
          for (const { index } of group.items) outcomes[index] = RATE_DEFERRED;
          continue;
        }
        const restore = plan.mark();
        try {
          for (const { index, request } of group.items) {
            outcomes[index] = await planBatchItem(plan, request, index, inBand);
          }
        } catch (error: unknown) {
          restore();
          const refusal = refusedItem(error);
          refused.add(group.key);
          for (const { index } of group.items) outcomes[index] = refusal;
        }
      }

      const reply = (await scripts
        .wfApplyBatch(
          eventsIndexKey(runId),
          runKey(runId),
          hooksIndexKey(runId),
          waitsIndexKey(runId),
          stepsIndexKey(runId),
          streamsByRunKey(runId),
          `${keyPrefix}snapshot:${runId}`,
          hookResumesKey(runId),
          inBandFenceKey(runId),
          eventMirrorKey(runId),
          runExpiredKey(runId),
          JSON.stringify({ guards: [...plan.guards.values()], ops: plan.ops }),
          eventKeyPrefix(runId),
          String(Date.now()),
          hookKey(''),
          hooksByTokenKey(''),
          waitKey(runId, ''),
          stepKey(runId, ''),
          `${keyPrefix}stream:`,
          ...plan.payloads,
          fence,
        )
        .catch((err: unknown) => rethrowSuperseded(runId, err))) as
        | [0, string]
        | [1, ...(string | number)[]];

      if (reply[0] === 0) {
        const moved = reply[1];
        const from = plan.rateKeys.get(moved);
        if (from !== undefined) {
          const conflicts = (rateConflicts.get(moved) ?? 0) + 1;
          rateConflicts.set(moved, conflicts);
          if (conflicts >= RATE_DEFER_AFTER) deferFrom = Math.min(deferFrom, from);
        }
        continue;
      }

      const results: BatchEventItemResult[] = [];
      for (const outcome of outcomes) {
        if (!('append' in outcome)) {
          results.push(outcome);
          continue;
        }
        const eventId = reply[1 + outcome.append * 2];
        const scrubbed = reply[2 + outcome.append * 2] === 1;
        if (typeof eventId !== 'string') throw new Error('wfApplyBatch returned too few events');
        const stored = { ...(scrubbed ? outcome.scrubbedEvent : outcome.event), eventId };
        const [event] = await parseRunEvents(runId, [stored]);
        if (!event) throw new Error(`Batch event "${eventId}" did not parse`);
        results.push({
          status: 200,
          event: resolveEventData(event, resolveData),
          ...(outcome.step && {
            step: StepSchema.parse(compact(scrubbed ? outcome.step.scrubbed : outcome.step.full)),
          }),
          ...(outcome.wait && { wait: WaitSchema.parse(compact(outcome.wait)) }),
          ...(outcome.run && { run: WorkflowRunSchema.parse(compact(outcome.run)) }),
        });
      }
      const allocated = (reply.length - 1) / 2;
      // The report spans up to the block's first slot, which a lazy start's
      // synthetic step_created may hold rather than any item's own event.
      const first = results.find((result) => result.event)?.event;
      const blockStart = reply[1];
      const report =
        inBand && params?.eventCount !== undefined && first && typeof blockStart === 'string'
          ? await reportSkippedSlots(
              { event: { ...first, eventId: blockStart } },
              params.eventCount,
              resolveData,
            )
          : undefined;
      return {
        results,
        allocated,
        ...(report && { events: report.events, hasMore: report.hasMore }),
      };
    }
    throw new WorkflowWorldError(`Concurrent update contention on run "${runId}" batch`, {
      status: 500,
    });
  }

  const create = (async (
    runId: string | null,
    data: CreateEventRequest | RunCreatedEventRequest,
    params?: CreateEventParams,
  ): Promise<EventResult> => {
    if (
      params?.inBand &&
      data.eventType !== 'run_created' &&
      !(Number.isSafeInteger(params.expectedSeqInBand) && (params.expectedSeqInBand ?? -1) >= 0)
    ) {
      throw new WorkflowWorldError(
        'In-band writes require a run and a nonnegative expected sequence',
        { status: 400 },
      );
    }
    const result = await createImpl(runId, data, params).catch(async (err: unknown) => {
      // Entity checks run before the script's fence check; a stale writer
      // still learns it was superseded rather than the domain refusal.
      if (runId && params?.inBand && data.eventType !== 'run_created') {
        await assertInBandCurrent(runId, String(params.expectedSeqInBand));
      }
      return rethrowSuperseded(runId, err);
    });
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

  /** Up to SUBSCRIBE_PAGE slot events after `slot`, in slot order. */
  async function readAfterSlot(runId: string, slot: number): Promise<Event[]> {
    const ids = await redis.zrangebyscore(
      eventsIndexKey(runId),
      `(${slot}`,
      '+inf',
      'LIMIT',
      0,
      SUBSCRIBE_PAGE,
    );
    if (ids.length === 0) return [];
    const bodies = await redis.mget(ids.map((id) => eventKey(runId, id)));
    const values = bodies.map((body, i) => {
      if (body === null)
        throw new Error(`Event "${ids[i]}" of run "${runId}" is indexed but missing`);
      return parseWithUint8Array<Record<string, unknown>>(body);
    });
    return (await parseRunEvents(runId, values)).map((event) => resolveEventData(event, 'all'));
  }

  function subscribe(
    feed: EventFeed,
    runId: string,
    afterSlot: number,
    onEvent: (event: Event) => void,
    options?: EventsSubscribeOptions,
  ): () => void {
    let active = true;
    let ready = false;
    let reading = false;
    let pending = false;
    let slot = afterSlot;

    const fail = (error: unknown) => {
      if (!active) return;
      unsubscribe();
      options?.onError?.(error);
    };

    async function drain() {
      reading = true;
      try {
        do {
          pending = false;
          let page: Event[];
          do {
            page = await readAfterSlot(runId, slot);
            for (const event of page) {
              if (!active) return;
              if (eventIdToSlot(event.eventId) !== slot + 1) {
                throw new Error(
                  `Nonconsecutive slot ${event.eventId} after ${slot} on run "${runId}"`,
                );
              }
              slot++;
              onEvent(event);
            }
          } while (active && page.length === SUBSCRIBE_PAGE);
        } while (active && pending);
      } catch (error) {
        fail(error);
      } finally {
        reading = false;
      }
    }

    function wake() {
      pending = true;
      if (ready && !reading) void drain();
    }

    let listening: { ready: Promise<void>; stop(): void } | undefined;
    function unsubscribe() {
      active = false;
      listening?.stop();
    }

    try {
      listening = feed.listen(eventsIndexKey(runId), { onMessage: wake, onLost: fail });
    } catch (error) {
      queueMicrotask(() => fail(error));
      return unsubscribe;
    }
    // Read once SUBSCRIBE is acknowledged, so a commit between the caller's
    // read and the subscription is not missed.
    listening.ready.then(() => {
      ready = true;
      if (active) void drain();
    }, fail);
    return unsubscribe;
  }

  const { feed } = config;
  return {
    create,
    createBatch,
    ...(feed
      ? {
          subscribe: (
            runId: string,
            afterSlot: number,
            onEvent: (event: Event) => void,
            options?: EventsSubscribeOptions,
          ) => subscribe(feed, runId, afterSlot, onEvent, options),
        }
      : {}),

    async get(runId: string, eventId: string, params?: GetEventParams): Promise<Event> {
      const data = await redis.get(eventKey(runId, eventId));
      if (!data) {
        throw new WorkflowWorldError(`Event not found: ${eventId}`, {
          status: 404,
        });
      }
      const [parsed] = await parseRunEvents(runId, [
        parseWithUint8Array<Record<string, unknown>>(data),
      ]);
      return resolveEventData(parsed, params?.resolveData ?? 'all');
    },

    list: listEvents,

    async listByCorrelationId(
      params: ListEventsByCorrelationIdParams,
    ): Promise<PaginatedResponse<Event>> {
      const limit = params?.pagination?.limit ?? 100;
      const sortOrder = params.pagination?.sortOrder || 'asc';
      const fromCursor = params?.pagination?.cursor;

      // A correlation id identifies a step/hook/wait within its run, so the
      // index is scoped by run.
      const indexKey = eventsByCorrelationKey(params.runId, params.correlationId);
      const start = fromCursor
        ? await resolveCursorRank(redis, indexKey, fromCursor, sortOrder)
        : 0;
      const eventIds = await fetchEventIds(indexKey, start, limit, sortOrder);

      const eventPipeline = redis.pipeline();
      for (const eid of eventIds) {
        eventPipeline.get(eventKey(params.runId, eid));
      }
      const results = await eventPipeline.exec();

      const events = parseEventsFromPipeline(results);
      const values = events.slice(0, limit);
      const hasMore = events.length > limit;

      const resolveData = params?.resolveData ?? 'all';
      const parsed = await parseRunEvents(params.runId, values);
      return {
        data: parsed.map((event) => resolveEventData(event, resolveData)),
        cursor: parsed.at(-1)?.eventId ?? null,
        hasMore,
      };
    },
  };
}

/**
 * Create storage for workflow steps using Redis strings and sorted sets
 */
export function createStepsStorage(config: RedisStorageConfig): Storage['steps'] {
  const { redis, keyPrefix } = config;

  const stepKey = (runId: string, stepId: string) => `${keyPrefix}step:${runId}:${stepId}`;
  const stepsIndexKey = (runId: string) => `${keyPrefix}steps:by_run:${runId}`;

  return {
    get: (async (runId: string, stepId: string, params?: GetStepParams) => {
      const data = await redis.get(stepKey(runId, stepId));

      if (!data) {
        throw new WorkflowWorldError(`Step not found: ${stepId}`, {
          status: 404,
        });
      }

      const step = parseWithUint8Array<Step>(data);
      const parsed = StepSchema.parse(compact(step));
      const resolveData = params?.resolveData ?? 'all';
      return filterStepData(parsed, resolveData);
    }) as Storage['steps']['get'],

    list: (async (params: ListWorkflowRunStepsParams) => {
      const limit = params?.pagination?.limit ?? 20;
      const fromCursor = params?.pagination?.cursor;

      const indexKey = stepsIndexKey(params.runId);

      // ZREVRANGE for descending order
      const start = fromCursor ? await resolveCursorRank(redis, indexKey, fromCursor, 'desc') : 0;

      const stepIds = await redis.zrevrange(indexKey, start, start + limit);

      // Fetch all steps
      const pipeline = redis.pipeline();
      for (const sid of stepIds) {
        pipeline.get(stepKey(params.runId, sid));
      }
      const results = await pipeline.exec();

      const resolveData = params?.resolveData ?? 'all';
      const steps: (Step | StepWithoutData)[] = [];
      for (const result of results ?? []) {
        if (result?.[1]) {
          const step = parseWithUint8Array<Step>(result[1] as string);
          const parsed = StepSchema.parse(compact(step));
          steps.push(filterStepData(parsed, resolveData));
        }
      }

      const values = steps.slice(0, limit);
      const hasMore = steps.length > limit;

      return {
        data: values,
        hasMore,
        cursor: (values.at(-1) as Step | undefined)?.stepId ?? null,
      };
    }) as Storage['steps']['list'],
  };
}

/**
 * Create storage for hooks using Redis strings and sorted sets
 */
/** VM snapshots: one envelope per run, gone once the run ends. */
export function createSnapshotsStorage(
  config: RedisStorageConfig,
): NonNullable<Storage['experimental_snapshots']> {
  const { redis, keyPrefix } = config;
  const scripts = withScripts(redis);
  const snapshotKey = (runId: string) => `${keyPrefix}snapshot:${runId}`;
  const statusKey = (status: string) => `${keyPrefix}runs:by_status:${status}`;
  return {
    async save(runId, data, metadata) {
      const result = await scripts.wfSaveSnapshot(
        `${keyPrefix}run:${runId}`,
        statusKey('completed'),
        statusKey('failed'),
        statusKey('cancelled'),
        snapshotKey(runId),
        runId,
        Buffer.from(encodeSnapshotEnvelope(metadata, data)),
      );
      if (result === -1) throw new WorkflowRunNotFoundError(runId);
    },
    async load(runId) {
      const stored = await redis.getBuffer(snapshotKey(runId));
      if (!stored) return null;
      const envelope = decodeSnapshotEnvelope(
        new Uint8Array(stored.buffer, stored.byteOffset, stored.byteLength),
      );
      if (!envelope) throw new Error(`Snapshot of run "${runId}" is not a snapshot envelope`);
      return envelope;
    },
    async delete(runId) {
      await redis.del(snapshotKey(runId));
    },
  };
}

export function createHooksStorage(config: RedisStorageConfig): Storage['hooks'] {
  const { redis, keyPrefix } = config;

  const hookKeyFn = (hookId: string) => `${keyPrefix}hook:${hookId}`;
  const hooksByTokenKey = (token: string) => `${keyPrefix}hooks:by_token:${token}`;
  const hooksIndexKey = (runId: string) => `${keyPrefix}hooks:by_run:${runId}`;

  return {
    async get(hookId: string, params?: GetHookParams): Promise<Hook> {
      const data = await redis.get(hookKeyFn(hookId));
      if (!data) {
        throw new HookNotFoundError(hookId);
      }
      const hook = parseWithUint8Array<StoredHook>(data);
      // A retained hook lapses at its retention end; the key expires on the
      // server's clock, this read judges it on ours.
      if (hook.retainUntilMs !== undefined && hook.retainUntilMs <= Date.now()) {
        const runJson = await redis.get(`${keyPrefix}run:${hook.runId}`);
        const run = runJson ? parseWithUint8Array<WorkflowRun>(runJson) : undefined;
        if (ownerState(hook, run, Date.now()) === 'free') {
          throw new HookNotFoundError(hookId);
        }
      }
      const parsed = HookSchema.parse(compact(hook));
      const resolveData = params?.resolveData ?? 'all';
      return filterHookData(parsed, resolveData);
    },

    async getByToken(token: string, params?: GetHookParams): Promise<Hook> {
      const hookId = await redis.get(hooksByTokenKey(token));
      if (!hookId) {
        throw new HookNotFoundError(token);
      }
      return this.get(hookId, params);
    },

    async list(params: ListHooksParams): Promise<PaginatedResponse<Hook>> {
      const limit = params?.pagination?.limit ?? 100;
      const fromCursor = params?.pagination?.cursor;

      if (!params.runId) {
        return { data: [], cursor: null, hasMore: false };
      }

      const indexKey = hooksIndexKey(params.runId);

      // ZREVRANGE for descending order
      const start = fromCursor ? await resolveCursorRank(redis, indexKey, fromCursor, 'desc') : 0;

      const hookIds = await redis.zrevrange(indexKey, start, start + limit);

      // Fetch all hooks
      const pipeline = redis.pipeline();
      for (const hId of hookIds) {
        pipeline.get(hookKeyFn(hId));
      }
      const results = await pipeline.exec();

      const hooks: Hook[] = [];
      let run: WorkflowRun | undefined;
      let runRead = false;
      for (const result of results ?? []) {
        if (result?.[1]) {
          const hook = parseWithUint8Array<StoredHook>(result[1] as string);
          if (hook.retainUntilMs !== undefined && hook.retainUntilMs <= Date.now()) {
            if (!runRead) {
              const runJson = await redis.get(`${keyPrefix}run:${params.runId}`);
              run = runJson ? parseWithUint8Array<WorkflowRun>(runJson) : undefined;
              runRead = true;
            }
            if (ownerState(hook, run, Date.now()) === 'free') continue;
          }
          const parsed = HookSchema.parse(compact(hook));
          const filtered = filterHookData(parsed, params?.resolveData ?? 'all');
          hooks.push(filtered);
        }
      }

      const values = hooks.slice(0, limit);
      const hasMore = hooks.length > limit;

      return {
        data: values,
        cursor: values.at(-1)?.hookId ?? null,
        hasMore,
      };
    },
  };
}
