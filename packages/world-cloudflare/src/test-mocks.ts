import { runBatch, type Batch } from './batch.js';
import { reserveRate, type RatePending, type RateResult } from './rate.js';
import { finishRate } from './apply-event.js';
import {
  applyTransfer,
  releaseTransfer,
  prepareTransfer,
  type Transfer,
  type TransferRole,
} from './transfer.js';
import { prepareCandidate, type Candidate } from './admission.js';
import { RunChange } from './run-change.js';
import { deleteSnapshot, loadSnapshot, saveSnapshot } from './snapshots.js';
import { tokenCoordinator, type HookPointer } from './token.js';
import type { CloudflareStorageConfig } from './storage.js';
/**
 * Test mocks for Node.js environment.
 *
 * The mock Durable Object stubs delegate to the SAME transactional
 * event-application core (`apply-event.ts`) as the real WorkflowRunDO, so
 * unit tests exercise the real guard/idempotency/pagination logic; only the
 * storage medium (an in-memory sorted map) is mocked.
 */

import type { AttributeChange, Event, Hook, Step, WorkflowRun } from '@workflow/world';
import {
  applyAttributeChanges,
  isTerminalWorkflowRunStatus,
  SPEC_VERSION_RATE_LIMITS,
  validateAttributeChanges,
  WorkflowRunSchema,
} from '@workflow/world';
import {
  applyEvent,
  purgeRunData,
  putRun,
  type ApplyEventOutcome,
  type ApplyEventRequest,
  EVENT_KEY_PREFIX,
  type EventStore,
  type EventStoreListOptions,
  HOOK_KEY_PREFIX,
  listByPrefix,
  lastCommittedSlot,
  STEP_KEY_PREFIX,
} from './apply-event.js';
import type { SetAttributesOutcome } from './durable-objects/WorkflowRunDO.js';
import { compact } from './util.js';

// In-memory storage for mock Durable Objects
const durableObjectData = new Map<string, Map<string, unknown>>();
const kvData = new Map<string, string>();

// Get storage for a specific DO instance
const getDOStorage = (doId: string): Map<string, unknown> => {
  let storage = durableObjectData.get(doId);
  if (!storage) {
    storage = new Map();
    durableObjectData.set(doId, storage);
  }
  return storage;
};

/**
 * In-memory {@link EventStore} over a Map, with lexicographically ordered
 * listing to match Durable Object storage semantics. The backing map is
 * resolved lazily on every operation so stubs survive clearMockData().
 */
function createMemoryStore(getData: () => Map<string, unknown>): EventStore {
  return {
    async get<T>(key: string): Promise<T | undefined> {
      return getData().get(key) as T | undefined;
    },
    async put<T>(key: string, value: T): Promise<void> {
      getData().set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return getData().delete(key);
    },
    async list<T>(options: EventStoreListOptions): Promise<Map<string, T>> {
      const data = getData();
      let keys = Array.from(data.keys())
        .filter((key) => key.startsWith(options.prefix))
        .sort();
      if (options.startAfter !== undefined) {
        const bound = options.startAfter;
        keys = keys.filter((key) => key > bound);
      }
      if (options.end !== undefined) {
        const bound = options.end;
        keys = keys.filter((key) => key < bound);
      }
      if (options.reverse) {
        keys = keys.reverse();
      }
      if (options.limit !== undefined) {
        keys = keys.slice(0, options.limit);
      }
      return new Map(keys.map((key) => [key, data.get(key) as T]));
    },
  };
}

interface InflightClaim {
  messageId: string;
  claimedAt: number;
}

/**
 * Mock Durable Object stub with the same RPC surface as WorkflowRunDO.
 */
