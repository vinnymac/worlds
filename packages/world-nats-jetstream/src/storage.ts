import { transferKeyPart, transferKey, driveTransfer, type Transfer } from './transfer.js';
import { checkedStart, expired, rejectStart, type Candidate } from './start-hook.js';
import { tokenIndex } from './token-index.js';
import { finishRate, planRate, type RateIntent } from './rate.js';
import { projectRun, projectStep } from './projections.js';
import { setTimeout as delay } from 'node:timers/promises';
import {
  EntityConflictError,
  InBandSupersededError,
  HookNotFoundError,
  HookConflictError,
  HookForceClaimedError,
  RunExpiredError,
  RunNotSupportedError,
  TooEarlyError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from '@workflow/errors';
import type {
  CreateEventParams,
  CreateEventRequest,
  Event,
  EventResult,
  GetEventParams,
  GetHookParams,
  GetStepParams,
  GetWorkflowRunParams,
  WaitForTerminalRunStatusParams,
  Hook,
  ListEventsByCorrelationIdParams,
  ListEventsParams,
  ListHooksParams,
  ListWorkflowRunStepsParams,
  ListWorkflowRunsParams,
  PaginatedResponse,
  EventsResolveData,
  ResolveData,
  RunCreatedEventRequest,
  Step,
  StepWithoutData,
  Storage,
  Wait,
  WorkflowRun,
  WorkflowRunWithoutData,
} from '@workflow/world';
import {
  applyAttributeChanges,
  purgesUserDataOnFinish,
  DeleteRunsDataRequestSchema,
  type DeleteRunDataResult,
  entityResolveData,
  validateAttributeEventDataSize,
  EventSchema,
  encodeSnapshotEnvelope,
  decodeSnapshotEnvelope,
  type EventListResponse,
  eventIdToSlot,
  FIRST_EVENT_SLOT,
  HookSchema,
  isStartHookId,
  isChildEntityCreationEvent,
  isRateEventType,
  isHookEventRequiringExistence,
  isLegacySpecVersion,
  isStepEventType,
  isTerminalRunEventType,
  isTerminalStepStatus,
  isTerminalWorkflowRunStatus,
  slotToEventId,
  mintedSpecVersion,
  SPEC_VERSION_CURRENT,
  SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_RATE_LIMITS,
  StepSchema,
  stripEventDataRefs,
  validateAttributeChanges,
  WaitSchema,
  WorkflowRunSchema,
} from '@workflow/world';
import type { JetStreamClient } from '@nats-io/jetstream';
import type { KV, KvEntry } from '@nats-io/kv';
import { headers as createHeaders } from '@nats-io/transport-node';
import { Kvm } from '@nats-io/kv';
import { monotonicFactory } from 'ulid';
import { parse, stringify } from '@fantasticfour/shared';
import { compact, debug } from './util.js';

interface NatsStorageConfig {
  recoverRun?(runId: string): Promise<unknown>;
  recoverToken?(token: string): Promise<void>;
  getJetStream: () => Promise<JetStreamClient>;
  keyPrefix: string;
  purgeStreams?(runId: string): Promise<void>;
  terminalRunTTLMs?: number;
  maxEventsPerRun?: number;
}

/** Default TTL for terminal runs: 30 days. */
const DEFAULT_TERMINAL_RUN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Default per-run event ceiling; mirrors the Vercel World. */
const DEFAULT_MAX_EVENTS_PER_RUN = 25_000;

/** Resolve the per-run event ceiling reported on `run_started`: explicit
 * config, then `WORKFLOW_MAX_EVENTS`, then the default. A nonsensical
 * configured value throws rather than leaving runs unbounded. */
function resolveMaxEventsPerRun(configured?: number): number {
  if (configured !== undefined) {
    if (!Number.isInteger(configured) || configured <= 0) {
      throw new Error(`maxEventsPerRun must be a positive integer, received ${configured}`);
    }
    return configured;
  }
  const raw = process.env.WORKFLOW_MAX_EVENTS;
  if (raw === undefined || raw === '') return DEFAULT_MAX_EVENTS_PER_RUN;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`WORKFLOW_MAX_EVENTS must be a positive integer, received "${raw}"`);
  }
  return parsed;
}

/**
 * Convert KV entry value to string (handles both string and Uint8Array)
 */
function kvValueToString(value: string | Uint8Array): string {
  if (typeof value === 'string') return value;
  return new TextDecoder().decode(value);
}

/**
 * Get a KV entry, treating delete/purge tombstones as absent.
 *
 * NATS KV `get()` returns the latest entry for a key even when that entry
 * is a DEL/PURGE marker, so a plain truthiness check would treat deleted
 * keys as live and then crash parsing the empty tombstone value.
 */
async function getLiveEntry(bucket: Pick<KV, 'get'>, key: string): Promise<KvEntry | null> {
  const entry = await bucket.get(key);
  if (!entry || entry.operation !== 'PUT') return null;
  return entry;
}

/**
 * Iterate the live (latest, non-deleted) entries of a bucket.
 *
 * Unlike `history()`, which yields every retained revision of every key
 * (duplicating entities once per update and resurrecting deleted entities
 * via their older PUT revisions), this yields exactly one entry per live key.
 */
async function* listLiveEntries(bucket: KV): AsyncGenerator<KvEntry> {
  // Drain the key listing before issuing any other KV requests: the keys()
  // iterator is backed by a push subscription that drops buffered keys when
  // the consumer awaits unrelated work between reads.
  const keys: string[] = [];
  const iter = await bucket.keys();
  for await (const key of iter) {
    keys.push(key);
  }
  for (const key of keys) {
    const entry = await getLiveEntry(bucket, key);
    if (entry) yield entry;
  }
}

/** Max attempts for revision-checked (CAS) update loops. */
const MAX_CAS_ATTEMPTS = 10;

/** True when a KV create/update failed because the revision precondition was
 * violated, i.e. the key already exists (create) or moved (update). */
function isWrongLastSequence(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const apiError = (err as Error & { api_error?: { err_code?: number } }).api_error;
  return apiError?.err_code === 10071 || err.message.includes('wrong last sequence');
}

/** Atomic create returning the new revision; null means the key already
 * exists. Infra errors rethrow: misreading them as "taken" would walk the
 * slot probe past real holes. */
async function tryCreateRev(bucket: KV, key: string, value: string): Promise<number | null> {
  try {
    return await bucket.create(key, value);
  } catch (err) {
    if (isWrongLastSequence(err)) return null;
    throw err;
  }
}

/** Atomic create; false means the key already exists. */
async function tryCreate(bucket: KV, key: string, value: string): Promise<boolean> {
  return (await tryCreateRev(bucket, key, value)) !== null;
}

type CasResult =
  | { type: 'updated'; value: object }
  | { type: 'unchanged'; value: object }
  | { type: 'missing' };

/**
 * Revision-checked read-modify-write (compare-and-swap).
 *
 * `mutate` receives the current live value and either returns the next value
 * (`write: true`), signals that no write is needed (`write: false`), or
 * throws a domain error. Losing a CAS race re-reads and re-validates, so
 * terminal-state guards inside `mutate` hold under concurrent writers.
 *
 * The returned value is intentionally loosely typed (`object`): callers
 * re-validate through the relevant zod schema before use.
 */
async function casMutate<T>(
  bucket: KV,
  key: string,
  mutate: (existing: T) => { write: boolean; value: object },
): Promise<CasResult> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const entry = await getLiveEntry(bucket, key);
    if (!entry) return { type: 'missing' };
    const existing = parse<T>(kvValueToString(entry.value));
    if (
      existing &&
      typeof existing === 'object' &&
      'payloadsPurged' in existing &&
      existing.payloadsPurged === true
    )
      throw new RunExpiredError('Run data has been purged');
    const result = mutate(existing);
    if (!result.write) return { type: 'unchanged', value: result.value };
    try {
      await bucket.update(key, stringify(result.value), entry.revision);
      return { type: 'updated', value: result.value };
    } catch (err) {
      if (!isWrongLastSequence(err)) throw err;
      // Lost the race: re-read and re-validate.
    }
  }
  throw new WorkflowWorldError(
    `Concurrent update on "${key}" did not settle after ${MAX_CAS_ATTEMPTS} attempts`,
    { status: 409 },
  );
}

/** Compare two fixed-width IDs (slot event ids, ULID run ids) lexicographically. */
function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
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
    const { input: _, output: __, dynamicWorkflowCode: _code, ...rest } = run;
    return { input: undefined, output: undefined, ...rest };
  }
  return run;
}

// ---------------------------------------------------------------------------
// Secondary index helpers
// ---------------------------------------------------------------------------

/**
 * Collect all keys currently stored in a KV bucket that match a given prefix
 * (which must end with the `.` key separator). Returns the key suffixes.
 *
 * The prefix is pushed down as a server-side subject filter; an empty bucket
 * or a prefix with no matches yields an empty list. Infrastructure failures
 * (connection loss, etc.) propagate; swallowing them here would silently
 * turn index lookups into empty results.
 */
async function collectIndexKeys(bucket: KV, prefix: string): Promise<string[]> {
  const results: string[] = [];
  const keys = await bucket.keys(`${prefix}>`);
  for await (const key of keys) {
    if (key.startsWith(prefix)) {
      results.push(key.slice(prefix.length));
    }
  }
  return results;
}

/** An event object as persisted (before schema validation). */
function resolveEvent(event: Event, mode: EventsResolveData): Event {
  const skipInput =
    mode === 'skip-step-inputs' &&
    (event.eventType === 'step_created' || event.eventType === 'step_started');
  return stripEventDataRefs(event, skipInput ? 'none' : mode);
}

class LostProjectionSlot extends Error {}

type Projection =
  | { target: 'run'; previousStatus: string }
  | { target: 'step' | 'wait' | 'delivery' | 'attributes' | 'creation' }
  | { target: 'hook'; token: string; hookRevision: number; tokenRevision?: number };

export interface StoredEventShape {
  resumeId?: string;
  resumePayloadDigest?: string;
  transferId?: string;
  reserved?: boolean;
  projection?: Projection;
  hookClaim?: string;
  seqInBand?: number;
  following?: StoredEventShape;
  rateIntent?: RateIntent;
  eventType: string;
  runId: string;
  eventId: string;
  createdAt: Date;
  specVersion: number;
  correlationId?: string;
  eventData?: unknown;
}

function resumeKey(runId: string, resumeId: string) {
  return runId + '.' + transferKeyPart(resumeId) + '.hook_resume';
}

/** Run prefixes group events; fixed-width slot ids sort in log order. */
function eventKey(runId: string, eventId: string): string {
  return `${runId}.${eventId}`;
}

// ---------------------------------------------------------------------------
// Runs storage
// ---------------------------------------------------------------------------

/**
 * Create storage for workflow runs using JetStream KV Store.
 *
 * Uses a secondary index bucket (`<prefix>runs_by_status`) so that
 * `runs.list({ status })` no longer requires a full bucket scan.
 */
function parseStoredEvent(event: Event & { payloadsPurged?: boolean }): Event {
  if ('payloadsPurged' in event) {
    const { payloadsPurged: _, ...header } = event;
    for (const key of ['seqInBand', 'following', 'hookClaim', 'projection', 'resumePayloadDigest'])
      Reflect.deleteProperty(header, key);
    return header;
  }
  return EventSchema.parse(compact(event));
}

function shouldPurge(run: WorkflowRun) {
  return (
    isTerminalWorkflowRunStatus(run.status) &&
    ((run.expiredAt !== undefined && new Date(run.expiredAt).getTime() <= Date.now()) ||
      purgesUserDataOnFinish(run.attributes))
  );
}

async function readRetainedRun(config: NatsStorageConfig, runs: KV, entry: KvEntry) {
  const run = parse<WorkflowRun & { purgeComplete?: boolean }>(entry.string());
  if (shouldPurge(run) && !run.purgeComplete) {
    await purgeData(config, run.runId);
    const final = await getLiveEntry(runs, run.runId);
    if (!final) throw new WorkflowRunNotFoundError(run.runId);
    return parse<WorkflowRun>(final.string());
  }
  return run;
}

async function purgeData(config: NatsStorageConfig, runId: string): Promise<DeleteRunDataResult> {
  await config.recoverRun?.(runId);
  const js = await config.getJetStream();
  const kv = new Kvm(js);
  const runs = await kv.open(config.keyPrefix + 'runs');
  const steps = await kv.open(config.keyPrefix + 'steps');
  const events = await kv.open(config.keyPrefix + 'events');
  // A subject rollup replaces all earlier revisions in the same broker write.
  async function replace(entry: KvEntry, value: object) {
    const headers = createHeaders();
    headers.set('Nats-Rollup', 'sub');
    await js.publish(`$KV.${entry.bucket}.${entry.key}`, stringify(value), {
      headers,
      expect: { lastSubjectSequence: entry.revision },
    });
  }
  let outcome: 'deleted' | 'already_deleted' = 'deleted';
  for (;;) {
    const entry = await getLiveEntry(runs, runId);
    if (!entry) return { runId, outcome: 'not_found' };
    const run = parse<WorkflowRun>(entry.string());
    if (!isTerminalWorkflowRunStatus(run.status))
      return { runId, outcome: 'skipped', reason: 'run_not_terminal', status: run.status };
    if (run.expiredAt && new Date(run.expiredAt).getTime() <= Date.now()) {
      outcome = 'already_deleted';
      break;
    }
    try {
      await replace(entry, {
        ...run,
        input: undefined,
        output: undefined,
        error: undefined,
        executionContext: undefined,
        startHook: undefined,
        dynamicWorkflowCode: undefined,
        expiredAt: new Date(),
      });
      break;
    } catch (error) {
      if (!isWrongLastSequence(error)) throw error;
    }
  }
  for (const bucket of [steps, events]) {
    for (const suffix of await collectIndexKeys(bucket, runId + '.')) {
      for (;;) {
        const entry = await getLiveEntry(bucket, runId + '.' + suffix);
        if (!entry) break;
        const row = parse<Record<string, unknown>>(entry.string());
        if (row.payloadsPurged === true) break;
        if (
          bucket === events &&
          row.eventType === 'hook_created' &&
          typeof row.correlationId === 'string'
        ) {
          const hooks = await kv.open(config.keyPrefix + 'hooks');
          const hook = await hooks.get(row.correlationId);
          if (hook && hook.operation !== 'PUT')
            await hooks.purge(row.correlationId, { previousSeq: hook.revision });
        }
        for (const field of [
          'input',
          'output',
          'error',
          'eventData',
          'projection',
          'hookClaim',
          'following',
        ])
          delete row[field];
        try {
          await replace(entry, { ...row, payloadsPurged: true });
          break;
        } catch (error) {
          if (!isWrongLastSequence(error)) throw error;
        }
      }
    }
  }
  await createSnapshotsStorage(config).delete(runId);
  await config.purgeStreams?.(runId);
  for (;;) {
    const entry = await getLiveEntry(runs, runId);
    if (!entry) return { runId, outcome: 'not_found' };
    const run = parse<WorkflowRun & { purgeComplete?: boolean }>(entry.string());
    if (run.purgeComplete) break;
    try {
      await replace(entry, { ...run, purgeComplete: true });
      break;
    } catch (error) {
      if (!isWrongLastSequence(error)) throw error;
    }
  }
  return { runId, outcome };
}

export function createSnapshotsStorage(
  config: NatsStorageConfig,
): NonNullable<Storage['experimental_snapshots']> {
  let snapshots: Promise<KV> | undefined;
  const bucket = () =>
    (snapshots ??= config
      .getJetStream()
      .then((js) => new Kvm(js).create(config.keyPrefix + 'snapshots', { history: 1 })));
  return {
    async save(runId, data, metadata) {
      const target = await bucket();
      const runs = await new Kvm(await config.getJetStream()).open(config.keyPrefix + 'runs');
      const bytes = encodeSnapshotEnvelope(metadata, data);
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        const prior = await target.get(runId);
        const entry = await getLiveEntry(runs, runId);
        if (!entry) throw new WorkflowRunNotFoundError(runId);
        if (isTerminalWorkflowRunStatus(parse<WorkflowRun>(entry.string()).status))
          throw new RunExpiredError('Cannot snapshot a terminal run');
        try {
          await target.put(runId, bytes, { previousSeq: prior?.revision ?? 0 });
          return;
        } catch (error) {
          if (!isWrongLastSequence(error)) throw error;
        }
      }
      throw new WorkflowWorldError('Snapshot write contention', { status: 503 });
    },
    async load(runId) {
      const entry = await getLiveEntry(await bucket(), runId);
      if (!entry) return null;
      const bytes = entry.value;
      if (typeof bytes === 'string') throw new Error('Invalid snapshot encoding');
      return decodeSnapshotEnvelope(new Uint8Array(bytes));
    },
    async delete(runId) {
      await (await bucket()).purge(runId);
    },
  };
}

