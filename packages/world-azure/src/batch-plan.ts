import { BulkOperationType } from '@azure/cosmos';
import type { JSONObject, OperationInput } from '@azure/cosmos';
import { WorkflowWorldError } from '@workflow/errors';
import { isTerminalWorkflowRunStatus, TERMINAL_WORKFLOW_RUN_STATUSES } from '@workflow/world';
import type { RateReceipt } from './rate-limits.js';
import { BatchOperationError } from './util.js';

type PlanDoc = Record<string, unknown>;

/** Operations one Cosmos transactional batch accepts. */
export const MAX_BATCH_OPERATIONS = 100;
/** Payload bytes one Cosmos transactional batch accepts. */
export const MAX_BATCH_BYTES = 2 * 1024 * 1024;

/** Condition of the guard patch: the run is not terminal. */
export const LIVE_RUN_CONDITION = `from c where NOT (c.status IN (${TERMINAL_WORKFLOW_RUN_STATUSES.map((status) => `'${status}'`).join(', ')}))`;

interface Entry {
  /** The stored document when first read, absent when it did not exist. */
  original: PlanDoc | undefined;
  current: PlanDoc | undefined;
  etag: string | undefined;
  touched: boolean;
}

interface Savepoint {
  entries: Map<string, Entry>;
  cursor: number;
  afterCommit: number;
  receipts: number;
}

/**
 * The writes of one batch attempt, held in memory. Handlers read through it
 * and commit into it exactly as they would against the container, so each
 * item sees the items planned before it. {@link finalize} turns the net
 * effect into one transactional batch for the run's partition.
 */
export class BatchPlan {
  /** Next event slot to hand out. */
  cursor: number;
  /** Rate reservations to settle once the batch commits, or release if it does not. */
  receipts: RateReceipt[] = [];
  /** Work that follows a committed batch (terminal cleanup, retention purge). */
  afterCommit: (() => Promise<void>)[] = [];
  /** The run's in-band count as verified at the start of the attempt. */
  fence: { doc: PlanDoc; etag: string; seqInBand: number } | undefined;

  private entries = new Map<string, Entry>();
  private version = 0;

  constructor(
    readonly runId: string,
    firstSlot: number,
    private readonly readStored: (docId: string) => Promise<PlanDoc | undefined>,
  ) {
    this.cursor = firstSlot;
  }

  savepoint(): Savepoint {
    return {
      entries: new Map([...this.entries].map(([id, entry]) => [id, { ...entry }])),
      cursor: this.cursor,
      afterCommit: this.afterCommit.length,
      receipts: this.receipts.length,
    };
  }

  /** Undo everything planned since `point`; returns the receipts that dropped out. */
  rollback(point: Savepoint): RateReceipt[] {
    this.entries = point.entries;
    this.cursor = point.cursor;
    this.afterCommit.length = point.afterCommit;
    return this.receipts.splice(point.receipts);
  }

  private async load(id: string): Promise<Entry> {
    let entry = this.entries.get(id);
    if (!entry) {
      const stored = await this.readStored(id);
      entry = {
        original: stored,
        current: stored,
        etag: typeof stored?._etag === 'string' ? stored._etag : undefined,
        touched: false,
      };
      this.entries.set(id, entry);
    }
    return entry;
  }

  /** A copy of the document as the plan holds it, safe for the caller to mutate. */
  async read(id: string): Promise<PlanDoc | undefined> {
    const { current, etag } = await this.load(id);
    if (!current) return undefined;
    return { ...current, ...(etag !== undefined && { _etag: etag }) };
  }

  private write(entry: Entry, doc: PlanDoc | undefined): void {
    entry.current = doc && { ...doc };
    entry.etag = doc === undefined ? undefined : `plan:${++this.version}`;
    entry.touched = true;
  }

  /**
   * Apply operations as one commit would: all or none, failing with the index
   * and status the store would have reported. The first `eventOps` operations
   * are event creates, whose ids the slot cursor makes unique.
   */
  async apply(operations: readonly OperationInput[], eventOps: number): Promise<void> {
    const saved = this.savepoint();
    try {
      for (const [index, operation] of operations.entries()) {
        await this.applyOne(operation, index, index < eventOps);
      }
    } catch (error: unknown) {
      const entries = saved.entries;
      this.entries = entries;
      throw error;
    }
  }

