import { validateBatch, type Batch, type runBatch } from './batch.js';
import type { RatePending, RateResult } from './rate.js';
import type { prepareTransfer, Transfer, TransferRole } from './transfer.js';
import { bulkCancel } from './bulk-cancel.js';
import { requestedStart, type Candidate } from './admission.js';
import type { HookPointer } from './token.js';
import {
  EntityConflictError,
  InBandSupersededError,
  HookConflictError,
  HookForceClaimedError,
  HookNotFoundError,
  RunExpiredError,
  RunNotSupportedError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  AttributeChange,
  CreateEventParams,
  CreateEventRequest,
  Event,
  EventResult,
  ExperimentalSetAttributesResult,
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
  ResolveData,
  EventsResolveData,
  RunCreatedEventRequest,
  Step,
  StepWithoutData,
  Storage,
  WorkflowRun,
  WorkflowRunWithoutData,
} from '@workflow/world';
import {
  AttributeValidationError,
  encodeSnapshotEnvelope,
  decodeSnapshotEnvelope,
  DeleteRunsDataRequestSchema,
  type DeleteRunDataResult,
  type DeleteRunsDataRequest,
  EventSchema,
  eventIdToSlot,
  slotToEventId,
  entityResolveData,
  type EventListResponse,
  HookSchema,
  SPEC_VERSION_RATE_LIMITS,
  StepSchema,
  stripEventDataRefs,
  WorkflowRunSchema,
} from '@workflow/world';
import { parse } from '@fantasticfour/shared';
import { monotonicFactory } from 'ulid';
import type { ApplyEventFailure, ApplyEventOutcome, ApplyEventRequest } from './apply-event.js';
import type { SetAttributesOutcome } from './durable-objects/WorkflowRunDO.js';
import { compact } from './util.js';

/**
 * RPC surface of WorkflowRunDO used by the storage layer. Declared
 * structurally to avoid a circular type reference on the DO class.
 */
function resolveEvent(event: Event, mode: EventsResolveData): Event {
  const skipInput =
    mode === 'skip-step-inputs' &&
    (event.eventType === 'step_created' || event.eventType === 'step_started');
  return stripEventDataRefs(event, skipInput ? 'none' : mode);
}

export interface WorkflowRunDOStub {
  applyBatch(batch: Batch): ReturnType<typeof runBatch>;
  prepareTransfer(
    transfer: Transfer,
    role: TransferRole,
    origin?: Hook['claimedFrom'],
  ): ReturnType<typeof prepareTransfer>;
  applyTransfer(id: string): Promise<void>;
  releaseTransfer(id: string): Promise<void>;
  prepareAdmission(request: ApplyEventRequest): Promise<ApplyEventFailure | null>;
  getCandidate(): Promise<Candidate | undefined>;
  readRunRevision(includeRun: boolean): Promise<{ run: WorkflowRun | null; revision: number }>;
  awaitEvents(cursor?: string): Promise<EventListResponse>;
  awaitRun(timeoutMs: number): Promise<WorkflowRun | null>;
  saveSnapshot(bytes: Uint8Array): Promise<void>;
  loadSnapshot(): Promise<Uint8Array | null>;
  deleteSnapshot(): Promise<void>;
  getHookPointer(): Promise<HookPointer | undefined | null>;
  setHookPointer(pointer: HookPointer): Promise<void>;
  releaseHookPointer(runId: string, token: string): Promise<void>;
  pendingHookReleases(): Promise<Array<{ hookId: string; token: string }>>;
  finishHookRelease(hookId: string): Promise<void>;
  purgeData(runId: string): Promise<DeleteRunDataResult>;
  reserveRate(pending: RatePending): Promise<RateResult | null>;
  finishRate(pending: RatePending, result: RateResult | null): Promise<ApplyEventOutcome>;
  createTokenHook(token: string, request: ApplyEventRequest): Promise<ApplyEventOutcome>;
  getTokenHook(token: string): Promise<Hook | null>;
  releaseTokenHook(token: string, runId: string, hookId: string): Promise<void>;
  applyEvent(request: ApplyEventRequest): Promise<ApplyEventOutcome>;
  setAttributes(
    changes: AttributeChange[],
    options?: { allowReservedAttributes?: boolean },
  ): Promise<SetAttributesOutcome>;
  getRun(): Promise<WorkflowRun | null>;
  getHook(hookId: string): Promise<Hook | null>;
  getStep(stepId: string): Promise<Step | null>;
  getEvent(eventId: string): Promise<Event | null>;
  listEvents(params?: {
    limit?: number;
    cursor?: string;
    sortOrder?: 'asc' | 'desc';
  }): Promise<EventListResponse>;
  listSteps(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ data: Step[]; cursor: string | null; hasMore: boolean }>;
  listHooks(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ data: Hook[]; cursor: string | null; hasMore: boolean }>;
}