export function createRunsStorage(config: NatsStorageConfig): Storage['runs'] {
  const { getJetStream, keyPrefix } = config;
  let runsBucket: KV;
  let runsByStatusBucket: KV;

  let bucketsReady: Promise<void> | undefined;
  const initBuckets = () =>
    (bucketsReady ??= (async () => {
      const jetstream = await getJetStream();
      runsBucket = await new Kvm(jetstream).create(`${keyPrefix}runs`, {
        history: 10,
      });
      runsByStatusBucket = await new Kvm(jetstream).create(`${keyPrefix}runs_by_status`, {
        history: 1,
      });
    })());

  const experimentalSetAttributes: NonNullable<
    Storage['runs']['experimentalSetAttributes']
  > = async (runId, changes, options) => {
    await initBuckets();
    let attributes: Record<string, string> = {};
    const result = await casMutate<WorkflowRun>(runsBucket, runId, (existing) => {
      // Same newer-spec refusal as the event path: this world must not
      // mutate a run it cannot fully read.
      if (existing.specVersion !== undefined && existing.specVersion > SPEC_VERSION_RATE_LIMITS) {
        throw new RunNotSupportedError(existing.specVersion, SPEC_VERSION_RATE_LIMITS);
      }
      const currentAttributes = existing.attributes ?? {};
      validateAttributeChanges(changes, {
        existingKeys: Object.keys(currentAttributes),
        allowReservedAttributes: options?.allowReservedAttributes === true,
      });
      attributes = applyAttributeChanges(currentAttributes, changes);
      return {
        write: true,
        value: { ...existing, attributes, updatedAt: new Date() },
      };
    });
    if (result.type === 'missing') {
      throw new WorkflowRunNotFoundError(runId);
    }
    return { attributes };
  };

  const get = (async (id: string, params?: GetWorkflowRunParams) => {
    await initBuckets();
    await config.recoverRun?.(id);
    const entry = await getLiveEntry(runsBucket, id);
    if (!entry) {
      // Core matches this by name (WorkflowRunNotFoundError.is) to drive
      // run.exists() and pollReturnValue's not-found retry tolerance.
      throw new WorkflowRunNotFoundError(id);
    }
    const run = await readRetainedRun(config, runsBucket, entry);
    const parsed = WorkflowRunSchema.parse(compact(run));
    const resolveData = params?.resolveData ?? 'all';
    return filterRunData(parsed, resolveData);
  }) as Storage['runs']['get'];

  function getMany(
    ids: readonly string[],
    params: GetWorkflowRunParams & { resolveData: 'none' },
  ): Promise<(WorkflowRunWithoutData | null)[]>;
  function getMany(
    ids: readonly string[],
    params?: GetWorkflowRunParams & { resolveData?: 'all' },
  ): Promise<(WorkflowRun | null)[]>;
  function getMany(
    ids: readonly string[],
    params?: GetWorkflowRunParams,
  ): Promise<(WorkflowRun | WorkflowRunWithoutData | null)[]>;
  async function getMany(ids: readonly string[], params?: GetWorkflowRunParams) {
    if (!ids.length) return [];
    await initBuckets();
    const manager = await (await getJetStream()).jetstreamManager();
    const bucket = keyPrefix + 'runs';
    const read = async (id: string) => {
      if (!/^[a-zA-Z0-9_=/.-]+$/.test(id)) throw new Error('Invalid run key');
      return manager.streams.getMessage('KV_' + bucket, {
        last_by_subj: '$KV.' + bucket + '.' + id,
      });
    };
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const rows = await Promise.all(ids.map(read));
      const runs = await Promise.all(
        rows.map(async (row) => {
          if (!row || ['PURGE', 'DEL'].includes(row.header.get('KV-Operation'))) return null;
          const run = parse<WorkflowRun & { purgeComplete?: boolean }>(
            new TextDecoder().decode(row.data),
          );
          if (shouldPurge(run) && !run.purgeComplete) await purgeData(config, run.runId);
          return filterRunData(WorkflowRunSchema.parse(compact(run)), params?.resolveData ?? 'all');
        }),
      );
      const checked = await Promise.all(ids.map(read));
      if (rows.every((row, i) => row?.seq === checked[i]?.seq)) return runs;
    }
    throw new WorkflowWorldError('Run snapshot changed during bulk read', { status: 503 });
  }

  function waitForTerminalStatus(
    id: string,
    params: WaitForTerminalRunStatusParams & { resolveData: 'none' },
  ): Promise<WorkflowRunWithoutData>;
  function waitForTerminalStatus(
    id: string,
    params?: WaitForTerminalRunStatusParams & { resolveData?: 'all' },
  ): Promise<WorkflowRun>;
  function waitForTerminalStatus(
    id: string,
    params?: WaitForTerminalRunStatusParams,
  ): Promise<WorkflowRun | WorkflowRunWithoutData>;
  async function waitForTerminalStatus(id: string, params?: WaitForTerminalRunStatusParams) {
    const deadline = Date.now() + Math.min(params?.timeoutMs ?? 0, 30000);
    const current = await get(id, params);
    if (
      isTerminalWorkflowRunStatus(current.status) ||
      Date.now() >= deadline ||
      params?.signal?.aborted
    )
      return current;
    const watch = await runsBucket.watch({ key: id });
    const stop = () => watch.stop();
    const timer = setTimeout(stop, Math.max(0, deadline - Date.now()));
    params?.signal?.addEventListener('abort', stop, { once: true });
    try {
      if (params?.signal?.aborted) stop();
      for await (const entry of watch) {
        if (
          entry.operation !== 'PUT' ||
          isTerminalWorkflowRunStatus(parse<WorkflowRun>(entry.string()).status)
        )
          break;
      }
    } finally {
      clearTimeout(timer);
      params?.signal?.removeEventListener('abort', stop);
      stop();
    }
    return get(id, params);
  }
  return {
    get,
    waitForTerminalStatus,
    getMany,

    list: (async (params?: ListWorkflowRunsParams) => {
      await initBuckets();
      const limit = params?.pagination?.limit ?? 20;
      const resolveData = params?.resolveData ?? 'all';

      let candidateRunIds: string[] | null = null;

      // If filtering by status, use the secondary index for a fast lookup
      if (params?.status) {
        const statuses = Array.isArray(params.status) ? params.status : [params.status];
        const matches = await Promise.all(
          statuses.map((status) => collectIndexKeys(runsByStatusBucket, `${status}.`)),
        );
        candidateRunIds = [...new Set(matches.flat())];
      }

      const runs: (WorkflowRun | WorkflowRunWithoutData)[] = [];

      if (candidateRunIds !== null) {
        // Fetch each run by primary key
        for (const runId of candidateRunIds) {
          try {
            const entry = await getLiveEntry(runsBucket, runId);
            if (!entry) continue;

            const run = await readRetainedRun(config, runsBucket, entry);

            const nameMatches = !params?.workflowName || run.workflowName === params.workflowName;
            if (
              nameMatches &&
              (Array.isArray(params?.status)
                ? params.status.includes(run.status)
                : params?.status === run.status)
            ) {
              const parsed = WorkflowRunSchema.parse(compact(run));
              runs.push(filterRunData(parsed, resolveData));
            }
          } catch {
            // Run may have been deleted between index read and primary fetch
            debug(`Stale index entry for run ${runId}, skipping`);
          }
        }
      } else {
        // No status filter: fall back to a scan of live entries
        for await (const entry of listLiveEntries(runsBucket)) {
          const run = await readRetainedRun(config, runsBucket, entry);

          const statusMatches = !params?.status || run.status === params.status;
          const nameMatches = !params?.workflowName || run.workflowName === params.workflowName;

          if (statusMatches && nameMatches) {
            const parsed = WorkflowRunSchema.parse(compact(run));
            runs.push(filterRunData(parsed, resolveData));
          }
        }
      }

      // Sort by runId descending (monotonic ULIDs; matches world-postgres)
      runs.sort((a, b) => compareIds(b.runId, a.runId));

      // Apply cursor-based pagination
      let startIdx = 0;
      if (params?.pagination?.cursor) {
        const cursorIdx = runs.findIndex((r) => r.runId === params.pagination!.cursor);
        if (cursorIdx !== -1) {
          startIdx = cursorIdx + 1;
        }
      }

      const values = runs.slice(startIdx, startIdx + limit);
      const hasMore = startIdx + limit < runs.length;

      return {
        data: values,
        hasMore,
        cursor: values.at(-1)?.runId ?? null,
      };
    }) as Storage['runs']['list'],

    async deleteDataMany(request) {
      const { runIds } = DeleteRunsDataRequestSchema.parse(request);
      const results: DeleteRunDataResult[] = [];
      for (const runId of runIds) {
        try {
          results.push(await purgeData(config, runId));
        } catch {
          results.push({ runId, outcome: 'failed', code: 'purge_failed', retryable: true });
        }
      }
      const count = (outcome: DeleteRunDataResult['outcome']) =>
        results.filter((r) => r.outcome === outcome).length;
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
    experimentalSetAttributes,
  };
}

// ---------------------------------------------------------------------------
// Events storage
// ---------------------------------------------------------------------------

/** Bound on slot probes for one append. Each losing probe means another
 * writer committed that slot, so the bound is only reachable under
 * pathological sustained contention. */
const MAX_SLOT_PROBES = 4096;

/** Claim-arbitration states; anything else stored in a claim is the
 * committed creation event's id. */
const CLAIM_PENDING = 'pending';
const CLAIM_HEALING = 'healing';
const CLAIM_POLL_INTERVAL_MS = 25;
const CLAIM_POLL_TIMEOUT_MS = 3_000;

/** Buckets backing one run's slot-numbered event log. */
export interface EventLogBuckets {
  events: KV;
  counts: KV;
}

/** The run's committed event count: the advisory counter, or (cold counter)
 * the max slot found in the stored log. Never overstates the log. A log
 * holding non-slot (`wevt_`) ids is a v4 legacy log and refuses loudly:
 * appending a slot id into it would silently corrupt replay order. */
export async function readEventCount(buckets: EventLogBuckets, runId: string): Promise<number> {
  const entry = await getLiveEntry(buckets.counts, runId);
  if (entry) {
    const count = Number(kvValueToString(entry.value));
    if (!Number.isInteger(count) || count < 0) {
      throw new WorkflowWorldError(`Corrupt event counter for run "${runId}"`, { status: 500 });
    }
    return count;
  }
  let max = 0;
  for (const eventId of await collectIndexKeys(buckets.events, `${runId}.`)) {
    const slot = eventIdToSlot(eventId);
    if (slot === null) {
      throw new WorkflowWorldError(
        `Run "${runId}" has a legacy (non slot-numbered) event log (found "${eventId}"); ` +
          `refusing to append slot-numbered events. Drain this run on a 4.x deployment.`,
        { status: 500 },
      );
    }
    if (slot > max) max = slot;
  }
  return max;
}

/** Advance the advisory counter to `slot`, forward-only. Best effort: the
 * committed event is the truth, a stale counter only costs probes. */
export async function advanceEventCount(
  buckets: EventLogBuckets,
  runId: string,
  slot: number,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const entry = await getLiveEntry(buckets.counts, runId);
    if (!entry) {
      if (await tryCreate(buckets.counts, runId, `${slot}`)) return;
      continue;
    }
    const current = Number(kvValueToString(entry.value));
    if (Number.isInteger(current) && current >= slot) return;
    try {
      await buckets.counts.update(runId, `${slot}`, entry.revision);
      return;
    } catch (err) {
      if (!isWrongLastSequence(err)) throw err;
    }
  }
  debug(`event counter for ${runId} not advanced to ${slot}; next append re-probes`);
}

/**
 * Append an event at the next free slot of the run's log.
 *
 * The slot is taken by the same KV `create()` that lands the event: the
 * key `<runId>.<slotToEventId(slot)>` can be created exactly once, so two
 * concurrent appends can never share a position. A losing probe means the
 * store advanced; the loser takes the next position, keeping the log dense
 * from slot 1 (the probe start never exceeds the committed count + 1).
 *
 * `ensureOwnership` is the creation-claim fence: it is re-checked before
 * every commit attempt, and a false answer aborts with null so a writer
 * resuming from a long stall adopts the healer's event instead of
 * appending a duplicate.
 */
export async function appendEventAtNextSlot(
  buckets: EventLogBuckets,
  event: Omit<StoredEventShape, 'eventId'>,
): Promise<StoredEventShape>;
export async function appendEventAtNextSlot(
  buckets: EventLogBuckets,
  event: Omit<StoredEventShape, 'eventId'>,
  ensureOwnership: (() => Promise<boolean>) | undefined,
  admitSlot?: (slot: number) => Promise<boolean>,
): Promise<StoredEventShape | null>;
export async function appendEventAtNextSlot(
  buckets: EventLogBuckets,
  event: Omit<StoredEventShape, 'eventId'>,
  ensureOwnership?: () => Promise<boolean>,
  admitSlot?: (slot: number) => Promise<boolean>,
): Promise<StoredEventShape | null> {
  const start = (await readEventCount(buckets, event.runId)) + FIRST_EVENT_SLOT;
  for (let slot = start; slot < start + MAX_SLOT_PROBES; slot++) {
    if (ensureOwnership && !(await ensureOwnership())) return null;
    const eventId = slotToEventId(slot);
    const stored: StoredEventShape = { ...event, eventId };
    // A lost slot restarts admission against the longer immutable prefix.
    if (admitSlot && !(await admitSlot(slot))) return null;
    if (await tryCreate(buckets.events, eventKey(event.runId, eventId), stringify(stored))) {
      await advanceEventCount(buckets, event.runId, slot);
      return stored;
    }
  }
  throw new WorkflowWorldError(
    `Slot contention on run "${event.runId}" did not settle after ${MAX_SLOT_PROBES} probes`,
    { status: 409 },
  );
}

/** Locate an already-committed creation event for (eventType, correlationId)
 * in the run's log. Bounded by the log length; only used on the rare heal
 * and adopt paths. Non-slot (legacy) ids are skipped: legacy logs never
 * participate in claim arbitration. */
export async function findCreationEvent(
  buckets: EventLogBuckets,
  runId: string,
  eventType: string,
  correlationId: string | undefined,
): Promise<StoredEventShape | null> {
  const eventIds = (await collectIndexKeys(buckets.events, `${runId}.`))
    .filter((id) => eventIdToSlot(id) !== null)
    .sort(compareIds);
  for (const eventId of eventIds) {
    const entry = await getLiveEntry(buckets.events, eventKey(runId, eventId));
    if (!entry) continue;
    const event = parse<StoredEventShape>(kvValueToString(entry.value));
    if (event.eventType === eventType && event.correlationId === correlationId) {
      return event;
    }
  }
  return null;
}

export type CreationOutcome =
  | { type: 'appended' | 'adopted'; event: StoredEventShape }
  | { type: 'exists' };

/** Collaborators for one creation-claim arbitration. */
export interface CreationEventDeps {
  claims: KV;
  /** Commit the creation event; must return null once `ensureOwnership`
   * answers false (the claim moved and the appender must adopt). */
  append: (ensureOwnership: () => Promise<boolean>) => Promise<StoredEventShape | null>;
  /** Locate an already-committed creation event for this claim. */
  findExisting: () => Promise<StoredEventShape | null>;
  /** Read a committed event of this run by id. */
  readEvent: (eventId: string) => Promise<StoredEventShape | null>;
}

