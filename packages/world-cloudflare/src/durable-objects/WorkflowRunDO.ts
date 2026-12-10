import { runBatch, type Batch } from '../batch.js';
import { reserveRate, type RatePending, type RateResult } from '../rate.js';
import { finishRate } from '../apply-event.js';
import {
  applyTransfer,
  releaseTransfer,
  prepareTransfer,
  type Transfer,
  type TransferRole,
} from '../transfer.js';
import { prepareCandidate, type Candidate } from '../admission.js';
import { RunChange } from '../run-change.js';
import { deleteSnapshot, loadSnapshot, saveSnapshot } from '../snapshots.js';
import { tokenCoordinator, type HookPointer } from '../token.js';
import type { CloudflareStorageConfig } from '../storage.js';
import { DurableObject } from 'cloudflare:workers';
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
  HOOK_KEY_PREFIX,
  listByPrefix,
  lastCommittedSlot,
  STEP_KEY_PREFIX,
} from '../apply-event.js';
import { compact } from '../util.js';

/** Structured outcome for setAttributes; typed errors do not survive RPC. */
export type SetAttributesOutcome =
  | { ok: true; attributes: Record<string, string> }
  | { ok: false; code: 'RUN_NOT_FOUND' | 'ATTRIBUTE_INVALID'; message: string }
  | { ok: false; code: 'RUN_NOT_SUPPORTED'; message: string; runSpecVersion: number };

/**
 * Current schema version for DO storage.
 * Increment when making breaking changes to the storage layout.
 * Migrations run lazily on first request after deploy.
 *
 * v2: one storage key per event ('event:<eventId>'), step ('step:<stepId>')
 * and hook ('hook:<hookId>') instead of single aggregate values. This package
 * is pre-production, so the migration simply drops the legacy aggregates.
 */
const CURRENT_SCHEMA_VERSION = 2;

/**
 * Migration functions keyed by target version.
 * Each migration upgrades storage from (version - 1) to version.
 * The transaction parameter provides get/put/delete within a transactional context.
 */
const MIGRATIONS: Record<number, (txn: DurableObjectTransaction) => Promise<void>> = {
  2: async (txn) => {
    // Pre-production layout change: drop the v1 aggregate values.
    await txn.delete('events');
    await txn.delete('steps');
    await txn.delete('hooks');
  },
};

/**
 * Ensure the DO storage schema is up to date.
 * Runs any pending migrations sequentially inside transactions,
 * persisting the version after each successful migration.
 * Safe to call on every request -- it's a no-op when already current.
 */
async function ensureSchemaUpToDate(storage: DurableObjectStorage): Promise<void> {
  const stored = (await storage.get<number>('schema_version')) ?? 1;

  for (let v = stored + 1; v <= CURRENT_SCHEMA_VERSION; v++) {
    const migration = MIGRATIONS[v];
    if (migration) {
      await storage.transaction(async (txn) => {
        await migration(txn);
        await txn.put('schema_version', v);
      });
    } else {
      await storage.put('schema_version', v);
    }
  }
}

/**
 * Adapt DO storage (or a transaction) to the {@link EventStore} interface
 * shared with the test mocks. No casts: the methods line up structurally,
 * this just pins the subset we rely on.
 */
class ValueSizeError extends RangeError {}

function storeFrom(storage: DurableObjectStorage | DurableObjectTransaction): EventStore {
  return {
    get: (key) => storage.get(key),
    put: async (key, value) => {
      try {
        await storage.put(key, value);
      } catch (error) {
        if (
          error instanceof Error &&
          /too (?:large|big)|size limit|SQLITE_TOOBIG/i.test(error.message)
        ) {
          throw new ValueSizeError(
            `Durable Object SQLite value exceeds the storage limit for ${key}`,
            { cause: error },
          );
        }
        throw error;
      }
    },
    delete: (key) => storage.delete(key),
    list: (options) => storage.list(options),
  };
}

interface InflightClaim {
  messageId: string;
  claimedAt: number;
}

/**
 * Durable Object for managing a single workflow run's state.
 *
 * All event-sourced writes go through {@link applyEvent} inside a single
 * storage transaction: guard checks, the event append, and the entity
 * mutation are atomic even if the DO is evicted mid-operation.
 *
 * Instances named `claim:<queueName>:<idempotencyKey>` are used purely as
 * queue-message dedup claims (see claimInflight/releaseInflight).
 */
export class WorkflowRunDO extends DurableObject<CloudflareStorageConfig['env']> {
  private schemaReady: Promise<void> | null = null;