class MockWorkflowRunDOStub {
  private store: EventStore;
  /** Serializes writes per DO, mirroring the real DO's storage transaction:
   * concurrent applyEvent calls arbitrate slots one at a time. */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(
    runId: string,
    private env: CloudflareStorageConfig['env'],
  ) {
    this.store = createMemoryStore(() => getDOStorage(runId));
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(operation, operation);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  async applyBatch(batch: Batch) {
    const attempt = await this.serialize(() =>
      runBatch(
        batch,
        async (operation) => {
          const snapshot = new Map(getDOStorage(batch.runId));
          const attempt = await operation(createMemoryStore(() => snapshot));
          if ('result' in attempt) durableObjectData.set(batch.runId, snapshot);
          return attempt;
        },
        (pending) =>
          this.env.WORKFLOW_DB.get(
            this.env.WORKFLOW_DB.idFromName('rate:' + pending.call.key),
          ).reserveRate(pending),
      ),
    );
    if ('result' in attempt) this.changes.notify();
    return attempt;
  }

  async reserveRate(pending: RatePending) {
    return this.serialize(() => reserveRate(this.store, pending));
  }

  async finishRate(pending: RatePending, decision: RateResult | null) {
    const result = await this.serialize(() => finishRate(this.store, pending, decision));
    this.changes.notify();
    return result;
  }

  async prepareTransfer(transfer: Transfer, role: TransferRole, origin?: Hook['claimedFrom']) {
    return this.serialize(() => prepareTransfer(this.store, transfer, role, origin));
  }
  async applyTransfer(id: string) {
    await this.serialize(() => applyTransfer(this.store, id));
    this.changes.notify();
  }
  async releaseTransfer(id: string) {
    return this.serialize(() => releaseTransfer(this.store, id));
  }

  async prepareAdmission(request: ApplyEventRequest) {
    return this.serialize(() => prepareCandidate(this.store, request));
  }
  async getCandidate() {
    return this.store.get<Candidate>('candidate');
  }

  async createTokenHook(token: string, request: ApplyEventRequest) {
    return this.serialize(() => tokenCoordinator(this.store, this.env, token).create(request));
  }

  async releaseTokenHook(token: string, runId: string, hookId: string) {
    return this.serialize(() =>
      tokenCoordinator(this.store, this.env, token).release(runId, hookId),
    );
  }

  async getTokenHook(token: string) {
    return this.serialize(() => tokenCoordinator(this.store, this.env, token).owner());
  }

  async pendingHookReleases() {
    return Array.from(
      (await this.store.list<{ hookId: string; token: string }>({ prefix: 'release:' })).values(),
    );
  }
  async finishHookRelease(hookId: string) {
    await this.store.delete('release:' + hookId);
  }

  async purgeData(runId: string) {
    return this.serialize(() => purgeRunData(this.store, runId, new Date()));
  }

  private changes = new RunChange();

  async awaitEvents(cursor?: string) {
    return this.changes.wait(
      () => this.listEvents({ cursor, limit: 100 }),
      (page) => page.data.length > 0,
      5000,
    );
  }

  async awaitRun(timeoutMs: number) {
    return this.changes.wait(
      () => this.getRun(),
      (run) => !run || isTerminalWorkflowRunStatus(run.status),
      timeoutMs,
    );
  }

  async applyEvent(request: ApplyEventRequest): Promise<ApplyEventOutcome> {
    const result = await this.serialize(() =>
      applyEvent(this.store, { ...request, now: new Date() }),
    );
    if (result.ok && result.event) this.changes.notify();
    return result;
  }

  async setAttributes(
    changes: AttributeChange[],
    options?: { allowReservedAttributes?: boolean },
  ): Promise<SetAttributesOutcome> {
    return this.serialize(() => this.setAttributesImpl(changes, options));
  }

  private async setAttributesImpl(
    changes: AttributeChange[],
    options?: { allowReservedAttributes?: boolean },
  ): Promise<SetAttributesOutcome> {
    const run = await this.store.get<WorkflowRun>('run');
    if (!run) {
      return { ok: false, code: 'RUN_NOT_FOUND', message: 'Run not found' };
    }
    // Mirrors WorkflowRunDO.setAttributes: refuse newer-spec runs.
    if (run.specVersion !== undefined && run.specVersion > SPEC_VERSION_RATE_LIMITS) {
      return {
        ok: false,
        code: 'RUN_NOT_SUPPORTED',
        message: `Run requires a newer world (run specVersion ${run.specVersion}, world ${SPEC_VERSION_RATE_LIMITS})`,
        runSpecVersion: run.specVersion,
      };
    }
    try {
      validateAttributeChanges(changes, {
        existingKeys: Object.keys(run.attributes ?? {}),
        allowReservedAttributes: options?.allowReservedAttributes === true,
      });
    } catch (error) {
      return {
        ok: false,
        code: 'ATTRIBUTE_INVALID',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const updated = WorkflowRunSchema.parse(
      compact({
        ...run,
        attributes: applyAttributeChanges(run.attributes ?? {}, changes),
        updatedAt: new Date(),
      }),
    );
    await putRun(this.store, updated);
    return { ok: true, attributes: updated.attributes };
  }

  async deleteSnapshot() {
    return this.serialize(() => deleteSnapshot(this.store));
  }

  async loadSnapshot() {
    return this.serialize(() => loadSnapshot(this.store));
  }

  async saveSnapshot(bytes: Uint8Array) {
    return this.serialize(() => saveSnapshot(this.store, bytes));
  }

  async readRunRevision(includeRun: boolean) {
    return this.serialize(async () => {
      const store = this.store;
      const revision = (await store.get<number>('runRevision')) ?? 0;
      const run = includeRun ? ((await store.get<WorkflowRun>('run')) ?? null) : null;
      return { run, revision };
    });
  }

  async getRun(): Promise<WorkflowRun | null> {
    const run = await this.store.get<WorkflowRun>('run');
    return run ?? null;
  }

  async getHookPointer() {
    return await this.store.get<HookPointer | null>('pointer');
  }
  async setHookPointer(pointer: HookPointer) {
    await this.store.put('pointer', pointer);
  }
  async releaseHookPointer(runId: string, token: string) {
    await this.serialize(async () => {
      const pointer = await this.store.get<HookPointer | null>('pointer');
      if (pointer === undefined || (pointer?.runId === runId && pointer.token === token))
        await this.store.put('pointer', null);
    });
  }

  async getHook(hookId: string): Promise<Hook | null> {
    return (await this.store.get<Hook>(HOOK_KEY_PREFIX + hookId)) ?? null;
  }

  async getStep(stepId: string): Promise<Step | null> {
    const step = await this.store.get<Step>(`${STEP_KEY_PREFIX}${stepId}`);
    return step ?? null;
  }

  async getEvent(eventId: string): Promise<Event | null> {
    const event = await this.store.get<Event>(`${EVENT_KEY_PREFIX}${eventId}`);
    return event ?? null;
  }

  async listEvents(params?: { limit?: number; cursor?: string; sortOrder?: 'asc' | 'desc' }) {
    return this.serialize(async () => {
      const store = this.store;
      const seq = await lastCommittedSlot(store);
      const seqInBand = (await store.get<number>('seqInBand')) ?? (seq ? 1 : 0);
      const page = await listByPrefix<Event>(
        store,
        EVENT_KEY_PREFIX,
        {
          limit: params?.limit,
          cursor: params?.cursor,
          sortOrder: params?.sortOrder ?? 'asc',
        },
        (event) => event.eventId,
      );
      return { ...page, snapshot: seq === null ? undefined : { seq, seqInBand } };
    });
  }

  async listSteps(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ data: Step[]; cursor: string | null; hasMore: boolean }> {
    return listByPrefix<Step>(
      this.store,
      STEP_KEY_PREFIX,
      { limit: params?.limit ?? 20, cursor: params?.cursor },
      (step) => step.stepId,
    );
  }

  async listHooks(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ data: Hook[]; cursor: string | null; hasMore: boolean }> {
    return listByPrefix<Hook>(
      this.store,
      HOOK_KEY_PREFIX,
      { limit: params?.limit ?? 100, cursor: params?.cursor },
      (hook) => hook.hookId,
    );
  }

  async claimInflight(params: { messageId: string; staleMs: number }): Promise<{
    claimed: boolean;
  }> {
    const existing = await this.store.get<InflightClaim>('claim');
    const now = Date.now();
    if (
      existing &&
      existing.messageId !== params.messageId &&
      now - existing.claimedAt < params.staleMs
    ) {
      return { claimed: false };
    }
    await this.store.put<InflightClaim>('claim', { messageId: params.messageId, claimedAt: now });
    return { claimed: true };
  }

  async releaseInflight(messageId: string): Promise<void> {
    const owner = await this.store.get<InflightClaim>('claim');
    if (owner?.messageId === messageId) await this.store.delete('claim');
  }
}

/**
 * Mock KV Namespace with real cursor pagination semantics: the cursor
 * continues after the last key returned by the previous list call, and
 * `list_complete` reflects whether further keys exist.
 */
class MockKVNamespace {
  async get(key: string): Promise<string | null> {
    return kvData.get(key) ?? null;
  }

  async put(key: string, value: string): Promise<void> {
    kvData.set(key, value);
  }

  async delete(key: string): Promise<void> {
    kvData.delete(key);
  }

  async list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }> {
    const prefix = options?.prefix || '';
    const limit = options?.limit || 1000;

    let matchingKeys = Array.from(kvData.keys())
      .filter((key) => key.startsWith(prefix))
      .sort();

    if (options?.cursor) {
      const cursor = options.cursor;
      matchingKeys = matchingKeys.filter((key) => key > cursor);
    }

    const page = matchingKeys.slice(0, limit);
    const listComplete = matchingKeys.length <= limit;

    return {
      keys: page.map((name) => ({ name })),
      list_complete: listComplete,
      cursor: listComplete ? undefined : page.at(-1),
    };
  }
}

/**
 * Mock StreamDO stub with the same RPC surface as the real StreamDO
 * (chunk storage + per-run stream registry roles).
 */
class MockStreamDOStub {
  private chunks: Uint8Array[] = [];
  private closed = false;
  private registry = new Set<string>();

  private writers = new Map<string, number>();
  async writeGroup(id: string, seq: number, chunks: Uint8Array[]) {
    const expected = this.writers.get(id) ?? 0;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > expected)
      throw new RangeError('Invalid stream writer sequence');
    if (this.closed) throw new Error('Cannot write to a closed stream');
    if (seq + chunks.length <= expected) return;
    this.chunks.push(...chunks.slice(expected - seq));
    this.writers.set(id, seq + chunks.length);
  }

  async writeChunk(data: Uint8Array): Promise<number | null> {
    // Sentinel contract shared with the real StreamDO: null = closed.
    if (this.closed) {
      return null;
    }
    this.chunks.push(data);
    return this.chunks.length - 1;
  }

  async closeStream(): Promise<void> {
    this.closed = true;
  }

  async getChunks(params: { startIndex: number; limit: number }): Promise<{
    chunks: Uint8Array[];
    done: boolean;
    tailIndex: number;
  }> {
    const start = Math.max(0, params.startIndex);
    return {
      chunks: this.chunks.slice(start, start + params.limit),
      done: this.closed,
      tailIndex: this.chunks.length - 1,
    };
  }

  async getInfo(): Promise<{ tailIndex: number; done: boolean }> {
    return { tailIndex: this.chunks.length - 1, done: this.closed };
  }

  private purged = false;
  async resolveStream(name: string, register: boolean): Promise<'scoped' | null> {
    if (this.purged) return null;
    if (register) this.registry.add(name);
    return 'scoped';
  }
  async sealRegistry() {
    this.purged = true;
    return Array.from(this.registry, (name) => ({ name, legacy: false }));
  }
  async purgeChunks() {
    this.chunks = [];
    this.closed = true;
  }

  async registerStream(name: string): Promise<void> {
    this.registry.add(name);
  }

  async listStreams(): Promise<string[]> {
    return Array.from(this.registry).sort();
  }
}

/**
 * Mock Durable Object Namespace
 */
class MockDurableObjectNamespace<T> {
  private stubs = new Map<string, T>();

  constructor(private createStub: (name: string) => T) {}

  idFromName(name: string): { toString(): string } {
    return { toString: () => name };
  }

  get(id: { toString(): string }): T {
    const idStr = id.toString();
    let stub = this.stubs.get(idStr);
    if (!stub) {
      stub = this.createStub(idStr);
      this.stubs.set(idStr, stub);
    }
    return stub;
  }
}

/**
 * Create mock environment for tests
 */
export function createMockEnv() {
  const index = new MockKVNamespace();
  const db: MockDurableObjectNamespace<MockWorkflowRunDOStub> = new MockDurableObjectNamespace(
    (name) => new MockWorkflowRunDOStub(name, { WORKFLOW_DB: db, WORKFLOW_INDEX: index }),
  );
  return {
    WORKFLOW_DB: db,
    WORKFLOW_INDEX: index,
    WORKFLOW_QUEUE: {
      send: async () => {},
    },
    WORKFLOW_STREAMS: new MockDurableObjectNamespace(() => new MockStreamDOStub()),
  };
}

/**
 * Clear all mock data (for test cleanup)
 */
export function clearMockData() {
  durableObjectData.clear();
  kvData.clear();
}