/**
 * Exactly-once gate for a creation event: the atomic claim `create()`
 * elects one appender per (runId, correlationId, eventType); everyone else
 * observes the committed event id ('exists'). A claim stuck at 'pending'
 * past the poll window means the winner crashed; one healer takes over via
 * revision CAS. The healer first scans the log and adopts an event the
 * winner already committed (a crash between append and claim resolution),
 * and every appender re-verifies its claim revision before each commit
 * attempt, so a winner resuming from a long stall adopts the healer's
 * event instead of appending a duplicate. A claim stuck at 'healing' means
 * the healer crashed too: give up with 'exists' rather than risk a
 * duplicate append.
 */
export async function ensureCreationEvent(
  claimKey: string,
  deps: CreationEventDeps,
): Promise<CreationOutcome> {
  const ownershipAt = (revision: number, state: string) => async (): Promise<boolean> => {
    const entry = await getLiveEntry(deps.claims, claimKey);
    return entry !== null && entry.revision === revision && kvValueToString(entry.value) === state;
  };

  /** The claim moved under an appender: wait for its holder to resolve it
   * to an event id, then adopt that event. */
  const adoptResolvedClaim = async (): Promise<CreationOutcome> => {
    const deadline = Date.now() + CLAIM_POLL_TIMEOUT_MS;
    for (;;) {
      const entry = await getLiveEntry(deps.claims, claimKey);
      if (!entry) return { type: 'exists' };
      const value = kvValueToString(entry.value);
      if (value !== CLAIM_PENDING && value !== CLAIM_HEALING) {
        const event = await deps.readEvent(value);
        if (!event) {
          throw new WorkflowWorldError(
            `Creation claim "${claimKey}" resolved to unreadable event "${value}"`,
            { status: 500 },
          );
        }
        return { type: 'adopted', event };
      }
      if (Date.now() >= deadline) {
        throw new WorkflowWorldError(
          `Creation claim "${claimKey}" was taken over but never resolved`,
          { status: 409 },
        );
      }
      await delay(CLAIM_POLL_INTERVAL_MS);
    }
  };

  /** Append under a held claim, then resolve the claim with a revision CAS
   * so a takeover during the append is always detected. */
  const commitAsOwner = async (revision: number, state: string): Promise<CreationOutcome> => {
    const event = await deps.append(ownershipAt(revision, state));
    if (event === null) {
      return adoptResolvedClaim();
    }
    try {
      await deps.claims.update(claimKey, event.eventId, revision);
      return { type: 'appended', event };
    } catch (err) {
      if (!isWrongLastSequence(err)) throw err;
      const resolved = await adoptResolvedClaim();
      if (resolved.type !== 'exists' && resolved.event.eventId === event.eventId) {
        return { type: 'appended', event };
      }
      throw new WorkflowWorldError(
        `Duplicate creation event on "${claimKey}": committed ${event.eventId} ` +
          `but the claim resolved elsewhere`,
        { status: 500 },
      );
    }
  };

  const createdRev = await tryCreateRev(deps.claims, claimKey, CLAIM_PENDING);
  if (createdRev !== null) {
    return commitAsOwner(createdRev, CLAIM_PENDING);
  }

  let deadline = Date.now() + CLAIM_POLL_TIMEOUT_MS;
  let sawHealing = false;
  for (;;) {
    const entry = await getLiveEntry(deps.claims, claimKey);
    if (!entry) {
      // Tombstoned between create() and get() (compaction race): reject
      // rather than risk a duplicate append.
      return { type: 'exists' };
    }
    const value = kvValueToString(entry.value);
    if (value !== CLAIM_PENDING && value !== CLAIM_HEALING) {
      return { type: 'exists' };
    }
    if (value === CLAIM_HEALING && !sawHealing) {
      sawHealing = true;
      deadline = Date.now() + CLAIM_POLL_TIMEOUT_MS;
    }
    if (Date.now() >= deadline) {
      if (sawHealing) return { type: 'exists' };
      let healingRev: number;
      try {
        healingRev = await deps.claims.update(claimKey, CLAIM_HEALING, entry.revision);
      } catch (err) {
        if (!isWrongLastSequence(err)) throw err;
        continue; // another delivery moved the claim; re-read
      }
      // The winner may have appended before crashing (claim left 'pending'
      // with the event committed): adopt its event, never append a second.
      const existing = await deps.findExisting();
      if (existing) {
        try {
          await deps.claims.update(claimKey, existing.eventId, healingRev);
        } catch (err) {
          if (!isWrongLastSequence(err)) throw err;
          const latest = await getLiveEntry(deps.claims, claimKey);
          const latestValue = latest ? kvValueToString(latest.value) : null;
          if (latestValue !== existing.eventId) {
            throw new WorkflowWorldError(
              `Creation claim "${claimKey}" diverged during heal: ` +
                `found ${existing.eventId}, claim holds ${String(latestValue)}`,
              { status: 500 },
            );
          }
        }
        return { type: 'adopted', event: existing };
      }
      return commitAsOwner(healingRev, CLAIM_HEALING);
    }
    await delay(CLAIM_POLL_INTERVAL_MS);
  }
}

/**
 * Create storage for workflow events using JetStream KV Store
 */