  /**
   * Lazily ensure schema migrations have run.
   * Memoized so it only runs once per DO instantiation.
   */
  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = ensureSchemaUpToDate(this.ctx.storage);
    }
    return this.schemaReady;
  }

  /**
   * Apply an event: validate, guard, append the event and mutate the entity
   * in ONE storage transaction. Guard failures are returned as structured
   * outcomes (not thrown) because typed errors do not survive the RPC
   * boundary with their `name` intact.
   */
  async applyBatch(batch: Batch) {
    await this.ensureSchema();
    const attempt = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        return await runBatch(
          batch,
          (operation) =>
            this.ctx.storage.transaction(async (txn) => {
              const attempt = await operation(storeFrom(txn));
              if (!('result' in attempt)) txn.rollback();
              return attempt;
            }),
          (pending) =>
            this.env.WORKFLOW_DB.get(
              this.env.WORKFLOW_DB.idFromName('rate:' + pending.call.key),
            ).reserveRate(pending),
        );
      } catch (error) {
        if (error instanceof ValueSizeError)
          return {
            failure: {
              ok: false as const,
              code: 'VALUE_TOO_LARGE' as const,
              message: error.message,
            },
          };
        throw error;
      }
    });
    if ('result' in attempt) this.changes.notify();
    return attempt;
  }

  async reserveRate(pending: RatePending) {
    return this.ctx.storage.transaction((txn) => reserveRate(storeFrom(txn), pending));
  }

  async finishRate(pending: RatePending, decision: RateResult | null) {
    const result = await this.ctx.storage.transaction((txn) =>
      finishRate(storeFrom(txn), pending, decision),
    );
    this.changes.notify();
    return result;
  }

  async prepareTransfer(transfer: Transfer, role: TransferRole, origin?: Hook['claimedFrom']) {
    return this.ctx.storage.transaction((txn) =>
      prepareTransfer(storeFrom(txn), transfer, role, origin),
    );
  }
  async applyTransfer(id: string) {
    await this.ctx.storage.transaction((txn) => applyTransfer(storeFrom(txn), id));
    this.changes.notify();
  }
  async releaseTransfer(id: string) {
    return this.ctx.storage.transaction((txn) => releaseTransfer(storeFrom(txn), id));
  }

  async prepareAdmission(request: ApplyEventRequest) {
    return this.ctx.storage.transaction((txn) => prepareCandidate(storeFrom(txn), request));
  }
  async getCandidate() {
    return this.ctx.storage.get<Candidate>('candidate');
  }

  async createTokenHook(token: string, request: ApplyEventRequest) {
    return this.ctx.blockConcurrencyWhile(() =>
      tokenCoordinator(storeFrom(this.ctx.storage), this.env, token).create(request),
    );
  }

  async releaseTokenHook(token: string, runId: string, hookId: string) {
    return this.ctx.blockConcurrencyWhile(() =>
      tokenCoordinator(storeFrom(this.ctx.storage), this.env, token).release(runId, hookId),
    );
  }

  async getTokenHook(token: string) {
    return this.ctx.blockConcurrencyWhile(() =>
      tokenCoordinator(storeFrom(this.ctx.storage), this.env, token).owner(),
    );
  }

  async pendingHookReleases() {
    return Array.from(
      (
        await this.ctx.storage.list<{ hookId: string; token: string }>({ prefix: 'release:' })
      ).values(),
    );
  }
  async finishHookRelease(hookId: string) {
    await this.ctx.storage.delete('release:' + hookId);
  }

  async purgeData(runId: string) {
    return this.ctx.storage.transaction((txn) => purgeRunData(storeFrom(txn), runId, new Date()));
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
    await this.ensureSchema();
    try {
      const result = await this.ctx.storage.transaction(async (txn) =>
        applyEvent(storeFrom(txn), { ...request, now: new Date() }),
      );
      if (result.ok && result.event) this.changes.notify();
      return result;
    } catch (error) {
      if (error instanceof ValueSizeError)
        return { ok: false, code: 'VALUE_TOO_LARGE', message: error.message };
      throw error;
    }
  }

  /**
   * Direct attribute merge for `runs.experimentalSetAttributes`. Read,
   * validate, merge and write in ONE storage transaction; no event is
   * appended (this is the stopgap API the attr_set event will replace).
   */
  async setAttributes(
    changes: AttributeChange[],
    options?: { allowReservedAttributes?: boolean },
  ): Promise<SetAttributesOutcome> {
    await this.ensureSchema();
    return await this.ctx.storage.transaction(async (txn) => {
      const run = await txn.get<WorkflowRun>('run');
      if (!run) {
        return { ok: false as const, code: 'RUN_NOT_FOUND' as const, message: 'Run not found' };
      }
      // Same newer-spec refusal as applyEvent: this world must not mutate a
      // run it cannot fully read.
      if (run.specVersion !== undefined && run.specVersion > SPEC_VERSION_RATE_LIMITS) {
        return {
          ok: false as const,
          code: 'RUN_NOT_SUPPORTED' as const,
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
          ok: false as const,
          code: 'ATTRIBUTE_INVALID' as const,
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
      await putRun(storeFrom(txn), updated);
      return { ok: true as const, attributes: updated.attributes };
    });
  }

  /**
   * Get the workflow run
   */
  async deleteSnapshot() {
    return this.ctx.storage.transaction((txn) => deleteSnapshot(storeFrom(txn)));
  }

  async loadSnapshot() {
    return this.ctx.storage.transaction((txn) => loadSnapshot(storeFrom(txn)));
  }

  async saveSnapshot(bytes: Uint8Array) {
    return this.ctx.storage.transaction((txn) => saveSnapshot(storeFrom(txn), bytes));
  }

  async readRunRevision(includeRun: boolean) {
    await this.ensureSchema();
    return this.ctx.storage.transaction(async (txn) => {
      const store = storeFrom(txn);
      const revision = (await store.get<number>('runRevision')) ?? 0;
      const run = includeRun ? ((await store.get<WorkflowRun>('run')) ?? null) : null;
      return { run, revision };
    });
  }

  async getRun(): Promise<WorkflowRun | null> {
    await this.ensureSchema();
    const run = await this.ctx.storage.get<WorkflowRun>('run');
    return run ?? null;
  }

  /**
   * Get a specific step
   */
  async getHookPointer() {
    return await this.ctx.storage.get<HookPointer | null>('pointer');
  }
  async setHookPointer(pointer: HookPointer) {
    await this.ctx.storage.put('pointer', pointer);
  }
  async releaseHookPointer(runId: string, token: string) {
    await this.ctx.storage.transaction(async (txn) => {
      const pointer = await txn.get<HookPointer | null>('pointer');
      if (pointer === undefined || (pointer?.runId === runId && pointer.token === token))
        await txn.put('pointer', null);
    });
  }

  async getHook(hookId: string): Promise<Hook | null> {
    return (await this.ctx.storage.get<Hook>(HOOK_KEY_PREFIX + hookId)) ?? null;
  }

  async getStep(stepId: string): Promise<Step | null> {
    await this.ensureSchema();
    const step = await this.ctx.storage.get<Step>(`${STEP_KEY_PREFIX}${stepId}`);
    return step ?? null;
  }

  /**
   * List steps with real limit/cursor pagination (cursor = last stepId).
   */
  async listSteps(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ data: Step[]; cursor: string | null; hasMore: boolean }> {
    await this.ensureSchema();
    return listByPrefix<Step>(
      storeFrom(this.ctx.storage),
      STEP_KEY_PREFIX,
      { limit: params?.limit ?? 20, cursor: params?.cursor },
      (step) => step.stepId,
    );
  }

  /**
   * Get a specific event
   */
  async getEvent(eventId: string): Promise<Event | null> {
    await this.ensureSchema();
    const event = await this.ctx.storage.get<Event>(`${EVENT_KEY_PREFIX}${eventId}`);
    return event ?? null;
  }

  /**
   * List events with real limit/cursor pagination. Events are keyed by their
   * zero-padded slot eventId, so storage order == slot order.
   */
  async listEvents(params?: { limit?: number; cursor?: string; sortOrder?: 'asc' | 'desc' }) {
    await this.ensureSchema();
    return this.ctx.storage.transaction(async (txn) => {
      const store = storeFrom(txn);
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

  /**
   * List hooks with real limit/cursor pagination (cursor = last hookId).
   */
  async listHooks(params?: {
    limit?: number;
    cursor?: string;
  }): Promise<{ data: Hook[]; cursor: string | null; hasMore: boolean }> {
    await this.ensureSchema();
    return listByPrefix<Hook>(
      storeFrom(this.ctx.storage),
      HOOK_KEY_PREFIX,
      { limit: params?.limit ?? 100, cursor: params?.cursor },
      (hook) => hook.hookId,
    );
  }

  /**
   * Claim a queue-message dedup slot. Used on DO instances dedicated to a
   * single idempotency key (`claim:<queueName>:<idempotencyKey>`).
   *
   * - Unclaimed -> claim and proceed.
   * - Claimed by the SAME messageId -> redelivery of the same message
   *   (previous attempt failed transiently) -> proceed.
   * - Claimed by a DIFFERENT messageId -> concurrent duplicate -> reject,
   *   unless the claim is stale (holder crashed / went to the DLQ without
   *   releasing), in which case the claim is stolen.
   */
  async claimInflight(params: {
    messageId: string;
    staleMs: number;
  }): Promise<{ claimed: boolean }> {
    await this.ensureSchema();
    return await this.ctx.storage.transaction(async (txn) => {
      const existing = await txn.get<InflightClaim>('claim');
      const now = Date.now();
      if (
        existing &&
        existing.messageId !== params.messageId &&
        now - existing.claimedAt < params.staleMs
      ) {
        return { claimed: false };
      }
      await txn.put<InflightClaim>('claim', { messageId: params.messageId, claimedAt: now });
      return { claimed: true };
    });
  }

  /**
   * Release a queue-message dedup claim after the message was fully handled.
   */
  async releaseInflight(messageId: string): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const owner = await txn.get<InflightClaim>('claim');
      if (owner?.messageId === messageId) await txn.delete('claim');
    });
  }
}