export interface WorkflowRunDONamespace {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): WorkflowRunDOStub;
}

export interface DurableObjectIdLike {
  toString(): string;
}

export interface CloudflareStorageConfig {
  env: {
    WORKFLOW_DB: WorkflowRunDONamespace;
    WORKFLOW_INDEX: KVNamespace;
  };
  purgeStreams?(runId: string): Promise<void>;
  deploymentId: string;
  /** Per-run event ceiling reported as `EventResult.maxEvents`. Defaults to
   * `WORKFLOW_MAX_EVENTS` or {@link DEFAULT_MAX_EVENTS_PER_RUN}. */
  maxEventsPerRun?: number;
}

/** Default per-run event ceiling. Mirrors `@workflow/world-local`. */
const DEFAULT_MAX_EVENTS_PER_RUN = 25_000;

/** Minimum page size when scanning a run's log for correlationId matches.
 * Matches are sparse, so scanning in `limit`-sized pages would cost a DO round
 * trip per few matches for small limits. */
const CORRELATION_SCAN_PAGE_SIZE = 100;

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

interface KVNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}

/**
 * Filter data based on ResolveData parameter.
 * When resolveData is 'none', strips specified keys to reduce data transfer.
 */
function filterData<T extends object>(
  data: T,
  resolveData: ResolveData | undefined,
  keysToStrip: (keyof T)[],
): T {
  if (resolveData === 'none') {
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
 * Filter hook data based on resolveData parameter
 */
function filterHookData(hook: Hook, resolveData: ResolveData): Hook {
  if (resolveData === 'none' && 'metadata' in hook) {
    const { metadata: _, ...rest } = hook;
    return { metadata: undefined, ...rest };
  }
  return hook;
}

/**
 * Convert a structured applyEvent failure back into the typed error the
 * runtime matches on (via error-name based `.is()` checks). Typed errors
 * cannot cross the DO RPC boundary intact, which is why the DO returns
 * outcome objects instead of throwing.
 */
function throwOutcomeError(
  outcome: ApplyEventFailure,
  runId: string,
  data: CreateEventRequest | RunCreatedEventRequest,
): never {
  switch (outcome.code) {
    case 'START_CONFLICT': {
      const start = requestedStart({ runId, data });
      if (!start) throw new Error('Start conflict without a start hook');
      throw new HookConflictError(start.token, outcome.conflictingRunId, { kind: 'start' });
    }
    case 'START_REJECTED':
      throw new WorkflowWorldError(outcome.message, {
        status: 400,
        code: 'START_HOOK_ADMISSION_REJECTED',
        reason: outcome.reason,
      });
    case 'START_CANCELLED':
      throw new WorkflowWorldError(outcome.message, {
        status: 409,
        code: 'START_HOOK_CANDIDATE_CANCELLED',
      });
    case 'TRANSFER_FAILED':
    case 'TRANSFER_BUSY':
      throw new WorkflowWorldError(outcome.message, { status: 503 });
    case 'VICTIM_OLD':
    case 'VICTIM_GONE':
    case 'HOOK_REDIRECT':
      throw new WorkflowWorldError(outcome.message, { status: 409 });
    case 'RATE_PENDING':
      throw new WorkflowWorldError(outcome.message, { status: 503 });
    case 'RATE_INVALID':
    case 'FENCE_INVALID':
      throw new WorkflowWorldError(outcome.message, { status: 400 });
    case 'SUPERSEDED':
      throw new InBandSupersededError(outcome.message);
    case 'WAIT_OUT_OF_BAND':
      throw new WorkflowWorldError(outcome.message, {
        status: 409,
        code: 'wait-completion-in-band-only',
      });
    case 'RUN_NOT_FOUND':
      throw new WorkflowRunNotFoundError(runId);
    case 'STEP_NOT_FOUND':
      throw new WorkflowWorldError(outcome.message, { status: 404 });
    case 'HOOK_NOT_FOUND':
      throw new HookNotFoundError(data.correlationId ?? runId);
    case 'ENTITY_CONFLICT':
      throw new EntityConflictError(outcome.message);
    case 'RUN_EXPIRED':
      throw new RunExpiredError(outcome.message);
    case 'WAIT_NOT_FOUND':
      throw new WorkflowWorldError(outcome.message, { status: 404 });
    case 'TOO_EARLY':
      throw new TooEarlyError(outcome.message, { retryAfter: outcome.retryAfterSeconds });
    case 'UNSUPPORTED_CODE_REF':
      throw new WorkflowWorldError(outcome.message, { status: 422 });
    case 'VALUE_TOO_LARGE':
      throw new RangeError(outcome.message);
    case 'ATTRIBUTE_INVALID':
      throw new AttributeValidationError(outcome.message);
    case 'RUN_NOT_SUPPORTED':
      throw new RunNotSupportedError(outcome.runSpecVersion ?? 0, SPEC_VERSION_RATE_LIMITS);
    case 'LEGACY_RUN_NOT_SUPPORTED':
      throw new WorkflowWorldError(outcome.message, { status: 422 });
  }
}

export function createStorage(config: CloudflareStorageConfig): Storage {
  const { env } = config;
  const ulid = monotonicFactory();
  const maxEventsPerRun = resolveMaxEventsPerRun(config.maxEventsPerRun);

  // Helper to get or create a DO for a run
  const getRunDO = (runId: string): WorkflowRunDOStub => {
    const id = env.WORKFLOW_DB.idFromName(runId);
    return env.WORKFLOW_DB.get(id);
  };

  async function releaseHooks(stub: WorkflowRunDOStub, effectiveRunId: string) {
    for (const released of await stub.pendingHookReleases()) {
      await getRunDO('token:' + released.token).releaseTokenHook(
        released.token,
        effectiveRunId,
        released.hookId,
      );
      await getRunDO('hook-id:' + released.hookId).releaseHookPointer(
        effectiveRunId,
        released.token,
      );
      await env.WORKFLOW_INDEX.delete('hookid:' + released.hookId);
      await stub.finishHookRelease(released.hookId);
    }
  }

  const runIndexEntry = (runId: string, run: Pick<WorkflowRun, 'createdAt' | 'status'>): string =>
    JSON.stringify({
      runId,
      createdAt: new Date(run.createdAt).toISOString(),
      status: run.status,
    });

  /**
   * Crash repair for the run index, mirroring the hook re-index path in
   * apply-event.ts: a crash between the DO commit and the KV put leaves a
   * committed run invisible to runs.list. Re-check on the run's next touch
   * and complete the partial write.
   */
  const ensureRunIndexed = async (runId: string, run: WorkflowRun): Promise<void> => {
    const key = `run:${run.workflowName}:${runId}`;
    const existing = await env.WORKFLOW_INDEX.get(key);
    if (existing !== null) return;
    await env.WORKFLOW_INDEX.put(key, runIndexEntry(runId, run));
  };

  const parseRun = (run: WorkflowRun): WorkflowRun => WorkflowRunSchema.parse(compact(run));
  const parseStep = (step: Step): Step => StepSchema.parse(compact(step));
  const parseHook = (hook: Hook): Hook => HookSchema.parse(compact(hook));
  // The write transaction validated each event. Purged rows retain just their header.
  const parseEvent = (event: Event): Event =>
    'eventData' in event ? EventSchema.parse(compact(event)) : event;

  const runsGet = async (
    runId: string,
    params?: GetWorkflowRunParams,
    indexed = false,
  ): Promise<WorkflowRun | WorkflowRunWithoutData> => {
    const stub = getRunDO(runId);
    const run = await stub.getRun();

    if (!run) {
      throw new WorkflowRunNotFoundError(runId);
    }

    if (!indexed) await ensureRunIndexed(runId, run);
    return filterData(parseRun(run), params?.resolveData, [
      'input',
      'output',
      'dynamicWorkflowCode',
    ]);
  };

  const storage: Storage = {
    experimental_snapshots: {
      save: (runId, data, metadata) =>
        getRunDO(runId).saveSnapshot(encodeSnapshotEnvelope(metadata, data)),
      async load(runId) {
        const bytes = await getRunDO(runId).loadSnapshot();
        return bytes ? decodeSnapshotEnvelope(bytes) : null;
      },
      delete: (runId) => getRunDO(runId).deleteSnapshot(),
    },
    runs: {
      get: runsGet,
      async getMany(ids, params) {
        const stubs = ids.map(getRunDO);
        for (let attempt = 0; attempt < 8; attempt++) {
          const rows = await Promise.all(stubs.map((stub) => stub.readRunRevision(true)));
          const versions = await Promise.all(stubs.map((stub) => stub.readRunRevision(false)));
          if (rows.every((row, i) => row.revision === versions[i]?.revision))
            return rows.map(
              ({ run }) =>
                run &&
                filterData(parseRun(run), params?.resolveData, [
                  'input',
                  'output',
                  'dynamicWorkflowCode',
                ]),
            );
        }
        throw new WorkflowWorldError('Run snapshot changed during bulk read', { status: 503 });
      },
      async waitForTerminalStatus(id, params) {
        const run = await getRunDO(id).awaitRun(
          params?.signal?.aborted ? 0 : (params?.timeoutMs ?? 0),
        );
        if (!run) throw new WorkflowRunNotFoundError(id);
        return filterData(parseRun(run), params?.resolveData, [
          'input',
          'output',
          'dynamicWorkflowCode',
        ]);
      },

      async list(
        params?: ListWorkflowRunsParams,
      ): Promise<PaginatedResponse<WorkflowRun | WorkflowRunWithoutData>> {
        const limit = params?.pagination?.limit ?? 20;
        const prefix = params?.workflowName ? `run:${params.workflowName}:` : 'run:';

        // Exact limit + list_complete: fetching limit+1 would advance the KV
        // cursor past the peeked key and silently drop one run per page.
        const kvList = await env.WORKFLOW_INDEX.list({
          prefix,
          limit,
          cursor: params?.pagination?.cursor,
        });

        const hasMore = !kvList.list_complete;

        const runs = await Promise.all(
          kvList.keys.map(async (key) => {
            // The index key is `run:<workflowName>:<runId>` and a runId never
            // contains a colon, so the id is already in hand. Reading the
            // entry back just to parse the same id out of its JSON cost one
            // KV read per run on every page.
            const runId = key.name.slice(key.name.lastIndexOf(':') + 1);
            if (!runId) return null;
            try {
              return await runsGet(runId, { resolveData: params?.resolveData }, true);
            } catch (error) {
              // An index entry whose run row never landed (partial create) is
              // skippable; anything else is a real failure.
              if (WorkflowRunNotFoundError.is(error)) return null;
              throw error;
            }
          }),
        );

        const filtered = runs.filter((r): r is WorkflowRun => r !== null);

        // Status filtering is best-effort within a page: it is applied after
        // KV pagination, so a page may return fewer than `limit` matches
        // while hasMore is still true.
        const statusFiltered = params?.status
          ? filtered.filter((r) =>
              Array.isArray(params.status)
                ? params.status.includes(r.status)
                : r.status === params.status,
            )
          : filtered;

        return {
          data: statusFiltered,
          cursor: hasMore ? (kvList.cursor ?? null) : null,
          hasMore,
        };
      },

      async deleteDataMany(request: DeleteRunsDataRequest) {
        const { runIds } = DeleteRunsDataRequestSchema.parse(request);
        const results: DeleteRunDataResult[] = [];
        for (const runId of runIds) {
          try {
            const result = await getRunDO(runId).purgeData(runId);
            if (result.outcome === 'deleted' || result.outcome === 'already_deleted')
              await config.purgeStreams?.(runId);
            results.push(result);
          } catch {
            results.push({ runId, outcome: 'failed', code: 'purge_failed', retryable: true });
          }
        }
        const count = (outcome: DeleteRunDataResult['outcome']) =>
          results.filter((r) => r.outcome === outcome).length;
        return {
          results,
          summary: {
            requested: results.length,
            deleted: count('deleted'),
            alreadyDeleted: count('already_deleted'),
            skipped: count('skipped'),
            notCreated: 0,
            notFound: count('not_found'),
            failed: count('failed'),
          },
        };
      },

      async experimentalSetAttributes(
        runId: string,
        changes: AttributeChange[],
        options?: { allowReservedAttributes?: boolean },
      ): Promise<ExperimentalSetAttributesResult> {
        const outcome = await getRunDO(runId).setAttributes(changes, options);
        if (!outcome.ok) {
          if (outcome.code === 'RUN_NOT_FOUND') {
            throw new WorkflowRunNotFoundError(runId);
          }
          if (outcome.code === 'RUN_NOT_SUPPORTED') {
            throw new RunNotSupportedError(outcome.runSpecVersion, SPEC_VERSION_RATE_LIMITS);
          }
          throw new AttributeValidationError(outcome.message);
        }
        return { attributes: outcome.attributes };
      },
    } as Storage['runs'],

    events: {
      subscribe(runId, afterSlot, onEvent, options) {
        let active = true;
        const follow = async () => {
          const stub = getRunDO(runId);
          let slot = afterSlot;
          while (active) {
            const page = await stub.awaitEvents(slot ? slotToEventId(slot) : undefined);
            for (const event of page.data) {
              if (!active) return;
              if (eventIdToSlot(event.eventId) !== slot + 1)
                throw new Error('Event feed has a slot gap');
              onEvent(parseEvent(event));
              slot++;
            }
          }
        };
        void follow().catch((error) => {
          if (active) options?.onError?.(error);
        });
        return () => {
          active = false;
        };
      },
      async createBatch(runId, items, params = {}) {
        const batch = { runId, items, params };
        const invalid = validateBatch(batch);
        if (invalid) throw new WorkflowWorldError(invalid, { status: 400 });
        if (!items.length) return { results: [], allocated: 0 };
        const stub = getRunDO(runId);
        for (;;) {
          const attempt = await stub.applyBatch(batch);
          if ('result' in attempt) {
            const result = attempt.result;
            const mode = params.resolveData ?? 'all';
            for (const row of result.results) {
              if (row.error !== undefined) continue;
              row.event = resolveEvent(row.event, mode);
              if (row.run)
                row.run = filterData(row.run, mode, ['input', 'output', 'dynamicWorkflowCode']);
              if (row.step) row.step = filterData(row.step, mode, ['input', 'output']);
            }
            if (result.events) result.events = result.events.map((e) => resolveEvent(e, mode));
            if (items.some((i) => ['run_completed', 'run_failed'].includes(i.event.eventType))) {
              await releaseHooks(stub, runId);
              if ((await stub.getRun())?.expiredAt) await config.purgeStreams?.(runId);
            }
            return result;
          }
          const failure = attempt.failure;
          if (failure.pending) {
            const pending = failure.pending;
            const decision = await getRunDO('rate:' + pending.call.key).reserveRate(pending);
            await stub.finishRate(pending, decision);
          } else if (failure.blockedToken) {
            await getRunDO('token:' + failure.blockedToken).getTokenHook(failure.blockedToken);
          } else throwOutcomeError(failure, runId, items[0]!.event);
        }
      },
      async create(
        runId: string | null,
        data: RunCreatedEventRequest | CreateEventRequest,
        params?: CreateEventParams & { cancelIfActive?: boolean },
      ): Promise<EventResult> {
        // For run_created events, generate a runId server-side if absent.
        let effectiveRunId: string;
        if (data.eventType === 'run_created' && (!runId || runId === '')) {
          effectiveRunId = `wrun_${ulid()}`;
        } else if (!runId) {
          throw new WorkflowWorldError('runId is required for non-run_created events', {
            status: 400,
          });
        } else {
          effectiveRunId = runId;
        }

        const stub = getRunDO(effectiveRunId);

        const request = {
          runId: effectiveRunId,
          data,
          resumeId: params?.resumeId,
          resumePayloadDigest: params?.resumePayloadDigest,
          cancelIfActive: params?.cancelIfActive,
          inBand: params?.inBand,
          expectedSeqInBand: params?.expectedSeqInBand,
          occurredAt: params?.occurredAt,
          rateRequestId: data.eventType.startsWith('rate_') ? ulid() : undefined,
          eventCount: params?.eventCount,
          skipPreload: params?.skipPreload === true,
          sinceCursor: params?.sinceCursor,
        };
        const start = requestedStart(request);
        if (start) {
          const refusal = await stub.prepareAdmission(request);
          if (refusal) throwOutcomeError(refusal, effectiveRunId, data);
        }
        const token =
          start?.token ?? (data.eventType === 'hook_created' ? data.eventData.token : undefined);
        const dispatch = () =>
          token !== undefined
            ? getRunDO('token:' + token).createTokenHook(token, request)
            : stub.applyEvent(request);
        let outcome = await dispatch();
        if (!outcome.ok && outcome.code === 'TRANSFER_BUSY' && outcome.blockedToken) {
          const blocked = outcome.blockedToken;
          await getRunDO('token:' + blocked).getTokenHook(blocked);
          outcome = await dispatch();
        }
        while (!outcome.ok && outcome.pending) {
          const pending = outcome.pending;
          const result = await getRunDO('rate:' + pending.call.key).reserveRate(pending);
          const finished = await getRunDO(pending.runId).finishRate(pending, result);
          outcome =
            request.rateRequestId && request.rateRequestId === pending.request.rateRequestId
              ? finished
              : await dispatch();
        }
        if (!outcome.ok && outcome.successor) {
          const prior = outcome.successor;
          const current = await getRunDO('token:' + prior.token).getTokenHook(prior.token);
          throw new HookForceClaimedError(
            prior.token,
            current?.runId ?? prior.runId,
            current?.hookId ?? prior.hookId,
          );
        }

        if (
          data.eventType === 'hook_disposed' ||
          ['run_cancelled', 'run_failed', 'run_completed'].includes(data.eventType)
        ) {
          await releaseHooks(stub, effectiveRunId);
        }
        if (
          outcome.ok
            ? outcome.run?.expiredAt
            : outcome.code === 'RUN_EXPIRED' && (await stub.getRun())?.expiredAt
        ) {
          await config.purgeStreams?.(effectiveRunId);
        }
        if (!outcome.ok) {
          // A duplicate run_created is the retry of a create whose KV index
          // write may have been lost to a crash after the DO commit. Repair
          // the index before rejecting so the run stays listable.
          if (outcome.code === 'ENTITY_CONFLICT' && data.eventType === 'run_created') {
            const existingRun = await stub.getRun();
            if (existingRun) {
              await ensureRunIndexed(effectiveRunId, existingRun);
            }
          }
          throwOutcomeError(outcome, effectiveRunId, data);
        }

        // KV side effects happen after the DO transaction committed; the DO
        // event log is the source of truth and can re-derive these. They are
        // independent of each other, so they go out together rather than as a
        // chain of awaits — a run with N hooks was paying 2N serial KV
        // round trips on its terminal event.
        const kvWrites: Promise<unknown>[] = [];
        if (outcome.runCreated) {
          kvWrites.push(
            env.WORKFLOW_INDEX.put(
              `run:${outcome.runCreated.workflowName}:${effectiveRunId}`,
              runIndexEntry(effectiveRunId, {
                createdAt: outcome.runCreated.createdAt,
                status: 'pending',
              }),
            ),
          );
        } else if (data.eventType === 'run_started' && outcome.run) {
          // Every run passes through run_started (first start plus replays),
          // so this is the natural next touch after a crashed index write:
          // one KV read here re-completes it. Skipped when runCreated already
          // queued the put above (resilient bootstrap).
          kvWrites.push(ensureRunIndexed(effectiveRunId, outcome.run));
        }
        if (kvWrites.length > 0) {
          await Promise.all(kvWrites);
        }

        // Honour resolveData on the create return path, matching the read
        // paths and every sibling world.
        const resolveData = params?.resolveData ?? 'all';
        const base: EventResult = {
          event: outcome.event && resolveEvent(outcome.event, resolveData),
          run:
            outcome.run &&
            filterData(outcome.run, entityResolveData(resolveData), [
              'input',
              'output',
              'dynamicWorkflowCode',
            ]),
          step:
            outcome.step &&
            filterData(outcome.step, entityResolveData(resolveData), ['input', 'output']),
          hook: outcome.hook && filterHookData(outcome.hook, entityResolveData(resolveData)),
          wait: outcome.wait,
          ...(outcome.stepCreated ? { stepCreated: true as const } : {}),
          // Server-owned per-run event ceiling; the runtime enforces it. Only
          // meaningful on run-lifecycle responses (run entity attached).
          ...(outcome.run ? { maxEvents: maxEventsPerRun } : {}),
        };
        if (!outcome.eventPage) {
          return base;
        }
        // run_started preload, sinceCursor delta, or the skipped-slot report
        // of bump-and-report; the union requires the trio together.
        return {
          ...base,
          events: outcome.eventPage.events.map((e) => resolveEvent(e, resolveData)),
          cursor: outcome.eventPage.cursor,
          hasMore: outcome.eventPage.hasMore,
        };
      },

      async get(runId: string, eventId: string, params?: GetEventParams): Promise<Event> {
        const stub = getRunDO(runId);
        const event = await stub.getEvent(eventId);

        if (!event) {
          throw new WorkflowWorldError(`Event not found: ${eventId}`, {
            status: 404,
          });
        }

        return resolveEvent(parseEvent(event), params?.resolveData ?? 'all');
      },

      async list(params: ListEventsParams): Promise<EventListResponse> {
        params.signal?.throwIfAborted();
        const { runId } = params;
        const limit = params.pagination?.limit;
        const resolveData = params?.resolveData ?? 'all';

        const stub = getRunDO(runId);
        const result = await stub.listEvents({
          limit,
          cursor: params?.pagination?.cursor || undefined,
          sortOrder: params.pagination?.sortOrder || 'asc',
        });

        return {
          maxEvents: maxEventsPerRun,
          snapshot: result.snapshot,
          data: result.data.map((e) => resolveEvent(parseEvent(e), resolveData)),
          cursor: result.cursor,
          hasMore: result.hasMore,
        };
      },

      async listByCorrelationId(
        params: ListEventsByCorrelationIdParams,
      ): Promise<PaginatedResponse<Event>> {
        const { correlationId, runId } = params;
        if (!runId) {
          // No global correlationId index exists: events live in per-run DOs,
          // so an unscoped lookup would have to fan out over every run.
          throw new WorkflowWorldError(
            'Unscoped correlationId lookup is not supported on the Cloudflare world; pass runId to scope the lookup to a single run',
            { status: 400 },
          );
        }

        const limit = params.pagination?.limit ?? 100;
        const sortOrder = params.pagination?.sortOrder || 'asc';
        const resolveData = params.resolveData ?? 'all';
        const stub = getRunDO(runId);

        // Page the run's log until `limit + 1` matches are in hand. Filtering
        // after a `limit` slice would make hasMore and the cursor describe the
        // unfiltered log, silently dropping matches at page boundaries.
        const matches: Event[] = [];
        let cursor = params.pagination?.cursor || undefined;
        for (;;) {
          const page = await stub.listEvents({
            limit: Math.max(limit, CORRELATION_SCAN_PAGE_SIZE),
            cursor,
            sortOrder,
          });
          for (const event of page.data) {
            if (event.correlationId === correlationId) matches.push(event);
          }
          // listByPrefix only yields a cursor while more entries remain, so a
          // null cursor is the exhaustion signal.
          if (matches.length > limit || page.cursor === null) break;
          cursor = page.cursor;
        }

        const data = matches.slice(0, limit);
        const hasMore = matches.length > limit;

        return {
          data: data.map((e) => resolveEvent(parseEvent(e), resolveData)),
          cursor: hasMore ? (data.at(-1)?.eventId ?? null) : null,
          hasMore,
        };
      },
    },

    steps: {
      async get(runId: string, stepId: string, params?: GetStepParams) {
        const stub = getRunDO(runId);
        const step = await stub.getStep(stepId);

        if (!step) {
          throw new WorkflowWorldError(`Step not found: ${stepId}`, {
            status: 404,
          });
        }

        return filterData(parseStep(step), params?.resolveData, ['input', 'output']);
      },

      async list(
        params: ListWorkflowRunStepsParams,
      ): Promise<PaginatedResponse<Step | StepWithoutData>> {
        const { runId } = params;
        const limit = params?.pagination?.limit ?? 20;

        const stub = getRunDO(runId);
        const result = await stub.listSteps({
          limit,
          cursor: params?.pagination?.cursor || undefined,
        });

        return {
          data: result.data.map((s) =>
            filterData(parseStep(s), params?.resolveData, ['input', 'output']),
          ),
          cursor: result.cursor,
          hasMore: result.hasMore,
        };
      },
    } as Storage['steps'],

    hooks: {
      async get(hookId: string, params?: GetHookParams) {
        let pointer = await getRunDO('hook-id:' + hookId).getHookPointer();
        if (pointer === undefined) {
          const legacy = await env.WORKFLOW_INDEX.get('hookid:' + hookId);
          pointer = legacy && legacy.length > 0 ? parse<HookPointer>(legacy) : null;
        }
        if (!pointer) throw new HookNotFoundError(hookId);
        const hook = await getRunDO('token:' + pointer.token).getTokenHook(pointer.token);
        if (!hook || hook.hookId !== hookId || hook.runId !== pointer.runId)
          throw new HookNotFoundError(hookId);
        return filterHookData(parseHook(hook), params?.resolveData ?? 'all');
      },

      async getByToken(token: string, params?: GetHookParams) {
        const hook = await getRunDO(`token:${token}`).getTokenHook(token);
        if (!hook) throw new HookNotFoundError(token);
        return filterHookData(parseHook(hook), params?.resolveData ?? 'all');
      },

      async list(params: ListHooksParams): Promise<PaginatedResponse<Hook>> {
        if (!params.runId) {
          throw new WorkflowWorldError('runId is required for listing hooks', {
            status: 400,
          });
        }
        const runId = params.runId;
        const limit = params?.pagination?.limit ?? 100;

        const stub = getRunDO(runId);
        const result = await stub.listHooks({
          limit,
          cursor: params?.pagination?.cursor || undefined,
        });

        return {
          data: result.data.map((h) => filterHookData(parseHook(h), params?.resolveData ?? 'all')),
          cursor: result.cursor,
          hasMore: result.hasMore,
        };
      },
    },
  };
  storage.runs.cancelMany = bulkCancel(storage);
  return storage;
}