export function createEventsStorage(config: NatsStorageConfig): Storage['events'] & {
  recoverRun(runId: string): Promise<number>;
  recoverToken(token: string): Promise<void>;
} {
  const { getJetStream, keyPrefix } = config;
  const ulid = monotonicFactory();
  const maxEventsPerRun = resolveMaxEventsPerRun(config.maxEventsPerRun);

  let eventsBucket: KV;
  let runsBucket: KV;
  let stepsBucket: KV;
  let hooksBucket: KV;
  let hooksTokenBucket: Awaited<ReturnType<typeof tokenIndex>>;
  let waitsBucket: KV;
  // Secondary index buckets
  let runsByStatusBucket: KV;
  let stepsByRunBucket: KV;
  let hooksByRunBucket: KV;
  // Advisory per-run event counter: probe start for slot allocation. Only
  // advanced after a commit, so it never exceeds the true log length and a
  // stale value only costs extra probes, never density.
  let eventCountsBucket: KV;
  // Exactly-once arbiter for entity-creating events: one creation event per
  // (runId, correlationId, eventType), elected via atomic create(). The NATS
  // equivalent of world-postgres's entity-creation unique index. Also holds
  // the attr_set dedup claims.
  let creationClaimsBucket: KV;
  let projectionsBucket: KV;
  let ratesBucket: KV;
  let admissions: KV;
  let transferJournals: KV;
  let hookIdentities: KV;

  // Memoized: a caller arriving mid-init must wait for every bucket, not
  // skip init because the first bucket variable is already assigned.
  let bucketsReady: Promise<void> | undefined;
  const initBuckets = () =>
    (bucketsReady ??= (async () => {
      const jetstream = await getJetStream();
      eventsBucket = await new Kvm(jetstream).create(`${keyPrefix}events`, {
        history: 10,
      });
      runsBucket = await new Kvm(jetstream).create(`${keyPrefix}runs`, {
        history: 10,
      });
      stepsBucket = await new Kvm(jetstream).create(`${keyPrefix}steps`, {
        history: 10,
      });
      hooksBucket = await new Kvm(jetstream).create(`${keyPrefix}hooks`, {
        history: 10,
      });
      hooksTokenBucket = await tokenIndex(jetstream, keyPrefix);
      waitsBucket = await new Kvm(jetstream).create(`${keyPrefix}waits`, {
        history: 1,
      });
      // Secondary indexes
      runsByStatusBucket = await new Kvm(jetstream).create(`${keyPrefix}runs_by_status`, {
        history: 1,
      });
      stepsByRunBucket = await new Kvm(jetstream).create(`${keyPrefix}steps_by_run`, {
        history: 1,
      });
      hooksByRunBucket = await new Kvm(jetstream).create(`${keyPrefix}hooks_by_run`, {
        history: 1,
      });
      eventCountsBucket = await new Kvm(jetstream).create(`${keyPrefix}event_counts`, {
        history: 1,
      });
      hookIdentities = await new Kvm(jetstream).create(keyPrefix + 'hook_identities', {
        history: 1,
      });
      transferJournals = await new Kvm(jetstream).create(keyPrefix + 'transfers', { history: 1 });
      admissions = await new Kvm(jetstream).create(keyPrefix + 'admissions', { history: 1 });
      ratesBucket = await new Kvm(jetstream).create(keyPrefix + 'rates', { history: 1 });
      projectionsBucket = await new Kvm(jetstream).create(keyPrefix + 'projections', {
        history: 1,
      });
      creationClaimsBucket = await new Kvm(jetstream).create(`${keyPrefix}creation_claims`, {
        history: 1,
      });
    })());

  // ------------------------------------------------------------------
  // Index maintenance helpers
  // ------------------------------------------------------------------

  /** Write a run into the status index. */
  async function indexRunStatus(runId: string, status: string): Promise<void> {
    await runsByStatusBucket.put(`${status}.${runId}`, runId);
  }

  /** Move a run from one status to another in the index. */
  async function reindexRunStatus(
    runId: string,
    oldStatus: string | undefined,
    newStatus: string,
  ): Promise<void> {
    if (oldStatus && oldStatus !== newStatus) {
      await runsByStatusBucket.delete(`${oldStatus}.${runId}`);
    }
    await indexRunStatus(runId, newStatus);
  }

  /** Index a step under its run. */
  async function indexStep(runId: string, stepId: string): Promise<void> {
    await stepsByRunBucket.put(`${runId}.${stepId}`, stepId);
  }

  /** Index a hook under its run. */
  async function indexHook(runId: string, hookId: string): Promise<void> {
    await hooksByRunBucket.put(`${runId}.${hookId}`, hookId);
  }

  /** Remove a hook from the run index. */
  async function removeHookIndex(runId: string, hookId: string): Promise<void> {
    await hooksByRunBucket.delete(`${runId}.${hookId}`);
  }

  // ------------------------------------------------------------------
  // Slot allocation
  // ------------------------------------------------------------------

  const logBuckets = (): EventLogBuckets => ({ events: eventsBucket, counts: eventCountsBucket });

  /** Arbitrate one creation event through the claims bucket. */
  function ensureCreation(
    runId: string,
    claimSuffix: string,
    body: Omit<StoredEventShape, 'eventId'>,
  ): Promise<CreationOutcome> {
    const buckets = logBuckets();
    return ensureCreationEvent(`${runId}.${claimSuffix}`, {
      claims: creationClaimsBucket,
      append: (ensureOwnership) => appendEventAtNextSlot(buckets, body, ensureOwnership),
      findExisting: () => findCreationEvent(buckets, runId, body.eventType, body.correlationId),
      readEvent: async (eventId) => {
        const entry = await getLiveEntry(eventsBucket, eventKey(runId, eventId));
        return entry ? parse<StoredEventShape>(kvValueToString(entry.value)) : null;
      },
    });
  }

  /**
   * Load all events for a run via one prefix scan over the per-run keys.
   * Returned events are unsorted.
   */
  async function loadEventsForRun(runId: string): Promise<Event[]> {
    const events: Event[] = [];
    const eventIds = await collectIndexKeys(eventsBucket, `${runId}.`);
    // Batched: a serial per-event loop cost N sequential KV round trips.
    const entries = await Promise.all(
      eventIds.map((eventId) => getLiveEntry(eventsBucket, eventKey(runId, eventId))),
    );
    for (const entry of entries) {
      if (!entry) continue;
      const event = parse<Event & { rateIntent?: RateIntent }>(entry.string());
      if ('transferId' in event) {
        events.push(await get(runId, event.eventId));
        continue;
      }
      if (event.rateIntent) {
        await finishRate(eventsBucket, ratesBucket, entry, event.rateIntent, isWrongLastSequence);
        const completed = await getLiveEntry(eventsBucket, entry.key);
        if (!completed) continue;
        events.push(parse<Event>(completed.string()));
      } else events.push(event);
    }
    const entry = await getLiveEntry(runsBucket, runId);
    if (entry && shouldPurge(await readRetainedRun(config, runsBucket, entry))) {
      for (const event of events) Reflect.deleteProperty(event, 'eventData');
      return events.map((event) => Object.assign(event, { payloadsPurged: true }));
    }
    return events;
  }

  /** The full replay page returned on `run_started`, sorted in log order. */
  async function preloadAllEvents(
    runId: string,
    resolveData: EventsResolveData,
  ): Promise<{ events: Event[]; cursor: string | null; hasMore: boolean }> {
    const eventsList = await loadEventsForRun(runId);
    eventsList.sort((a, b) => compareIds(a.eventId, b.eventId));
    const events = eventsList.map((e) => resolveEvent(parseStoredEvent(e), resolveData));
    return { events, cursor: events.at(-1)?.eventId ?? null, hasMore: false };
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
    const entries = await Promise.all(
      Array.from({ length: span }, (_, i) =>
        getLiveEntry(eventsBucket, eventKey(runId, slotToEventId(askedFor + 1 + i))),
      ),
    );
    const events: Event[] = [];
    for (const entry of entries) {
      if (!entry) continue;
      const parsed = parseStoredEvent(parse<Event>(kvValueToString(entry.value)));
      events.push(resolveEvent(parsed, resolveData));
    }
    return {
      ...result,
      events,
      cursor: null,
      hasMore: events.length < span,
    };
  }

  async function projectWaitCompletion(runId: string, correlationId: string, committedAt: Date) {
    const result = await casMutate<Wait>(waitsBucket, runId + '.' + correlationId, (existing) => ({
      write: existing.status !== 'completed',
      value:
        existing.status === 'completed'
          ? existing
          : {
              ...existing,
              status: 'completed',
              completedAt: committedAt,
              updatedAt: committedAt,
            },
    }));
    return result.type === 'missing' ? undefined : WaitSchema.parse(compact(result.value));
  }

  async function releaseHookToken(token: string, hookId: string) {
    const owner = await getLiveEntry(hooksTokenBucket, token);
    if (owner?.string() === hookId) {
      try {
        await hooksTokenBucket.delete(token, { previousSeq: owner.revision });
      } catch (error) {
        if (!isWrongLastSequence(error)) throw error;
      }
    }
  }

  // Helper: Clean up hooks when run reaches terminal status
  async function cleanupHooks(runId: string): Promise<void> {
    await initBuckets();

    const hookIds = await collectIndexKeys(hooksByRunBucket, `${runId}.`);
    for (const hookId of hookIds) {
      const entry = await getLiveEntry(hooksBucket, hookId);
      if (entry) {
        const hook = parse<Hook>(entry.string());
        if (hook.runId === runId) {
          if (hook.tokenRetentionUntil && +new Date(hook.tokenRetentionUntil) > Date.now())
            continue;
          await releaseHookToken(hook.token, hookId);
          try {
            await hooksBucket.purge(hookId, { previousSeq: entry.revision });
          } catch (error) {
            if (!isWrongLastSequence(error)) throw error;
          }
        }
      }
      await removeHookIndex(runId, hookId);
    }
  }

  // Helper: Clean up wait entities when run reaches terminal status
  async function cleanupWaits(runId: string): Promise<void> {
    await initBuckets();
    const correlationIds = await collectIndexKeys(waitsBucket, `${runId}.`);
    for (const correlationId of correlationIds) {
      await waitsBucket.delete(`${runId}.${correlationId}`);
    }
  }

  /**
   * Handle events for legacy runs (pre-event-sourcing, specVersion <= 1).
   * Legacy runs keep their `wevt_` ULID event ids; slot allocation never
   * applies to them.
   */
  async function handleLegacyEvent(
    runId: string,
    data: CreateEventRequest | RunCreatedEventRequest,
    currentRun: { status: string; specVersion?: number },
    params?: { resolveData?: EventsResolveData },
  ): Promise<EventResult> {
    await initBuckets();
    const resolveData = params?.resolveData ?? 'all';
    const eventId = `wevt_${ulid()}`;

    switch (data.eventType) {
      case 'run_cancelled': {
        const entry = await getLiveEntry(runsBucket, runId);
        if (entry) {
          const existingData = kvValueToString(entry.value);
          const existing = parse<WorkflowRun>(existingData);
          const now = new Date();
          const updatedRun = {
            ...existing,
            status: 'cancelled' as const,
            completedAt: now,
            updatedAt: now,
          };
          await runsBucket.put(runId, stringify(updatedRun));
          await reindexRunStatus(runId, currentRun.status, 'cancelled');
          await cleanupHooks(runId);

          const parsed = WorkflowRunSchema.parse(compact(updatedRun));
          return {
            run: filterRunData(parsed, entityResolveData(resolveData)) as WorkflowRun,
          };
        }
        return {};
      }

      case 'wait_completed':
      case 'hook_received': {
        // Identity guard: a legacy (wevt_) event must never land in a
        // slot-numbered log; mixed identities silently corrupt replay order.
        const existingIds = await collectIndexKeys(eventsBucket, `${runId}.`);
        const slotted = existingIds.find((id) => eventIdToSlot(id) !== null);
        if (slotted !== undefined) {
          throw new WorkflowWorldError(
            `Run "${runId}" is marked legacy (specVersion ` +
              `${currentRun.specVersion ?? 'undefined'}) but its log is slot-numbered ` +
              `(found "${slotted}"); refusing to append a legacy event`,
            { status: 500 },
          );
        }
        const createdAt = new Date();
        const event: StoredEventShape = {
          ...data,
          runId,
          eventId,
          createdAt,
          specVersion: SPEC_VERSION_CURRENT,
        };

        await eventsBucket.put(eventKey(runId, eventId), stringify(event));
        const parsed = EventSchema.parse(event);
        return { event: resolveEvent(parsed, resolveData) };
      }

      default:
        throw new Error(
          `Event type '${data.eventType}' not supported for legacy runs ` +
            `(specVersion: ${currentRun.specVersion || 'undefined'}). ` +
            `Please upgrade @workflow packages.`,
        );
    }
  }

  async function hookContext(runId: string) {
    const row = await getLiveEntry(runsBucket, runId);
    if (!row) throw new WorkflowRunNotFoundError(runId);
    const owner = parse<WorkflowRun>(row.string());
    return {
      deploymentId: owner.deploymentId,
      workflowName: owner.workflowName,
      runSpecVersion: owner.specVersion,
      encryptionPublicKey: owner.encryptionPublicKey,
      nodeVersion: owner.executionContext?.nodeVersion,
      workflowCoreVersion: owner.executionContext?.workflowCoreVersion,
      traceCarrier: owner.executionContext?.traceCarrier,
    };
  }
  async function persistCreation(event: Event, ticket?: string, context?: Hook['resumeContext']) {
    const { runId, createdAt, specVersion } = event;
    // An old helper may resume after a delete. A tombstone still owns the
    // initial revision, so replay never resurrects the entity.
    async function insert(bucket: KV, key: string, value: object) {
      if (await bucket.get(key)) return;
      try {
        await bucket.put(key, stringify(value), { previousSeq: 0 });
      } catch (error) {
        if (!isWrongLastSequence(error)) throw error;
      }
    }
    const common = { runId, createdAt, updatedAt: createdAt, specVersion };
    switch (event.eventType) {
      case 'run_created': {
        const {
          deploymentId,
          workflowName,
          input,
          executionContext,
          attributes,
          dynamicWorkflowCode,
          startHook,
          encryptionPublicKey,
        } = event.eventData;
        await insert(runsBucket, runId, {
          ...common,
          deploymentId,
          workflowName,
          input,
          executionContext,
          attributes: attributes ?? {},
          dynamicWorkflowCode,
          startHook,
          encryptionPublicKey,
          status: 'pending',
        });
        if (ticket && startHook?.hookId) {
          await persistCreation(
            EventSchema.parse({
              ...common,
              eventType: 'hook_created',
              eventId: event.eventId,
              correlationId: startHook.hookId,
              eventData: { ...startHook, isWebhook: false },
            }),
            ticket,
          );
        }
        const current = await getLiveEntry(runsBucket, runId);
        if (current) await indexRunStatus(runId, parse<WorkflowRun>(current.string()).status);
        break;
      }
      case 'step_started':
      case 'step_created': {
        if (!event.eventData?.stepName) throw new Error('Missing step name');
        const { stepName, input } = event.eventData;
        const started = event.eventType === 'step_started';
        await insert(stepsBucket, runId + '.' + event.correlationId, {
          ...common,
          stepName,
          input,
          stepId: event.correlationId,
          startedAt: started ? createdAt : undefined,
          attempt: started ? 1 : 0,
          status: started ? 'running' : 'pending',
        });
        await indexStep(runId, event.correlationId);
        break;
      }
      case 'hook_created': {
        const { token, metadata, isSystem, isWebhook, tokenRetentionUntil } = event.eventData;
        await insert(hooksBucket, event.correlationId, {
          runId,
          createdAt,
          specVersion,
          token,
          metadata,
          isSystem,
          isWebhook,
          tokenRetentionUntil,
          claimedFrom: event.eventData.forceClaimedFrom,
          hookId: event.correlationId,
          ownerId: '',
          projectId: '',
          environment: '',
          resumeContext: context ?? (await hookContext(runId)),
        });
        await indexHook(runId, event.correlationId);
        const tokenEntry = await getLiveEntry(hooksTokenBucket, token);
        if (
          tokenEntry &&
          ((tokenEntry.string().startsWith('!') &&
            parse<StoredEventShape>(tokenEntry.string().slice(1)).hookClaim === ticket) ||
            (ticket === '$' + runId &&
              tokenEntry.string() === ticket &&
              isStartHookId(runId, event.correlationId)))
        ) {
          try {
            await hooksTokenBucket.update(token, event.correlationId, tokenEntry.revision);
          } catch (error) {
            if (!isWrongLastSequence(error)) throw error;
          }
        }
        break;
      }
      case 'wait_created':
        await insert(waitsBucket, runId + '.' + event.correlationId, {
          ...common,
          waitId: runId + '-' + event.correlationId,
          resumeAt: event.eventData.resumeAt,
          status: 'waiting',
        });
        break;
      default:
        throw new Error('Unexpected creation event ' + event.eventType);
    }
    const suffix = event.eventType === 'run_created' ? '__run__' : event.correlationId;
    await tryCreate(
      creationClaimsBucket,
      runId +
        '.' +
        suffix +
        '.' +
        (event.eventType === 'step_started' ? 'step_created' : event.eventType),
      event.eventId,
    );
  }

  async function applyProjection(
    stored: StoredEventShape,
    slot: number,
    context?: Hook['resumeContext'],
  ) {
    const projection = stored.projection;
    if (!projection) return;
    const { runId, correlationId } = stored;
    const event = EventSchema.parse(stored);
    if (projection.target === 'creation') return persistCreation(event, stored.hookClaim, context);
    if (projection.target === 'delivery') {
      if (stored.resumeId) {
        await tryCreate(creationClaimsBucket, resumeKey(runId, stored.resumeId), stored.eventId);
      }
      return;
    }
    if (projection.target === 'wait') {
      if (!correlationId) throw new Error('Missing wait id');
      await projectWaitCompletion(runId, correlationId, stored.createdAt);
      return;
    }
    if (projection.target === 'attributes') {
      if (event.eventType !== 'attr_set') throw new Error('Invalid attribute projection');
      await casMutate<WorkflowRun & { projectedSlot?: number }>(runsBucket, runId, (row) => ({
        write: (row.projectedSlot ?? 0) < slot,
        value: {
          ...row,
          attributes: applyAttributeChanges(row.attributes ?? {}, event.eventData.changes),
          updatedAt: event.createdAt,
          projectedSlot: slot,
        },
      }));
      return;
    }
    if (projection.target === 'hook') {
      if (event.eventType === 'hook_disposed' && event.eventData?.forceClaimedBy) {
        await tryCreate(
          creationClaimsBucket,
          runId + '.' + correlationId + '.redirect',
          stringify({ ...event.eventData.forceClaimedBy, token: projection.token }),
        );
      }
      if (!correlationId) throw new Error('Missing hook id in projection');
      const entry = await getLiveEntry(hooksBucket, correlationId);
      if (entry?.revision === projection.hookRevision) {
        const hook = parse<Hook>(entry.string());
        if (hook.runId === runId && hook.token === projection.token) {
          try {
            await hooksBucket.purge(correlationId, { previousSeq: entry.revision });
          } catch (error) {
            if (!isWrongLastSequence(error)) throw error;
          }
        }
      }
      if (projection.tokenRevision !== undefined) {
        try {
          await hooksTokenBucket.delete(projection.token, {
            previousSeq: projection.tokenRevision,
          });
        } catch (error) {
          if (!isWrongLastSequence(error)) throw error;
        }
      }
      await removeHookIndex(runId, correlationId);
      return;
    }
    const isRun = projection.target === 'run';
    const bucket = isRun ? runsBucket : stepsBucket;
    const key = isRun ? runId : runId + '.' + correlationId;
    for (;;) {
      const entry = await getLiveEntry(bucket, key);
      if (!entry) throw new Error('Missing entity while projecting ' + stored.eventId);
      const row = parse<Record<string, unknown>>(entry.string());
      if (row.payloadsPurged === true) return;
      if (typeof row.projectedSlot === 'number' && row.projectedSlot >= slot) break;
      const projected = isRun
        ? projectRun(WorkflowRunSchema.parse(compact(row)), event)
        : projectStep(StepSchema.parse(compact(row)), event);
      try {
        await bucket.update(
          key,
          stringify({ ...row, ...projected, projectedSlot: slot }),
          entry.revision,
        );
        break;
      } catch (error) {
        if (!isWrongLastSequence(error)) throw error;
      }
    }
    if (projection.target === 'run') {
      const entry = await getLiveEntry(runsBucket, runId);
      if (!entry) throw new Error('Missing run while projecting ' + stored.eventId);
      const current = parse<WorkflowRun>(entry.string());
      await reindexRunStatus(runId, projection.previousStatus, current.status);
      if (isTerminalWorkflowRunStatus(current.status)) {
        await cleanupHooks(runId);
        await cleanupWaits(runId);
      }
    }
  }

  async function claimHookId(hookId: string, runId: string, token: string) {
    const identity = stringify({ runId, token });
    const existing = await hooksBucket.get(hookId);
    if (existing) {
      if (existing.operation !== 'PUT') return false;
      const hook = parse<Hook>(existing.string());
      if (hook.runId !== runId || hook.token !== token) return false;
    }
    if (await tryCreate(hookIdentities, hookId, identity)) return true;
    return (await getLiveEntry(hookIdentities, hookId))?.string() === identity;
  }
  function drive(plan: Transfer) {
    return driveTransfer(
      {
        journals: transferJournals,
        events: eventsBucket,
        tokens: hooksTokenBucket,
        conflict: isWrongLastSequence,
        project: applyProjection,
      },
      plan,
    );
  }
  async function helpMatchingTransfers(filter: string) {
    const keys: string[] = [];
    for await (const key of await transferJournals.keys(filter)) keys.push(key);
    for (const key of keys) {
      const entry = await getLiveEntry(transferJournals, key);
      if (entry) await drive(parse<Transfer>(entry.string()));
    }
  }
  async function helpTransfer(runId: string) {
    const part = transferKeyPart(runId);
    await helpMatchingTransfers(part + '.*.*.*');
    await helpMatchingTransfers('*.' + part + '.*.*');
  }
  // Only a completely applied prefix advances the checkpoint. A new process
  // can finish the same slot using the revision guard on each entity.
  async function recover(runId: string) {
    await helpTransfer(runId);
    const admission = await getLiveEntry(admissions, runId);
    const candidate = admission && parse<Candidate>(admission.string());
    if (candidate?.state === 'committing') {
      const key = eventKey(runId, candidate.event.eventId);
      if (!(await tryCreate(eventsBucket, key, stringify(candidate.event)))) {
        const existing = await getLiveEntry(eventsBucket, key);
        if (
          !existing ||
          parse<StoredEventShape>(existing.string()).hookClaim !== candidate.event.hookClaim
        )
          throw new Error('A different event owns the admitted slot');
      }
      await advanceEventCount(logBuckets(), runId, 1);
      try {
        await admissions.update(
          runId,
          stringify({
            state: 'accepted',
            token: candidate.token,
            tokenRevision: candidate.tokenRevision,
          }),
          admission!.revision,
        );
      } catch (error) {
        if (!isWrongLastSequence(error)) throw error;
      }
    }
    for (;;) {
      const checkpoint = await getLiveEntry(projectionsBucket, runId);
      const next = checkpoint ? Number(checkpoint.string()) + 1 : FIRST_EVENT_SLOT;
      if (!Number.isSafeInteger(next) || next < FIRST_EVENT_SLOT)
        throw new Error('Invalid projection checkpoint for ' + runId);
      const entry = await getLiveEntry(eventsBucket, eventKey(runId, slotToEventId(next)));
      if (!entry) return next;
      const stored = parse<StoredEventShape & { payloadsPurged?: boolean }>(entry.string());
      if (stored.reserved) {
        await helpTransfer(runId);
        continue;
      }
      if (stored.transferId) await helpTransfer(runId);
      if (stored.following && !stored.payloadsPurged) {
        const following = stored.following;
        if (following.runId !== runId || following.eventId !== slotToEventId(next + 1))
          throw new Error('Invalid continuation slot');
        const key = eventKey(runId, following.eventId);
        if (!(await tryCreate(eventsBucket, key, stringify(following)))) {
          const existing = await getLiveEntry(eventsBucket, key);
          if (
            !existing ||
            parse<StoredEventShape>(existing.string()).eventType !== following.eventType
          )
            throw new Error('A different event occupies the continuation slot');
        }
        await advanceEventCount(logBuckets(), runId, next + 1);
      }
      if (stored.rateIntent)
        await finishRate(eventsBucket, ratesBucket, entry, stored.rateIntent, isWrongLastSequence);
      if (!stored.payloadsPurged) await applyProjection(stored, next);
      try {
        if (checkpoint) await projectionsBucket.update(runId, String(next), checkpoint.revision);
        else await projectionsBucket.create(runId, String(next));
      } catch (error) {
        if (!isWrongLastSequence(error)) throw error;
      }
    }
  }

  async function inBandCount(runId: string, seq: number) {
    if (!seq) return 0;
    const last = await getLiveEntry(eventsBucket, eventKey(runId, slotToEventId(seq)));
    if (!last) throw new WorkflowWorldError('Run log changed during snapshot', { status: 503 });
    return parse<StoredEventShape>(last.string()).seqInBand ?? 1;
  }

  async function createCreation(body: Omit<StoredEventShape, 'eventId'>, slot: number) {
    if (body.eventType === 'run_created' && slot === 1) {
      if (!(await tryCreate(admissions, body.runId, stringify({ state: 'ordinary' })))) {
        const row = await getLiveEntry(admissions, body.runId);
        if (!row || parse<Candidate>(row.string()).state !== 'ordinary')
          rejectStart('token_mismatch');
      }
    }
    const claim =
      (body.eventType === 'run_created' ? '__run__' : body.correlationId) + '.' + body.eventType;
    const recorded = await getLiveEntry(creationClaimsBucket, body.runId + '.' + claim);
    if (recorded) {
      if (recorded.string() !== CLAIM_PENDING && recorded.string() !== CLAIM_HEALING)
        throw new EntityConflictError('Entity already created');
      if (body.specVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR)
        throw new EntityConflictError('Legacy creation claim on a fenced run');
      // Complete claims retained from versions that wrote the entity first.
      const outcome = await ensureCreation(body.runId, claim, {
        ...body,
        projection: { target: 'creation' },
      });
      if (outcome.type === 'exists') throw new EntityConflictError('Entity already created');
      await recover(body.runId);
      return EventSchema.parse(outcome.event);
    }
    const eventId = slotToEventId(slot);
    const stored = { ...body, eventId, projection: { target: 'creation' } };
    const event = EventSchema.parse(stored);
    await readEventCount(logBuckets(), body.runId);
    if (!(await tryCreate(eventsBucket, eventKey(body.runId, eventId), stringify(stored))))
      throw new LostProjectionSlot();
    await advanceEventCount(logBuckets(), body.runId, slot);
    await recover(body.runId);
    return event;
  }

  // A reservation names a single immutable slot. An occupied slot either
  // contains this ticket or permanently rules it out.
  async function finishHookClaim(token: string, record: KvEntry) {
    const stored = parse<StoredEventShape>(record.string().slice(1));
    const slot = eventIdToSlot(stored.eventId);
    const event = EventSchema.parse(stored);
    if (
      slot === null ||
      !stored.hookClaim ||
      event.eventType !== 'hook_created' ||
      event.eventData.token !== token
    )
      throw new Error('Invalid pending hook claim');
    const key = eventKey(stored.runId, stored.eventId);
    try {
      await eventsBucket.put(key, stringify(stored), { previousSeq: 0 });
    } catch (error) {
      if (!isWrongLastSequence(error)) throw error;
      const winner = await getLiveEntry(eventsBucket, key);
      if (!winner || parse<StoredEventShape>(winner.string()).hookClaim !== stored.hookClaim) {
        try {
          await hooksTokenBucket.delete(token, { previousSeq: record.revision });
        } catch (releaseError) {
          if (!isWrongLastSequence(releaseError)) throw releaseError;
        }
        return false;
      }
    }
    await advanceEventCount(logBuckets(), stored.runId, slot);
    await recover(stored.runId);
    return true;
  }

  async function recoverToken(token: string) {
    await initBuckets();
    await helpMatchingTransfers('*.*.' + transferKeyPart(token) + '.*');
    const record = await getLiveEntry(hooksTokenBucket, token);
    if (!record) return;
    if (record.string().startsWith('#')) {
      const journal = await getLiveEntry(transferJournals, record.string().slice(1));
      if (journal) await drive(parse<Transfer>(journal.string()));
      else if ((await getLiveEntry(hooksTokenBucket, token))?.revision === record.revision)
        throw new Error('Missing active transfer journal');
      return;
    }
    if (record.string().startsWith('!')) {
      await finishHookClaim(token, record);
      return;
    }
    if (record.string().startsWith('$')) {
      const id = record.string().slice(1);
      const row = await getLiveEntry(admissions, id);
      if (!row) throw new Error('Missing start candidate');
      const candidate = parse<Candidate>(row.string());
      if (candidate.state === 'pending' && !expired(id)) return;
      if (candidate.state === 'committing' || candidate.state === 'accepted') {
        if (candidate.tokenRevision !== record.revision) {
          try {
            await hooksTokenBucket.delete(token, { previousSeq: record.revision });
          } catch (error) {
            if (!isWrongLastSequence(error)) throw error;
          }
          return;
        }
        await recover(id);
        return;
      }
      if (candidate.state === 'pending') {
        try {
          await admissions.update(id, stringify({ state: 'expired', token }), row.revision);
        } catch (error) {
          if (!isWrongLastSequence(error)) throw error;
          return recoverToken(token);
        }
      }
      try {
        await hooksTokenBucket.delete(token, { previousSeq: record.revision });
      } catch (error) {
        if (!isWrongLastSequence(error)) throw error;
      }
      return;
    }
    const entity = await hooksBucket.get(record.string());
    if (entity && entity.operation !== 'PUT') {
      try {
        await hooksTokenBucket.delete(token, { previousSeq: record.revision });
      } catch (error) {
        if (!isWrongLastSequence(error)) throw error;
      }
      return;
    }
    if (entity) {
      const hook = parse<Hook>(entity.string());
      if (hook.tokenRetentionUntil && +new Date(hook.tokenRetentionUntil) <= Date.now()) {
        const run = await getLiveEntry(runsBucket, hook.runId);
        if (run && isTerminalWorkflowRunStatus(parse<WorkflowRun>(run.string()).status))
          await cleanupHooks(hook.runId);
      }
    }
  }

  async function createImpl(
    runId: string | null,
    data: CreateEventRequest | RunCreatedEventRequest,
    params?: CreateEventParams & { cancelIfActive?: boolean },
  ): Promise<EventResult> {
    await initBuckets();
    const now = params?.inBand && params.occurredAt ? params.occurredAt : new Date();
    const resolveData = params?.resolveData ?? 'all';

    // For run_created events, generate runId server-side if null or empty
    let effectiveRunId: string;
    if (data.eventType === 'run_created' && (!runId || runId === '')) {
      effectiveRunId = `wrun_${ulid()}`;
    } else if (!runId) {
      throw new Error('runId is required for non-run_created events');
    } else {
      effectiveRunId = runId;
    }

    const nextSlot = await recover(effectiveRunId);
    let projection: Projection | undefined;
    if (data.eventType === 'hook_received' && params?.resumeId) {
      const claim = await getLiveEntry(
        creationClaimsBucket,
        resumeKey(effectiveRunId, params.resumeId),
      );
      if (claim) {
        const row = await getLiveEntry(eventsBucket, eventKey(effectiveRunId, claim.string()));
        if (!row) throw new Error('Missing committed hook resume event');
        const prior = parse<Event & { resumePayloadDigest?: string }>(row.string());
        const digest = prior.resumePayloadDigest;
        if (
          prior.correlationId !== data.correlationId ||
          (digest && params.resumePayloadDigest && digest !== params.resumePayloadDigest)
        )
          throw new EntityConflictError('Resume identity already used for a different delivery');
        return { event: resolveEvent(parseStoredEvent(prior), resolveData) };
      }
    }

    if (
      (data.eventType === 'run_created' || data.eventType === 'run_started') &&
      data.eventData?.dynamicWorkflowCodeRef !== undefined
    ) {
      throw new WorkflowWorldError('This world requires inline dynamicWorkflowCode', {
        status: 422,
      });
    }
    let effectiveSpecVersion =
      data.specVersion ?? mintedSpecVersion(process.env, { inBandFence: true, rateLimits: true });

    let run: WorkflowRun | undefined;
    let step: Step | undefined;
    let wait: Wait | undefined;
    if (
      data.eventType === 'hook_received' ||
      (data.eventType === 'hook_created' && data.eventData.force)
    ) {
      const redirect = await getLiveEntry(
        creationClaimsBucket,
        effectiveRunId + '.' + data.correlationId + '.redirect',
      );
      if (redirect) {
        const next = parse<{ token: string; runId: string; hookId: string }>(redirect.string());
        await recoverToken(next.token);
        const resolved = await getLiveEntry(hooksTokenBucket, next.token);
        const owner =
          resolved &&
          !/^[#$!]/.test(resolved.string()) &&
          (await getLiveEntry(hooksBucket, resolved.string()));
        const current = owner ? parse<Hook>(owner.string()) : next;
        throw new HookForceClaimedError(next.token, current.runId, current.hookId);
      }
    }
    // Validation
    let currentRun: {
      status: string;
      specVersion?: number;
    } | null = null;

    if (data.eventType !== 'run_created') {
      const runEntry = await getLiveEntry(runsBucket, effectiveRunId);
      if (runEntry) {
        const runData = kvValueToString(runEntry.value);
        const parsed = parse<WorkflowRun>(runData);
        if (
          params?.cancelIfActive &&
          data.eventType === 'run_cancelled' &&
          isTerminalWorkflowRunStatus(parsed.status)
        )
          return { run: WorkflowRunSchema.parse(compact(parsed)) };
        if (shouldPurge(parsed)) {
          await purgeData(config, effectiveRunId);
          throw new RunExpiredError('Run data has been purged');
        }
        currentRun = {
          status: parsed.status,
          specVersion: parsed.specVersion,
        };
      }
    }

    // ============================================================
    if (params?.cancelIfActive && !currentRun) throw new WorkflowRunNotFoundError(effectiveRunId);

    effectiveSpecVersion = currentRun?.specVersion ?? effectiveSpecVersion;
    const startsRun =
      data.eventType === 'run_created' ||
      (data.eventType === 'run_started' && data.eventData?.input !== undefined);
    const requested =
      (data.eventType === 'run_created' || data.eventType === 'run_started') &&
      data.eventData?.startHook;
    if (requested && (data.eventType === 'run_created' || data.eventType === 'run_started')) {
      const start = checkedStart(effectiveRunId, requested);
      if ((data.eventType === 'run_created' || !currentRun) && expired(effectiveRunId))
        rejectStart('expired');
      const row = await getLiveEntry(admissions, effectiveRunId);
      const candidate = row && parse<Candidate>(row.string());
      if (!row || !candidate) {
        if (
          nextSlot !== 1 ||
          currentRun ||
          (await getLiveEntry(runsBucket, effectiveRunId)) ||
          (await getLiveEntry(creationClaimsBucket, effectiveRunId + '.__run__.run_created'))
        )
          rejectStart('ordinary_run');
        await tryCreate(
          admissions,
          effectiveRunId,
          stringify({ state: 'pending', token: start.token }),
        );
        throw new LostProjectionSlot();
      }
      if (candidate.state === 'ordinary') rejectStart('ordinary_run');
      if (candidate.token !== start.token) rejectStart('token_mismatch');
      if (candidate.state === 'expired') rejectStart('expired');
      if (candidate.state === 'refused')
        throw new HookConflictError(start.token, candidate.owner, { kind: 'start' });
      if (candidate.state === 'committing') throw new LostProjectionSlot();
      if (candidate.state === 'accepted') {
        const existing = await getLiveEntry(runsBucket, effectiveRunId);
        if (!existing || nextSlot === 1) throw new LostProjectionSlot();
        const accepted = WorkflowRunSchema.parse(compact(parse<object>(existing.string())));
        if (data.eventType === 'run_created')
          return {
            event: await get(effectiveRunId, slotToEventId(1), {
              resolveData: entityResolveData(resolveData),
            }),
            run: accepted,
            maxEvents: maxEventsPerRun,
          };
        if (isTerminalWorkflowRunStatus(accepted.status))
          return { run: accepted, maxEvents: maxEventsPerRun };
      } else {
        const input = data.eventData;
        if (!input || !input.workflowName || !input.deploymentId || input.input === undefined)
          rejectStart('invalid');
        validateAttributeChanges(
          Object.entries(input.attributes ?? {}).map(([key, value]) => ({ key, value })),
          { allowReservedAttributes: input.allowReservedAttributes === true },
        );
        if (params?.inBand && data.eventType === 'run_started' && params.expectedSeqInBand !== 1)
          throw new InBandSupersededError('Invalid admission fence', { seq: 0, seqInBand: 0 });
        if (!(await claimHookId(start.hookId, effectiveRunId, start.token))) rejectStart('invalid');
        const ticket = '$' + effectiveRunId;
        const stored: StoredEventShape = {
          eventType: 'run_created',
          eventId: slotToEventId(1),
          runId: effectiveRunId,
          eventData: { ...input, startHook: start },
          createdAt: now,
          specVersion: effectiveSpecVersion,
          seqInBand: 1,
          projection: { target: 'creation' },
          hookClaim: ticket,
        };
        EventSchema.parse(stored);
        await recoverToken(start.token);
        const holder = await getLiveEntry(hooksTokenBucket, start.token);
        if (!holder) {
          try {
            await hooksTokenBucket.create(start.token, ticket);
          } catch (error) {
            if (!isWrongLastSequence(error)) throw error;
          }
          throw new LostProjectionSlot();
        }
        let decision: Candidate;
        if (holder.string() === ticket) {
          decision = {
            state: 'committing',
            token: start.token,
            event: stored,
            tokenRevision: holder.revision,
          };
        } else {
          let owner: string;
          if (holder.string().startsWith('$')) owner = holder.string().slice(1);
          else {
            if (/^[#!]/.test(holder.string())) throw new LostProjectionSlot();
            const hook = await getLiveEntry(hooksBucket, holder.string());
            if (!hook) throw new LostProjectionSlot();
            owner = parse<Hook>(hook.string()).runId;
          }
          decision = { state: 'refused', token: start.token, owner };
        }
        try {
          await admissions.update(effectiveRunId, stringify(decision), row.revision);
        } catch (error) {
          if (!isWrongLastSequence(error)) throw error;
        }
        throw new LostProjectionSlot();
      }
    } else if (nextSlot === 1 && !currentRun) {
      const row = await getLiveEntry(admissions, effectiveRunId);
      const candidate = row && parse<Candidate>(row.string());
      if (candidate && candidate.state !== 'ordinary') {
        if (data.eventType === 'run_cancelled' && candidate.state === 'pending') {
          try {
            await admissions.update(
              effectiveRunId,
              stringify({ ...candidate, state: 'expired' }),
              row!.revision,
            );
          } catch (error) {
            if (!isWrongLastSequence(error)) throw error;
            throw new LostProjectionSlot();
          }
          await recoverToken(candidate.token);
          throw new WorkflowWorldError('Candidate cancelled', {
            status: 409,
            code: 'START_HOOK_CANDIDATE_CANCELLED',
          });
        }
        if (startsRun) rejectStart('token_mismatch');
        throw new WorkflowRunNotFoundError(effectiveRunId);
      }
      if (
        !startsRun &&
        !candidate &&
        data.eventType !== 'hook_received' &&
        data.eventType !== 'wait_completed'
      )
        throw new WorkflowRunNotFoundError(effectiveRunId);
    }
    const priorCount = await inBandCount(effectiveRunId, nextSlot - 1);
    const bootstrap =
      nextSlot === 1 && data.eventType === 'run_started' && data.eventData?.input !== undefined;
    if (params?.inBand && data.eventType !== 'run_created') {
      if (!Number.isSafeInteger(params.expectedSeqInBand) || (params.expectedSeqInBand ?? -1) < 0)
        throw new WorkflowWorldError('Missing or invalid expectedSeqInBand', { status: 400 });
      if (params.expectedSeqInBand !== (bootstrap ? 1 : priorCount))
        throw new InBandSupersededError('Another orchestrator has written to this run', {
          seq: nextSlot - 1,
          seqInBand: priorCount,
        });
    }
    const seqInBand = priorCount + (params?.inBand || data.eventType === 'run_created' ? 1 : 0);
    if (
      (currentRun?.specVersion ?? 0) >= SPEC_VERSION_SINGLE_ORCHESTRATOR &&
      data.eventType === 'wait_completed' &&
      !params?.inBand
    )
      throw new WorkflowWorldError('Only the orchestrator can complete a wait', {
        status: 409,
        code: 'wait-completion-in-band-only',
      });

    // RESILIENT START: Bootstrap run from run_started eventData
    // ============================================================
    if (data.eventType === 'run_started' && !currentRun && 'eventData' in data && data.eventData) {
      const runInputData = data.eventData;
      if (
        runInputData.deploymentId &&
        runInputData.workflowName &&
        runInputData.input !== undefined
      ) {
        validateAttributeChanges(
          Object.entries(runInputData.attributes ?? {}).map(([key, value]) => ({ key, value })),
          { allowReservedAttributes: runInputData.allowReservedAttributes === true },
        );
        const runCreatedBody: Omit<StoredEventShape, 'eventId'> = {
          eventType: 'run_created',
          eventData: {
            deploymentId: runInputData.deploymentId,
            workflowName: runInputData.workflowName,
            input: runInputData.input,
            executionContext: runInputData.executionContext,
            attributes: runInputData.attributes,
            allowReservedAttributes: runInputData.allowReservedAttributes,
            dynamicWorkflowCode: runInputData.dynamicWorkflowCode,
            startHook: runInputData.startHook,
            encryptionPublicKey: runInputData.encryptionPublicKey,
          },
          runId: effectiveRunId,
          createdAt: now,
          specVersion: effectiveSpecVersion,
        };
        const following: StoredEventShape = {
          eventType: 'run_started',
          runId: effectiveRunId,
          createdAt: now,
          specVersion: effectiveSpecVersion,
          eventId: slotToEventId(nextSlot + 1),
          seqInBand: 1 + (params?.inBand ? 1 : 0),
          projection: { target: 'run', previousStatus: 'pending' },
        };
        await createCreation({ ...runCreatedBody, seqInBand: 1, following }, nextSlot);
        const existing = await getLiveEntry(runsBucket, effectiveRunId);
        if (!existing) throw new WorkflowRunNotFoundError(effectiveRunId);
        const page = params?.skipPreload ? {} : await preloadAllEvents(effectiveRunId, resolveData);
        return {
          ...page,
          event: resolveEvent(EventSchema.parse(following), resolveData),
          run: WorkflowRunSchema.parse(compact(parse<object>(existing.string()))),
          maxEvents: maxEventsPerRun,
          allocated: 1,
        };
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

    // Version compatibility
    if (currentRun) {
      if ((currentRun.specVersion ?? 0) > SPEC_VERSION_RATE_LIMITS) {
        throw new RunNotSupportedError(currentRun.specVersion!, SPEC_VERSION_RATE_LIMITS);
      }

      if (isLegacySpecVersion(currentRun.specVersion)) {
        if (params?.cancelIfActive && data.eventType === 'run_cancelled') {
          const priorStatus = currentRun.status;
          const changed = await casMutate<WorkflowRun>(runsBucket, effectiveRunId, (existing) => ({
            write: !isTerminalWorkflowRunStatus(existing.status),
            value: isTerminalWorkflowRunStatus(existing.status)
              ? existing
              : { ...existing, status: 'cancelled', updatedAt: now, completedAt: now },
          }));
          if (changed.type === 'missing') throw new WorkflowRunNotFoundError(effectiveRunId);
          if (changed.type === 'updated') {
            await reindexRunStatus(effectiveRunId, priorStatus, 'cancelled');
            await cleanupHooks(effectiveRunId);
          }
          const result = {
            run: WorkflowRunSchema.parse(compact(changed.value)),
            bulkCancelled: changed.type === 'updated',
          };
          return result;
        }
        if (data.eventType === 'hook_received' && params?.resumeId)
          throw new WorkflowWorldError('Legacy event logs cannot deduplicate hook resumes', {
            status: 409,
            code: 'HOOK_RESUME_RETRY_REFUSED',
          });
        return handleLegacyEvent(effectiveRunId, data, currentRun, params);
      }
    }

    // Lazy step start: a step_started carrying step-creation data (stepName +
    // input) may arrive with no prior step_created and creates the step on
    // the fly, mirroring the resilient run_started path.
    const createsChildEntity = isChildEntityCreationEvent(data);
    const lazyStepStart = createsChildEntity && data.eventType === 'step_started';

    // Run terminal state validation
    if (currentRun && isTerminalWorkflowRunStatus(currentRun.status)) {
      // Idempotent operation
      if (data.eventType === 'run_cancelled' && currentRun.status === 'cancelled') {
        const fullRunEntry = await getLiveEntry(runsBucket, effectiveRunId);
        const stored = {
          ...data,
          runId: effectiveRunId,
          createdAt: now,
          specVersion: effectiveSpecVersion,
          seqInBand,
          eventId: slotToEventId(nextSlot),
        };
        if (
          !(await tryCreate(
            eventsBucket,
            eventKey(effectiveRunId, stored.eventId),
            stringify(stored),
          ))
        )
          throw new LostProjectionSlot();
        await advanceEventCount(logBuckets(), effectiveRunId, nextSlot);

        const parsed = EventSchema.parse(stored);
        return {
          event: resolveEvent(parsed, resolveData),
          run: fullRunEntry
            ? (filterRunData(
                WorkflowRunSchema.parse(
                  compact(parse<WorkflowRun>(kvValueToString(fullRunEntry.value))),
                ),
                entityResolveData(resolveData),
              ) as WorkflowRun)
            : undefined,
          maxEvents: maxEventsPerRun,
        };
      }

      // For run_started on terminal runs, use RunExpiredError so the
      // runtime knows to exit without retrying.
      if (data.eventType === 'run_started' || data.eventType === 'step_started') {
        throw new RunExpiredError(
          `Workflow run "${effectiveRunId}" is already in terminal state "${currentRun.status}"`,
        );
      }

      // Other run state transitions are not allowed on terminal runs
      if (isTerminalRunEventType(data.eventType)) {
        throw new EntityConflictError(
          `Cannot transition run from terminal state "${currentRun.status}"`,
        );
      }

      // Creating new entities on terminal runs is not allowed. A lazy
      // step_started creates a step, so it is rejected here too.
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

      if (
        data.eventType === 'wait_completed' &&
        effectiveSpecVersion < SPEC_VERSION_SINGLE_ORCHESTRATOR
      ) {
        throw new EntityConflictError(
          `Cannot complete wait "${data.correlationId}" on run in terminal state "${currentRun.status}"`,
        );
      }
      if (data.eventType === 'hook_received') {
        throw new RunExpiredError(
          `Cannot deliver ${data.eventType} on run in terminal state "${currentRun.status}"`,
        );
      }
    }

    if (!currentRun && data.eventType === 'wait_completed')
      throw new EntityConflictError('Cannot complete a wait on a missing run');
    if (!currentRun && data.eventType === 'hook_received')
      throw new RunExpiredError('Cannot deliver a hook to a missing run');

    // Losing the event slot restarts validation against the winning transition.
    let validatedStep: Step | null = null;
    const stepEventRequiresExistingStep =
      isStepEventType(data.eventType) && data.eventType !== 'step_created';
    if (stepEventRequiresExistingStep && data.correlationId) {
      const stepEntry = await getLiveEntry(stepsBucket, `${effectiveRunId}.${data.correlationId}`);
      if (stepEntry) {
        validatedStep = StepSchema.parse(compact(parse<Step>(kvValueToString(stepEntry.value))));
      }

      if (!validatedStep && !lazyStepStart) {
        throw new WorkflowWorldError(`Step "${data.correlationId}" not found`, { status: 404 });
      }

      // Lazy start exactly-once gate: a lazy step_started always CREATES the
      // step. An existing step means a concurrent handler won the create;
      // EntityConflictError maps to `skipped` in the runtime's executeStep.
      if (lazyStepStart && validatedStep) {
        throw new EntityConflictError(`Step "${data.correlationId}" already created`);
      }

      if (validatedStep) {
        // Core catches EntityConflictError by name to gracefully skip an
        // already-terminal step and re-enqueue the workflow.
        if (isTerminalStepStatus(validatedStep.status)) {
          throw new EntityConflictError(
            `Cannot modify step in terminal state "${validatedStep.status}"`,
          );
        }

        if (currentRun && isTerminalWorkflowRunStatus(currentRun.status)) {
          if (validatedStep.status !== 'running') {
            throw new RunExpiredError(
              `Cannot modify non-running step on run in terminal state "${currentRun.status}"`,
            );
          }
        }
      }
    }

    // Hook validation. Core treats HookNotFoundError as a benign
    // "already disposed" signal during suspension replay.
    if (isHookEventRequiringExistence(data.eventType) && data.correlationId) {
      const existingHook = await getLiveEntry(hooksBucket, data.correlationId);
      if (!existingHook) {
        throw new HookNotFoundError(data.correlationId);
      }
    }

    // ============================================================
    if (
      data.eventType === 'run_created' ||
      data.eventType === 'step_created' ||
      data.eventType === 'wait_created'
    ) {
      if (data.eventType === 'run_created') {
        validateAttributeChanges(
          Object.entries(data.eventData.attributes ?? {}).map(([key, value]) => ({ key, value })),
          {
            allowReservedAttributes: data.eventData.allowReservedAttributes === true,
          },
        );
        if (await getLiveEntry(runsBucket, effectiveRunId))
          throw new EntityConflictError('Workflow run already exists');
      }
      const event = await createCreation(
        {
          ...data,
          runId: effectiveRunId,
          specVersion: effectiveSpecVersion,
          createdAt: now,
          seqInBand,
        },
        nextSlot,
      );
      const result = { event: resolveEvent(event, resolveData) };
      if (data.eventType === 'run_created') {
        const row = await getLiveEntry(runsBucket, effectiveRunId);
        if (!row) throw new WorkflowRunNotFoundError(effectiveRunId);
        return {
          ...result,
          run: WorkflowRunSchema.parse(compact(parse<object>(row.string()))),
          maxEvents: maxEventsPerRun,
        };
      }
      const bucket = data.eventType === 'step_created' ? stepsBucket : waitsBucket;
      const row = await getLiveEntry(bucket, effectiveRunId + '.' + data.correlationId);
      if (!row) throw new EntityConflictError('Created entity has been removed');
      const entity = compact(parse<object>(row.string()));
      return data.eventType === 'step_created'
        ? { ...result, step: StepSchema.parse(entity) }
        : { ...result, wait: WaitSchema.parse(entity) };
    }

    if (data.eventType === 'hook_created') {
      const eventData = data.eventData;
      const hookId = data.correlationId;

      if (!currentRun) throw new WorkflowRunNotFoundError(effectiveRunId);
      if (isStartHookId(effectiveRunId, hookId))
        throw new WorkflowWorldError('Reserved start hook id', { status: 400 });
      const token = eventData.token;
      await recoverToken(token);
      const claim = effectiveRunId + '.' + hookId + '.hook_created';
      const claimed = await getLiveEntry(creationClaimsBucket, claim);
      if (claimed && claimed.string() !== CLAIM_PENDING && claimed.string() !== CLAIM_HEALING) {
        const row = eventData.force && (await getLiveEntry(hooksBucket, hookId));
        const prior = row && HookSchema.parse(compact(parse<object>(row.string())));
        if (prior && prior.runId === effectiveRunId && prior.token === token && prior.claimedFrom)
          return { hook: prior, event: await get(effectiveRunId, claimed.string()) };
        throw new EntityConflictError('Hook already created');
      }
      const record = await getLiveEntry(hooksTokenBucket, token);
      if (record?.string().startsWith('#')) throw new LostProjectionSlot();
      if (record?.string().startsWith('!')) {
        await finishHookClaim(token, record);
        throw new LostProjectionSlot();
      }
      const body = {
        seqInBand,
        ...data,
        runId: effectiveRunId,
        specVersion: effectiveSpecVersion,
        createdAt: now,
      };
      if (record) {
        if (record.string().startsWith('$')) {
          const stored = {
            ...body,
            eventType: 'hook_conflict',
            eventData: { token, conflictingRunId: record.string().slice(1) },
            eventId: slotToEventId(nextSlot),
          };
          if (
            !(await tryCreate(
              eventsBucket,
              eventKey(effectiveRunId, stored.eventId),
              stringify(stored),
            ))
          )
            throw new LostProjectionSlot();
          await advanceEventCount(logBuckets(), effectiveRunId, nextSlot);
          return { event: EventSchema.parse(stored) };
        }
        const holder = await getLiveEntry(hooksBucket, record.string());
        if (holder) {
          const existing = HookSchema.parse(compact(parse<object>(holder.string())));
          if (existing.runId === effectiveRunId && existing.hookId === hookId) {
            if (effectiveSpecVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR)
              throw new EntityConflictError('Hook already created');
            // Adopt an incomplete creation claim from an older writer.
            const prior = await ensureCreation(effectiveRunId, hookId + '.hook_created', body);
            if (prior.type === 'exists') throw new EntityConflictError('Hook already created');
            return {
              event: resolveEvent(EventSchema.parse(prior.event), resolveData),
              hook: existing,
            };
          }
          let forceRefusedReason: 'victim-spec-version' | undefined;
          if (eventData.force) {
            const same = existing.runId === effectiveRunId;
            const victimSlot = same ? nextSlot : await recover(existing.runId);
            const victimRow = await getLiveEntry(runsBucket, existing.runId);
            if (!victimRow) throw new LostProjectionSlot();
            const owner = parse<WorkflowRun>(victimRow.string());
            const checked = await getLiveEntry(hooksBucket, existing.hookId);
            if (checked?.revision !== holder.revision) throw new LostProjectionSlot();
            if (
              (owner.specVersion ?? 0) < SPEC_VERSION_SUPPORTS_HOOK_FORCE_CLAIM &&
              !isTerminalWorkflowRunStatus(owner.status)
            )
              forceRefusedReason = 'victim-spec-version';
            else {
              if (!(await claimHookId(hookId, effectiveRunId, token)))
                throw new EntityConflictError('Hook id belongs to another claim');
              const origin = {
                runId: owner.runId,
                hookId: existing.hookId,
                ...(!isTerminalWorkflowRunStatus(owner.status) && {
                  workflowName: owner.workflowName,
                  deploymentId: owner.deploymentId,
                  runSpecVersion: owner.specVersion,
                }),
              };
              const winner: StoredEventShape = {
                ...body,
                eventId: slotToEventId(nextSlot + (same ? 1 : 0)),
                eventData: { ...eventData, forceClaimedFrom: origin },
                projection: { target: 'creation' },
              };
              const victim: StoredEventShape = {
                eventType: 'hook_disposed',
                runId: owner.runId,
                eventId: slotToEventId(victimSlot),
                createdAt: now,
                specVersion: owner.specVersion ?? SPEC_VERSION_CURRENT,
                seqInBand: await inBandCount(owner.runId, victimSlot - 1),
                correlationId: existing.hookId,
                eventData: { token, forceClaimedBy: { runId: effectiveRunId, hookId } },
                projection: { target: 'hook', token, hookRevision: holder.revision },
              };
              EventSchema.parse(victim);
              EventSchema.parse(winner);
              const plan: Transfer = {
                id: ulid(),
                token,
                revision: record.revision,
                oldHook: existing.hookId,
                newHook: hookId,
                winner,
                victim,
                winnerCounter: priorCount,
                context: await hookContext(effectiveRunId),
                terminalVictim: isTerminalWorkflowRunStatus(owner.status),
              };
              await transferJournals.create(transferKey(plan), stringify(plan));
              await drive(plan);
              const actual = await getLiveEntry(hooksBucket, hookId);
              const result = actual && HookSchema.parse(compact(parse<object>(actual.string())));
              if (
                !result ||
                result.runId !== effectiveRunId ||
                result.token !== token ||
                !result.claimedFrom
              )
                throw new LostProjectionSlot();
              const journal = await getLiveEntry(creationClaimsBucket, claim);
              if (!journal) throw new LostProjectionSlot();
              return { event: await get(effectiveRunId, journal.string()), hook: result };
            }
          }
          const stored = {
            ...body,
            eventId: slotToEventId(nextSlot),
            eventType: 'hook_conflict',
            eventData: { token, conflictingRunId: existing.runId, forceRefusedReason },
          };
          if (
            !(await tryCreate(
              eventsBucket,
              eventKey(effectiveRunId, stored.eventId),
              stringify(stored),
            ))
          )
            throw new LostProjectionSlot();
          await advanceEventCount(logBuckets(), effectiveRunId, nextSlot);
          return { event: resolveEvent(EventSchema.parse(stored), resolveData) };
        }
        if (record.string() !== hookId)
          throw new WorkflowWorldError('Legacy token owner has no hook', { status: 409 });
      }
      const stored: StoredEventShape = {
        ...body,
        eventId: slotToEventId(nextSlot),
        hookClaim: ulid(),
        projection: { target: 'creation' },
      };
      if (!(await claimHookId(hookId, effectiveRunId, token)))
        throw new EntityConflictError('Hook id belongs to another claim');
      const encoded = '!' + stringify(stored);
      try {
        if (record) await hooksTokenBucket.update(token, encoded, record.revision);
        else await hooksTokenBucket.create(token, encoded);
      } catch (error) {
        if (!isWrongLastSequence(error)) throw error;
        throw new LostProjectionSlot();
      }
      const durable = await getLiveEntry(hooksTokenBucket, token);
      if (durable?.string() === encoded) await finishHookClaim(token, durable);
      const completed = await getLiveEntry(eventsBucket, eventKey(effectiveRunId, stored.eventId));
      if (!completed || parse<StoredEventShape>(completed.string()).hookClaim !== stored.hookClaim)
        throw new LostProjectionSlot();
      const entity = await getLiveEntry(hooksBucket, hookId);
      if (!entity) throw new HookNotFoundError(hookId);
      const committedHook = HookSchema.parse(compact(parse<object>(entity.string())));
      if (committedHook.runId !== effectiveRunId || committedHook.token !== token)
        throw new EntityConflictError('Hook id belongs to another token');
      return { event: resolveEvent(EventSchema.parse(stored), resolveData), hook: committedHook };
    }

    if (data.eventType === 'run_started') {
      // Idempotency: if run is already past pending, this is a replay.
      // Return existing run state without creating a duplicate event.
      if (currentRun?.status === 'running') {
        const entry = await getLiveEntry(runsBucket, effectiveRunId);
        if (!entry) {
          throw new WorkflowRunNotFoundError(effectiveRunId);
        }
        const parsedRun = WorkflowRunSchema.parse(
          compact(parse<WorkflowRun>(kvValueToString(entry.value))),
        );
        // The ceiling must ride every `run_started` response, not just the
        // first: the runtime re-reads it on each replay and drops the limit
        // entirely when it is absent.
        if (params?.skipPreload) {
          return {
            run: filterRunData(parsedRun, entityResolveData(resolveData)) as WorkflowRun,
            maxEvents: maxEventsPerRun,
          };
        }
        const preloaded = await preloadAllEvents(effectiveRunId, resolveData);
        return {
          run: filterRunData(parsedRun, entityResolveData(resolveData)) as WorkflowRun,
          events: preloaded.events,
          cursor: preloaded.cursor,
          hasMore: preloaded.hasMore,
          maxEvents: maxEventsPerRun,
        };
      }
    }
    if (
      currentRun &&
      (data.eventType === 'run_started' || isTerminalRunEventType(data.eventType))
    ) {
      projection = { target: 'run', previousStatus: currentRun.status };
    }

    if (data.eventType === 'attr_set') {
      validateAttributeEventDataSize(data.eventData);
      const eventData = data.eventData;
      const entry = await getLiveEntry(runsBucket, effectiveRunId);
      if (!entry) throw new WorkflowRunNotFoundError(effectiveRunId);
      const existing = parse<WorkflowRun>(entry.string());
      validateAttributeChanges(eventData.changes, {
        existingKeys: Object.keys(existing.attributes ?? {}),
        allowReservedAttributes: eventData.allowReservedAttributes === true,
      });
      if (data.correlationId && eventData.writer.type === 'workflow') {
        const prior = await findCreationEvent(
          logBuckets(),
          effectiveRunId,
          'attr_set',
          data.correlationId,
        );
        if (
          prior ||
          (await getLiveEntry(
            creationClaimsBucket,
            effectiveRunId + '.' + data.correlationId + '.attr_set',
          ))
        )
          throw new EntityConflictError('Attribute event already exists');
      }
      run = WorkflowRunSchema.parse(
        compact({
          ...existing,
          attributes: applyAttributeChanges(existing.attributes ?? {}, eventData.changes),
          updatedAt: now,
        }),
      );
      projection = { target: 'attributes' };
    }

    // step_started: increment attempt, set status to 'running'. The lazy
    // path first creates the step (the entity create is the exactly-once
    // ownership claim) plus a synthetic step_created event at the prior slot.
    if (data.eventType === 'step_started' && data.correlationId) {
      const stepId = data.correlationId;
      if (!validatedStep && lazyStepStart) {
        const lazyData = data.eventData;
        if (!lazyData?.stepName || lazyData.input === undefined)
          throw new WorkflowWorldError('Lazy step start requires stepName and input', {
            status: 400,
          });
        const inline = effectiveSpecVersion >= SPEC_VERSION_SINGLE_ORCHESTRATOR && lazyData.inline;
        const started: StoredEventShape = {
          ...data,
          runId: effectiveRunId,
          specVersion: effectiveSpecVersion,
          createdAt: now,
          eventData: inline ? lazyData : { ...lazyData, input: undefined },
          seqInBand: seqInBand + (!inline && params?.inBand ? 1 : 0),
          eventId: slotToEventId(inline ? nextSlot : nextSlot + 1),
          projection: { target: inline ? 'creation' : 'step' },
        };
        const body = inline
          ? started
          : {
              eventType: 'step_created',
              runId: effectiveRunId,
              specVersion: effectiveSpecVersion,
              createdAt: now,
              eventData: lazyData,
              correlationId: stepId,
              seqInBand,
              following: started,
            };
        await createCreation(body, nextSlot);
        const entry = await getLiveEntry(stepsBucket, effectiveRunId + '.' + stepId);
        if (!entry) throw new Error('Missing lazily created step');
        return {
          event: resolveEvent(EventSchema.parse(started), resolveData),
          step: StepSchema.parse(compact(parse<object>(entry.string()))),
          stepCreated: true,
          allocated: inline ? 1 : 2,
        };
      }
      if (validatedStep?.retryAfter && validatedStep.retryAfter.getTime() > Date.now())
        throw new TooEarlyError('Step retry delay has not elapsed', {
          retryAfter: Math.ceil((validatedStep.retryAfter.getTime() - Date.now()) / 1000),
        });
    }
    if (isStepEventType(data.eventType)) projection = { target: 'step' };

    if (data.eventType === 'hook_disposed') {
      const hookEntry = await getLiveEntry(hooksBucket, data.correlationId);
      if (!hookEntry) throw new EntityConflictError('Hook already disposed');
      const existingHook = parse<Hook>(hookEntry.string());
      if (existingHook.runId !== effectiveRunId) throw new HookNotFoundError(data.correlationId);
      const owner = await getLiveEntry(hooksTokenBucket, existingHook.token);
      projection = {
        target: 'hook',
        token: existingHook.token,
        hookRevision: hookEntry.revision,
        tokenRevision: owner?.string() === data.correlationId ? owner.revision : undefined,
      };
    }

    if (data.eventType === 'wait_completed') {
      const waitKey = `${effectiveRunId}.${data.correlationId}`;
      const waitEntry = await getLiveEntry(waitsBucket, waitKey);
      if (!waitEntry && currentRun && isTerminalWorkflowRunStatus(currentRun.status)) {
        const history = (await loadEventsForRun(effectiveRunId)).filter(
          (event) => event.correlationId === data.correlationId,
        );
        if (history.some((event) => event.eventType === 'wait_completed'))
          throw new EntityConflictError('Wait already completed');
        if (!history.some((event) => event.eventType === 'wait_created'))
          throw new WorkflowWorldError('Wait not found', { status: 404 });
      } else if (!waitEntry) {
        if (await getLiveEntry(eventsBucket, eventKey(effectiveRunId, slotToEventId(nextSlot))))
          throw new LostProjectionSlot();
        throw new WorkflowWorldError(`Wait "${data.correlationId}" not found`, { status: 404 });
      }
      // Core catches EntityConflictError here as "wait already completed,
      // skipping" during replay.
      if (waitEntry && parse<Wait>(kvValueToString(waitEntry.value)).status === 'completed') {
        throw new EntityConflictError(`Wait "${data.correlationId}" already completed`);
      }
    }

    if (data.eventType === 'wait_completed') projection = { target: 'wait' };
    if (data.eventType === 'hook_received') projection = { target: 'delivery' };

    // Store the event: the slot is allocated at this commit, so a terminal
    // event appended here dominates everything already in the log.
    const eventBody: Omit<StoredEventShape, 'eventId'> = {
      ...data,
      ...(data.eventType === 'hook_received' &&
        params?.resumeId && {
          resumeId: params.resumeId,
          resumePayloadDigest: params.resumePayloadDigest,
        }),
      seqInBand,
      runId: effectiveRunId,
      createdAt: now,
      specVersion: effectiveSpecVersion,
    };

    if (data.eventType === 'step_started' && data.eventData)
      eventBody.eventData = { ...data.eventData, input: undefined };
    // Strip eventData from run_started events before storage
    if (data.eventType === 'run_started' && 'eventData' in eventBody) {
      delete (eventBody as { eventData?: unknown }).eventData;
    }

    if (isRateEventType(data.eventType)) {
      if (!currentRun) throw new WorkflowRunNotFoundError(effectiveRunId);
      if (!params?.inBand || effectiveSpecVersion !== SPEC_VERSION_RATE_LIMITS)
        throw new WorkflowWorldError('Rate events require a fenced spec 10 run', { status: 400 });
      if (isTerminalWorkflowRunStatus(currentRun.status))
        throw new EntityConflictError('Cannot reserve a rate slot on a terminal run');
      const prior = (await loadEventsForRun(effectiveRunId)).filter(
        (e) => e.correlationId === data.correlationId,
      );
      const plan = planRate(data, prior, new Date());
      const stored =
        'call' in plan
          ? {
              ...eventBody,
              rateIntent: plan,
              eventData: undefined,
              eventId: slotToEventId(nextSlot),
            }
          : { ...eventBody, ...plan, eventId: slotToEventId(nextSlot) };
      if (
        !(await tryCreate(
          eventsBucket,
          eventKey(effectiveRunId, stored.eventId),
          stringify(stored),
        ))
      )
        throw new LostProjectionSlot();
      await advanceEventCount(logBuckets(), effectiveRunId, nextSlot);
      await recover(effectiveRunId);
      return {
        event: await get(effectiveRunId, stored.eventId, {
          resolveData: entityResolveData(resolveData),
        }),
        allocated: 1,
      };
    }

    let storedEvent: StoredEventShape;
    if (projection) {
      // Refuse old non-slot logs before committing a modern transition.
      await readEventCount(logBuckets(), effectiveRunId);
      storedEvent = { ...eventBody, eventId: slotToEventId(nextSlot), projection };
      const event = EventSchema.parse(storedEvent);
      if (projection.target === 'run') {
        const entry = await getLiveEntry(runsBucket, effectiveRunId);
        if (!entry) throw new WorkflowRunNotFoundError(effectiveRunId);
        run = projectRun(WorkflowRunSchema.parse(compact(parse<object>(entry.string()))), event);
      } else if (projection.target === 'step') {
        const entry = await getLiveEntry(stepsBucket, effectiveRunId + '.' + data.correlationId);
        if (!entry) throw new WorkflowWorldError('Step not found', { status: 404 });
        step = projectStep(StepSchema.parse(compact(parse<object>(entry.string()))), event);
      }
      if (
        !(await tryCreate(
          eventsBucket,
          eventKey(effectiveRunId, storedEvent.eventId),
          stringify(storedEvent),
        ))
      ) {
        throw new LostProjectionSlot();
      }
      await advanceEventCount(logBuckets(), effectiveRunId, nextSlot);
      await recover(effectiveRunId);
    } else {
      storedEvent = { ...eventBody, eventId: slotToEventId(nextSlot) };
      EventSchema.parse(storedEvent);
      await readEventCount(logBuckets(), effectiveRunId);
      if (
        !(await tryCreate(
          eventsBucket,
          eventKey(effectiveRunId, storedEvent.eventId),
          stringify(storedEvent),
        ))
      )
        throw new LostProjectionSlot();
      await advanceEventCount(logBuckets(), effectiveRunId, nextSlot);
    }
    const parsed = EventSchema.parse(storedEvent);

    // The completion is committed, so project it onto the wait entity. A
    // wait reaped by terminal cleanup stays absent.
    if (data.eventType === 'wait_completed')
      wait = await projectWaitCompletion(effectiveRunId, data.correlationId, storedEvent.createdAt);

    // Preload all events for run_started to reduce TTFB
    let eventPage: { events: Event[]; cursor: string | null; hasMore: boolean } | undefined;
    if (data.eventType === 'run_started' && run && !params?.skipPreload) {
      eventPage = await preloadAllEvents(effectiveRunId, resolveData);
    }

    const base: EventResult = {
      event: resolveEvent(parsed, resolveData),
      run,
      step,
      wait,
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

  async function listEvents(params: ListEventsParams): Promise<EventListResponse> {
    params.signal?.throwIfAborted();
    await initBuckets();
    const limit = params.pagination?.limit ?? Infinity;
    const sortOrder = params.pagination?.sortOrder || 'asc';
    const resolveData = params?.resolveData ?? 'all';

    const seq = (await recover(params.runId)) - 1;
    const snapshot = { seq, seqInBand: await inBandCount(params.runId, seq) };
    const events = (await loadEventsForRun(params.runId)).filter(
      (e) => (eventIdToSlot(e.eventId) ?? 0) <= seq,
    );

    // Sort by eventId (fixed-width slot ids, so string order is log order)
    if (sortOrder === 'asc') {
      events.sort((a, b) => compareIds(a.eventId, b.eventId));
    } else {
      events.sort((a, b) => compareIds(b.eventId, a.eventId));
    }

    // Apply cursor
    let startIdx = 0;
    if (params?.pagination?.cursor) {
      const cursorIdx = events.findIndex((e) => e.eventId === params.pagination!.cursor);
      if (cursorIdx !== -1) {
        startIdx = cursorIdx + 1;
      }
    }

    const values = events.slice(startIdx, startIdx + limit);
    const hasMore = startIdx + limit < events.length;

    return {
      snapshot: events.some((e) => eventIdToSlot(e.eventId) === null) ? undefined : snapshot,
      data: values.map((v) => {
        const parsed = parseStoredEvent(v);
        return resolveEvent(parsed, resolveData);
      }),
      maxEvents: maxEventsPerRun,
      cursor: values.at(-1)?.eventId ?? null,
      hasMore,
    };
  }

  const create = (async (
    runId: string | null,
    data: CreateEventRequest | RunCreatedEventRequest,
    params?: CreateEventParams,
  ): Promise<EventResult> => {
    let result: EventResult;
    for (let attempt = 0; ; attempt++) {
      if (attempt >= MAX_SLOT_PROBES)
        throw new WorkflowWorldError('Event slot contention', { status: 503 });
      try {
        result = await createImpl(runId, data, params);
        break;
      } catch (error) {
        if (!(error instanceof LostProjectionSlot)) throw error;
      }
    }
    if (entityResolveData(params?.resolveData) === 'none') {
      if (result.run) {
        delete result.run.input;
        delete result.run.output;
        delete result.run.dynamicWorkflowCode;
      }
      if (result.step) {
        delete result.step.input;
        delete result.step.output;
      }
      if (result.hook) delete result.hook.metadata;
    }
    const id = result.event?.runId ?? runId;
    if (id) {
      const entry = await getLiveEntry(runsBucket, id);
      const run = entry && parse<WorkflowRun>(entry.string());
      if (run && shouldPurge(run)) {
        await purgeData(config, id);
        if (!isTerminalRunEventType(data.eventType))
          throw new RunExpiredError('Run data has been purged');
        const stored = await getLiveEntry(runsBucket, id);
        if (stored)
          result.run = WorkflowRunSchema.parse(compact(parse<WorkflowRun>(stored.string())));
        if (result.event) Reflect.deleteProperty(result.event, 'eventData');
      }
    }
    const resolveData = params?.resolveData ?? 'all';

    // Inline-delta optimization: the delta of events strictly after
    // `sinceCursor`, exactly what `events.list` would return right now. It
    // wins over the skipped-slot report (it is a strict superset and the
    // only one of the two that advances the caller's cursor).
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

  async function get(runId: string, eventId: string, params?: GetEventParams): Promise<Event> {
    await initBuckets();
    await helpTransfer(runId);
    let entry = await getLiveEntry(eventsBucket, eventKey(runId, eventId));
    if (!entry) {
      throw new WorkflowWorldError(`Event not found: ${eventId}`, {
        status: 404,
      });
    }
    let saved = parse<StoredEventShape>(entry.string());
    if (saved.transferId) {
      await helpTransfer(runId);
      entry = await getLiveEntry(eventsBucket, entry.key);
      if (!entry) throw new WorkflowWorldError('Transfer event disappeared', { status: 503 });
      saved = parse<StoredEventShape>(entry.string());
      if (saved.reserved) throw new WorkflowWorldError('Transfer still pending', { status: 503 });
    }
    if (saved.rateIntent) {
      await finishRate(eventsBucket, ratesBucket, entry, saved.rateIntent, isWrongLastSequence);
      entry = await getLiveEntry(eventsBucket, entry.key);
      if (!entry) throw new WorkflowWorldError('Missing committed rate event', { status: 404 });
    }
    const event = parse<Event>(kvValueToString(entry.value));
    const owner = await getLiveEntry(runsBucket, runId);
    if (owner && shouldPurge(await readRetainedRun(config, runsBucket, owner))) {
      Reflect.deleteProperty(event, 'eventData');
      return parseStoredEvent({ ...event, payloadsPurged: true });
    }
    const parsed = parseStoredEvent(event);
    return resolveEvent(parsed, params?.resolveData ?? 'all');
  }
  return {
    recoverRun: async (runId) => {
      await initBuckets();
      return recover(runId);
    },
    recoverToken,
    create,
    get,
    subscribe(runId, afterSlot, onEvent, options) {
      let active = true;
      let watch: Awaited<ReturnType<KV['watch']>> | undefined;
      const follow = async () => {
        if (!/^[a-zA-Z0-9_=/.-]+$/.test(runId)) throw new Error('Invalid run key');
        await initBuckets();
        if (!active) return;
        watch = await eventsBucket.watch({
          key: runId + '.>',
          headers_only: true,
          ignoreDeletes: true,
        });
        try {
          if (!active) return;
          let slot = afterSlot;
          for await (const entry of watch) {
            const last = eventIdToSlot(entry.key.slice(runId.length + 1));
            if (last === null) throw new Error('Subscription requires a slot-numbered log');
            while (slot < last && active) {
              const event = await get(runId, slotToEventId(++slot));
              if (active) onEvent(event);
            }
          }
          if (active) throw new Error('JetStream event watch ended');
        } finally {
          watch.stop();
        }
      };
      void follow().catch((error) => {
        if (active) options?.onError?.(error);
      });
      return () => {
        active = false;
        watch?.stop();
      };
    },

    list: listEvents,

    async listByCorrelationId(
      params: ListEventsByCorrelationIdParams,
    ): Promise<PaginatedResponse<Event>> {
      await initBuckets();
      const limit = params?.pagination?.limit ?? 100;
      const sortOrder = params.pagination?.sortOrder || 'asc';
      const resolveData = params?.resolveData ?? 'all';

      // A correlation id identifies a step/hook/wait within its run, so the
      // lookup is scoped by run; the per-run key prefix makes it targeted.
      const events: Event[] = [];
      for (const event of await loadEventsForRun(params.runId)) {
        if (event.correlationId === params.correlationId) {
          events.push(event);
        }
      }

      if (sortOrder === 'asc') {
        events.sort((a, b) => compareIds(a.eventId, b.eventId));
      } else {
        events.sort((a, b) => compareIds(b.eventId, a.eventId));
      }

      // Apply cursor
      let startIdx = 0;
      if (params?.pagination?.cursor) {
        const cursorIdx = events.findIndex((e) => e.eventId === params.pagination!.cursor);
        if (cursorIdx !== -1) {
          startIdx = cursorIdx + 1;
        }
      }

      const values = events.slice(startIdx, startIdx + limit);
      const hasMore = startIdx + limit < events.length;

      return {
        data: values.map((v) => {
          const parsed = parseStoredEvent(v);
          return resolveEvent(parsed, resolveData);
        }),
        cursor: values.at(-1)?.eventId ?? null,
        hasMore,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Steps storage
// ---------------------------------------------------------------------------

/**
 * Create storage for workflow steps using JetStream KV Store.
 *
 * Uses a secondary index bucket (`<prefix>steps_by_run`) so that
 * `steps.list({ runId })` can look up step IDs by run without scanning.
 */
export function createStepsStorage(config: NatsStorageConfig): Storage['steps'] {
  const { getJetStream, keyPrefix } = config;
  let stepsBucket: KV;
  let stepsByRunBucket: KV;

  let bucketsReady: Promise<void> | undefined;
  const initBuckets = () =>
    (bucketsReady ??= (async () => {
      const jetstream = await getJetStream();
      stepsBucket = await new Kvm(jetstream).create(`${keyPrefix}steps`, {
        history: 10,
      });
      stepsByRunBucket = await new Kvm(jetstream).create(`${keyPrefix}steps_by_run`, {
        history: 1,
      });
    })());

  async function scrubIfPurged(runId: string, steps: (Step | StepWithoutData)[]) {
    const runs = await new Kvm(await getJetStream()).open(keyPrefix + 'runs');
    const entry = await getLiveEntry(runs, runId);
    if (entry && shouldPurge(await readRetainedRun(config, runs, entry))) {
      for (const step of steps)
        for (const field of ['input', 'output', 'error']) Reflect.deleteProperty(step, field);
    }
  }

  return {
    get: (async (runId: string, stepId: string, params?: GetStepParams) => {
      await initBuckets();
      await config.recoverRun?.(runId);

      const stepKey = `${runId}.${stepId}`;
      const entry = await getLiveEntry(stepsBucket, stepKey);
      if (!entry) {
        throw new WorkflowWorldError(`Step not found: ${stepId}`, {
          status: 404,
        });
      }
      const data = kvValueToString(entry.value);
      const step = parse<Step>(data);
      const parsed = StepSchema.parse(compact(step));
      const resolveData = params?.resolveData ?? 'all';
      await scrubIfPurged(runId, [parsed]);
      return filterStepData(parsed, resolveData);
    }) as Storage['steps']['get'],

    list: (async (params: ListWorkflowRunStepsParams) => {
      await initBuckets();
      const limit = params?.pagination?.limit ?? 20;
      const resolveData = params?.resolveData ?? 'all';

      const steps: (Step | StepWithoutData)[] = [];

      const stepIds = await collectIndexKeys(stepsByRunBucket, `${params.runId}.`);
      for (const stepId of stepIds) {
        const stepKey = `${params.runId}.${stepId}`;
        try {
          const entry = await getLiveEntry(stepsBucket, stepKey);
          if (!entry) continue;

          const data = kvValueToString(entry.value);
          const step = parse<Step>(data);
          const parsed = StepSchema.parse(compact(step));
          steps.push(filterStepData(parsed, resolveData));
        } catch {
          debug(`Stale index entry for step ${stepId}, skipping`);
        }
      }

      await scrubIfPurged(params.runId, steps);
      // Sort by stepId descending (matches world-postgres)
      steps.sort((a, b) => compareIds(b.stepId, a.stepId));

      // Apply cursor
      let startIdx = 0;
      if (params?.pagination?.cursor) {
        const cursorIdx = steps.findIndex((s) => s.stepId === params.pagination!.cursor);
        if (cursorIdx !== -1) {
          startIdx = cursorIdx + 1;
        }
      }

      const values = steps.slice(startIdx, startIdx + limit);
      const hasMore = startIdx + limit < steps.length;

      return {
        data: values,
        hasMore,
        cursor: (values.at(-1) as Step | undefined)?.stepId ?? null,
      };
    }) as Storage['steps']['list'],
  };
}

// ---------------------------------------------------------------------------
// Hooks storage
// ---------------------------------------------------------------------------

/**
 * Create storage for hooks using JetStream KV Store.
 *
 * Uses a secondary index bucket (`<prefix>hooks_by_run`) so that
 * `hooks.list({ runId })` can look up hook IDs by run without scanning.
 */
export function createHooksStorage(config: NatsStorageConfig): Storage['hooks'] {
  const { getJetStream, keyPrefix } = config;
  let hooksBucket: KV;
  let identities: KV;
  let hooksTokenBucket: Awaited<ReturnType<typeof tokenIndex>>;
  let hooksByRunBucket: KV;

  let bucketsReady: Promise<void> | undefined;
  const initBuckets = () =>
    (bucketsReady ??= (async () => {
      const jetstream = await getJetStream();
      identities = await new Kvm(jetstream).create(keyPrefix + 'hook_identities', { history: 1 });
      hooksBucket = await new Kvm(jetstream).create(`${keyPrefix}hooks`, {
        history: 10,
      });
      hooksTokenBucket = await tokenIndex(jetstream, keyPrefix);
      hooksByRunBucket = await new Kvm(jetstream).create(`${keyPrefix}hooks_by_run`, {
        history: 1,
      });
    })());

  return {
    async get(hookId: string, params?: GetHookParams): Promise<Hook> {
      await initBuckets();
      const identity =
        (await getLiveEntry(identities, hookId)) ?? (await getLiveEntry(hooksBucket, hookId));
      if (identity) await config.recoverToken?.(parse<{ token: string }>(identity.string()).token);
      else if (hookId.startsWith('hook_')) await config.recoverRun?.('wrun_' + hookId.slice(5));
      const entry = await getLiveEntry(hooksBucket, hookId);
      if (!entry) {
        // Core treats HookNotFoundError as benign "already disposed".
        throw new HookNotFoundError(hookId);
      }
      const data = kvValueToString(entry.value);
      const hook = parse<Hook>(data);
      const parsed = HookSchema.parse(compact(hook));
      const resolveData = params?.resolveData ?? 'all';
      return filterHookData(parsed, resolveData);
    },

    async getByToken(token: string, params?: GetHookParams): Promise<Hook> {
      await initBuckets();
      await config.recoverToken?.(token);
      const entry = await getLiveEntry(hooksTokenBucket, token);
      if (!entry) {
        throw new HookNotFoundError(token);
      }
      const hookId = kvValueToString(entry.value);
      if (/^[#!]/.test(hookId)) return this.getByToken(token, params);
      if (hookId.startsWith('$')) throw new HookNotFoundError(token);
      return this.get(hookId, params);
    },

    async list(params: ListHooksParams): Promise<PaginatedResponse<Hook>> {
      await initBuckets();
      const limit = params?.pagination?.limit ?? 100;

      if (!params.runId) {
        return { data: [], cursor: null, hasMore: false };
      }

      await config.recoverRun?.(params.runId);
      const hooks: Hook[] = [];

      const hookIds = await collectIndexKeys(hooksByRunBucket, `${params.runId}.`);
      for (const hookId of hookIds) {
        try {
          const entry = await getLiveEntry(hooksBucket, hookId);
          if (!entry) continue;

          const data = kvValueToString(entry.value);
          const hook = parse<Hook>(data);
          const parsed = HookSchema.parse(compact(hook));
          const filtered = filterHookData(parsed, params?.resolveData ?? 'all');
          hooks.push(filtered);
        } catch {
          debug(`Stale index entry for hook ${hookId}, skipping`);
        }
      }

      // Sort by hookId, ascending by default (matches world-postgres)
      const sortOrder = params?.pagination?.sortOrder ?? 'asc';
      if (sortOrder === 'asc') {
        hooks.sort((a, b) => compareIds(a.hookId, b.hookId));
      } else {
        hooks.sort((a, b) => compareIds(b.hookId, a.hookId));
      }

      // Apply cursor
      let startIdx = 0;
      if (params?.pagination?.cursor) {
        const cursorIdx = hooks.findIndex((h) => h.hookId === params.pagination!.cursor);
        if (cursorIdx !== -1) {
          startIdx = cursorIdx + 1;
        }
      }

      const values = hooks.slice(startIdx, startIdx + limit);
      const hasMore = startIdx + limit < hooks.length;

      return {
        data: values,
        cursor: values.at(-1)?.hookId ?? null,
        hasMore,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Compaction
// ---------------------------------------------------------------------------

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled'] as const;

/**
 * Compact terminal runs that exceed the configured TTL.
 *
 * Deletes the run plus its associated steps, hooks, events, claims, counter
 * and index entries. Intended to be called periodically.
 */
export async function compactTerminalRuns(config: NatsStorageConfig): Promise<number> {
  const { getJetStream, keyPrefix, terminalRunTTLMs } = config;
  const ttl = terminalRunTTLMs ?? DEFAULT_TERMINAL_RUN_TTL_MS;

  // 0 means retain indefinitely
  if (ttl === 0) return 0;

  const cutoff = Date.now() - ttl;

  const jetstream = await getJetStream();
  const runsBucket = await new Kvm(jetstream).create(`${keyPrefix}runs`, { history: 10 });
  const runsByStatusBucket = await new Kvm(jetstream).create(`${keyPrefix}runs_by_status`, {
    history: 1,
  });
  const stepsBucket = await new Kvm(jetstream).create(`${keyPrefix}steps`, { history: 10 });
  const stepsByRunBucket = await new Kvm(jetstream).create(`${keyPrefix}steps_by_run`, {
    history: 1,
  });
  const hooksBucket = await new Kvm(jetstream).create(`${keyPrefix}hooks`, { history: 10 });
  const hooksByRunBucket = await new Kvm(jetstream).create(`${keyPrefix}hooks_by_run`, {
    history: 1,
  });
  const hooksTokenBucket = await tokenIndex(jetstream, keyPrefix);
  const eventsBucket = await new Kvm(jetstream).create(`${keyPrefix}events`, { history: 10 });
  const waitsBucket = await new Kvm(jetstream).create(`${keyPrefix}waits`, { history: 1 });
  const eventCountsBucket = await new Kvm(jetstream).create(`${keyPrefix}event_counts`, {
    history: 1,
  });
  const projections = await new Kvm(jetstream).create(keyPrefix + 'projections', { history: 1 });
  const creationClaimsBucket = await new Kvm(jetstream).create(`${keyPrefix}creation_claims`, {
    history: 1,
  });

  let compactedCount = 0;

  // Iterate terminal run index entries
  for (const status of TERMINAL_STATUSES) {
    const runIds = await collectIndexKeys(runsByStatusBucket, `${status}.`);

    for (const runId of runIds) {
      try {
        const entry = await getLiveEntry(runsBucket, runId);
        if (!entry) {
          // Stale index: clean up
          try {
            await runsByStatusBucket.delete(`${status}.${runId}`);
          } catch {
            /* noop */
          }
          continue;
        }

        const data = kvValueToString(entry.value);
        const run = parse<WorkflowRun>(data);

        if (!run.completedAt || run.completedAt.getTime() >= cutoff) continue;

        const hookIds = await collectIndexKeys(hooksByRunBucket, `${runId}.`);
        let retained = false;
        for (const id of hookIds) {
          const entry = await getLiveEntry(hooksBucket, id);
          const hook = entry && parse<Hook>(entry.string());
          if (
            hook?.runId === runId &&
            hook.tokenRetentionUntil &&
            +new Date(hook.tokenRetentionUntil) > Date.now()
          )
            retained = true;
        }
        if (retained) continue;

        // Delete associated steps
        const stepIds = await collectIndexKeys(stepsByRunBucket, `${runId}.`);
        for (const stepId of stepIds) {
          try {
            await stepsBucket.delete(`${runId}.${stepId}`);
          } catch {
            /* noop */
          }
          try {
            await stepsByRunBucket.delete(`${runId}.${stepId}`);
          } catch {
            /* noop */
          }
        }

        // Delete associated hooks
        for (const hookId of hookIds) {
          try {
            const hookEntry = await getLiveEntry(hooksBucket, hookId);
            if (hookEntry) {
              const hookData = kvValueToString(hookEntry.value);
              const hook = parse<Hook>(hookData);
              try {
                const owner = await getLiveEntry(hooksTokenBucket, hook.token);
                if (owner?.string() === hookId)
                  await hooksTokenBucket.delete(hook.token, { previousSeq: owner.revision });
              } catch {
                /* noop */
              }
            }
            await hooksBucket.delete(hookId);
          } catch {
            /* noop */
          }
          try {
            await hooksByRunBucket.delete(`${runId}.${hookId}`);
          } catch {
            /* noop */
          }
        }

        // Delete associated waits
        const waitCorrelationIds = await collectIndexKeys(waitsBucket, `${runId}.`);
        for (const correlationId of waitCorrelationIds) {
          try {
            await waitsBucket.delete(`${runId}.${correlationId}`);
          } catch {
            /* noop */
          }
        }

        // Delete associated events (keyed `<runId>.<eventId>`)
        const eventIds = await collectIndexKeys(eventsBucket, `${runId}.`);
        for (const eventId of eventIds) {
          try {
            await eventsBucket.delete(`${runId}.${eventId}`);
          } catch {
            /* noop */
          }
        }

        // Delete the run's creation-event claims (keys are
        // `<runId>.<correlationId>.<eventType>`; runIds are ULIDs and never
        // reused, so tombstoned claim keys are never re-created)
        const claimSuffixes = await collectIndexKeys(creationClaimsBucket, `${runId}.`);
        for (const suffix of claimSuffixes) {
          try {
            await creationClaimsBucket.delete(`${runId}.${suffix}`);
          } catch {
            /* noop */
          }
        }

        // Delete the run's advisory event counter
        try {
          await eventCountsBucket.delete(runId);
        } catch {
          /* noop */
        }

        await projections.purge(runId);
        await createSnapshotsStorage(config).delete(runId);
        // Delete the run itself and its index entry
        try {
          await runsBucket.delete(runId);
        } catch {
          /* noop */
        }
        try {
          await runsByStatusBucket.delete(`${status}.${runId}`);
        } catch {
          /* noop */
        }

        compactedCount++;
        debug(`Compacted terminal run ${runId} (status=${status})`);
      } catch (err) {
        debug(`Failed to compact run ${runId}`, { error: err });
      }
    }
  }

  return compactedCount;
}