  private async applyOne(operation: OperationInput, index: number, isEvent: boolean) {
    switch (operation.operationType) {
      case BulkOperationType.Create: {
        const body = operation.resourceBody as PlanDoc;
        const id = body.id as string;
        if (isEvent) {
          const entry: Entry = {
            original: undefined,
            current: undefined,
            etag: undefined,
            touched: false,
          };
          this.entries.set(id, entry);
          this.write(entry, body);
          return;
        }
        const entry = await this.load(id);
        if (entry.current) throw new BatchOperationError(index, 409);
        this.write(entry, body);
        return;
      }
      case BulkOperationType.Replace: {
        const entry = await this.load(operation.id);
        if (!entry.current) throw new BatchOperationError(index, 404);
        if (operation.ifMatch !== undefined && operation.ifMatch !== entry.etag) {
          throw new BatchOperationError(index, 412);
        }
        this.write(entry, operation.resourceBody as PlanDoc);
        return;
      }
      case BulkOperationType.Delete: {
        const entry = await this.load(operation.id);
        if (!entry.current) throw new BatchOperationError(index, 404);
        this.write(entry, undefined);
        return;
      }
      case BulkOperationType.Patch: {
        const patch = operation.resourceBody as { condition?: string };
        if (patch.condition !== LIVE_RUN_CONDITION) {
          throw new WorkflowWorldError('A batch plan only supports the live-run guard patch', {
            status: 500,
          });
        }
        const entry = await this.load(operation.id);
        if (!entry.current) throw new BatchOperationError(index, 404);
        if (isTerminalWorkflowRunStatus(entry.current.status as string)) {
          throw new BatchOperationError(index, 412);
        }
        return;
      }
      default:
        throw new WorkflowWorldError(`A batch plan cannot apply a ${operation.operationType}`, {
          status: 500,
        });
    }
  }

  /**
   * The net operations of the plan: one per touched document, each fenced by
   * the etag it was first read at, plus a guard that the run was not ended
   * meanwhile when the plan relied on its live state without rewriting it.
   * `trailing` operations (the in-band count) go last.
   */
  finalize(trailing: readonly OperationInput[]): OperationInput[] {
    const runDocId = `run:${this.runId}`;
    const operations: OperationInput[] = [];
    for (const [id, entry] of this.entries) {
      const { original, current } = entry;
      if (entry.touched) {
        if (original === undefined && current !== undefined) {
          const { _etag: _planned, ...body } = current;
          operations.push({
            operationType: BulkOperationType.Create,
            resourceBody: body as unknown as JSONObject,
          });
        } else if (original !== undefined && current === undefined) {
          operations.push({
            operationType: BulkOperationType.Delete,
            id,
          });
        } else if (original !== undefined && current !== undefined) {
          operations.push({
            operationType: BulkOperationType.Replace,
            id,
            ...(typeof original._etag === 'string' && { ifMatch: original._etag }),
            resourceBody: {
              ...current,
              ...(original._etag !== undefined && { _etag: original._etag }),
            } as unknown as JSONObject,
          });
        }
      } else if (
        id === runDocId &&
        original !== undefined &&
        !isTerminalWorkflowRunStatus(original.status as string)
      ) {
        operations.push({
          operationType: BulkOperationType.Patch,
          id,
          resourceBody: {
            operations: [
              { op: 'set', path: '/specVersion', value: original.specVersion as number },
            ],
            condition: LIVE_RUN_CONDITION,
          },
        });
      }
    }
    operations.push(...trailing);
    return operations;
  }
}

/**
 * Refuse a batch that one transactional batch cannot hold, loudly: splitting
 * it would break the consecutive block and the atomic fence.
 */
export function assertFitsOneBatch(operations: readonly OperationInput[], items: number): void {
  if (operations.length > MAX_BATCH_OPERATIONS) {
    throw new WorkflowWorldError(
      `This batch of ${items} items needs ${operations.length} database operations, over the ${MAX_BATCH_OPERATIONS} one atomic batch holds. Send fewer items per batch; it is never split.`,
      { status: 400 },
    );
  }
  const bytes = Buffer.byteLength(JSON.stringify(operations));
  if (bytes > MAX_BATCH_BYTES) {
    throw new WorkflowWorldError(
      `This batch of ${items} items is ${bytes} bytes, over the ${MAX_BATCH_BYTES} one atomic batch holds. Send fewer items per batch; it is never split.`,
      { status: 400 },
    );
  }
}
