import {
  FieldValue,
  type DocumentData,
  type DocumentReference,
  type Query,
  type QuerySnapshot,
  type Transaction,
} from '@google-cloud/firestore';

/** What an event handler reads of a stored document. */
export interface DocSnap {
  readonly exists: boolean;
  readonly ref: DocumentReference;
  data(): DocumentData | undefined;
}

/**
 * The transaction surface the event handlers use. A Firestore `Transaction`
 * satisfies it, and so does `PlannedTransaction`, which lets one handler body
 * serve a single write and a planned batch alike.
 */
export interface EventTx {
  get(ref: DocumentReference): Promise<DocSnap>;
  get(query: Query): Promise<QuerySnapshot>;
  getAll(...refs: DocumentReference[]): Promise<DocSnap[]>;
  create(ref: DocumentReference, data: DocumentData): unknown;
  set(ref: DocumentReference, data: DocumentData): unknown;
  update(ref: DocumentReference, data: DocumentData): unknown;
  delete(ref: DocumentReference): unknown;
}

type Pending =
  | { kind: 'create'; data: DocumentData }
  | { kind: 'set'; data: DocumentData }
  | { kind: 'patch'; fields: DocumentData }
  | { kind: 'delete' };

const deleteSentinel = FieldValue.delete();

function isDeleteSentinel(value: unknown): boolean {
  return value instanceof FieldValue && value.isEqual(deleteSentinel);
}

/** A document's fields with `undefined` dropped, as the client does on write. */
function defined(data: DocumentData): DocumentData {
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
}

function applyFields(base: DocumentData, fields: DocumentData): DocumentData {
  const next = { ...base };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (isDeleteSentinel(value)) delete next[key];
    else if (value instanceof FieldValue) {
      throw new Error(`PlannedTransaction does not plan the field transform on "${key}"`);
    } else next[key] = value;
  }
  return next;
}

/**
 * Plans a run of handlers against one real transaction. Reads go to the
 * transaction (first, as Firestore requires) with every planned write laid
 * over them, so each handler sees what the ones before it staged. Writes are
 * held back and `flush` stages them once, one per document.
 */
export class PlannedTransaction implements EventTx {
  private pending = new Map<string, { ref: DocumentReference; op: Pending }>();
  private readonly reads = new Map<string, DocSnap>();

  constructor(private readonly tx: Transaction) {}

  /** A marker to hand back to `rollback`, undoing the writes planned since. */
  savepoint(): unknown {
    return new Map(this.pending);
  }

  rollback(savepoint: unknown): void {
    if (!(savepoint instanceof Map)) throw new Error('Not a PlannedTransaction savepoint');
    this.pending = new Map(savepoint);
  }

  private snapOf(ref: DocumentReference, stored: DocumentData | undefined): DocSnap {
    return { exists: stored !== undefined, ref, data: () => stored };
  }

  private view(ref: DocumentReference): DocumentData | undefined {
    const entry = this.pending.get(ref.path);
    if (!entry) return this.reads.get(ref.path)?.data();
    switch (entry.op.kind) {
      case 'create':
      case 'set':
        return entry.op.data;
      case 'delete':
        return undefined;
      case 'patch': {
        const base = this.reads.get(ref.path)?.data();
        return base === undefined ? undefined : applyFields(base, entry.op.fields);
      }
    }
  }

  /** The document as planned so far, which the batch has read or written. */
  peek(ref: DocumentReference): DocumentData | undefined {
    const entry = this.pending.get(ref.path);
    if (!entry && !this.reads.has(ref.path)) {
      throw new Error(`PlannedTransaction has not read ${ref.path}`);
    }
    if (entry?.op.kind === 'patch' && !this.reads.has(ref.path)) {
      throw new Error(`PlannedTransaction has not read ${ref.path}`);
    }
    return this.view(ref);
  }

  async getAll(...refs: DocumentReference[]): Promise<DocSnap[]> {
    const unread = refs.filter((ref) => {
      const entry = this.pending.get(ref.path);
      const full = entry !== undefined && entry.op.kind !== 'patch';
      return !full && !this.reads.has(ref.path);
    });
    if (unread.length > 0) {
      const fetched = await this.tx.getAll(...unread);
      for (const snap of fetched) this.reads.set(snap.ref.path, snap);
    }
    return refs.map((ref) => this.snapOf(ref, this.view(ref)));
  }

  get(ref: DocumentReference): Promise<DocSnap>;
  get(query: Query): Promise<QuerySnapshot>;
  async get(target: DocumentReference | Query): Promise<DocSnap | QuerySnapshot> {
    if ('path' in target) {
      const [snap] = await this.getAll(target);
      return snap;
    }
    return this.tx.get(target);
  }

  create(ref: DocumentReference, data: DocumentData): void {
    const prior = this.pending.get(ref.path)?.op;
    if (prior && prior.kind !== 'delete') {
      throw new Error(`PlannedTransaction already holds a write to ${ref.path}`);
    }
    const next: Pending =
      prior?.kind === 'delete'
        ? { kind: 'set', data: defined(data) }
        : { kind: 'create', data: defined(data) };
    this.pending.set(ref.path, { ref, op: next });
  }

  set(ref: DocumentReference, data: DocumentData): void {
    const prior = this.pending.get(ref.path)?.op;
    const next: Pending =
      prior?.kind === 'create'
        ? { kind: 'create', data: defined(data) }
        : { kind: 'set', data: defined(data) };
    this.pending.set(ref.path, { ref, op: next });
  }

  update(ref: DocumentReference, fields: DocumentData): void {
    const prior = this.pending.get(ref.path)?.op;
    let next: Pending;
    switch (prior?.kind) {
      case 'create':
        next = { kind: 'create', data: applyFields(prior.data, fields) };
        break;
      case 'set':
        next = { kind: 'set', data: applyFields(prior.data, fields) };
        break;
      case 'patch':
        next = { kind: 'patch', fields: { ...prior.fields, ...defined(fields) } };
        break;
      case 'delete':
        throw new Error(`PlannedTransaction cannot update ${ref.path} after deleting it`);
      case undefined:
        next = { kind: 'patch', fields: defined(fields) };
        break;
    }
    this.pending.set(ref.path, { ref, op: next });
  }

  delete(ref: DocumentReference): void {
    this.pending.set(ref.path, { ref, op: { kind: 'delete' } });
  }

  /** Stage every planned write on the real transaction. */
  flush(): void {
    for (const { ref, op } of this.pending.values()) {
      switch (op.kind) {
        case 'create':
          this.tx.create(ref, op.data);
          break;
        case 'set':
          this.tx.set(ref, op.data);
          break;
        case 'patch':
          this.tx.update(ref, op.fields);
          break;
        case 'delete':
          this.tx.delete(ref);
          break;
      }
    }
  }
}
