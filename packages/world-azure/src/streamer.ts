import type { Container, OperationInput, SqlQuerySpec } from '@azure/cosmos';
import { BulkOperationType } from '@azure/cosmos';
import type {
  GetChunksOptions,
  StreamChunksResponse,
  StreamInfoResponse,
  StreamWriteSession,
  Streamer,
} from '@workflow/world';
import { monotonicFactory } from 'ulid';
import {
  assertBatchCommitted,
  BatchOperationError,
  debug,
  isConflictError,
  isNotFoundError,
  withCosmosRetry,
} from './util.js';

interface StreamerConfig {
  /** Container for stream chunks (partition key: /streamId) */
  streamsContainer: Container;
}

interface ChunkDoc {
  id: string;
  streamId: string;
  runId: string;
  /**
   * Full monotonic ULID (prefixed), the ordering and pagination key.
   * ULIDs generated in the same millisecond still sort correctly because the
   * monotonic factory increments the random suffix, unlike a numeric sequence
   * derived from the millisecond timestamp alone.
   */
  chunkId: string;
  /** Base64-encoded chunk payload (empty string for eof markers). */
  chunkData: string;
  eof: boolean;
  createdAt: string;
}

/** Opaque cursor payload for streams.getChunks pagination. */
interface ChunksCursor {
  /** Last chunkId of the previous page (exclusive lower bound). */
  c: string;
  /** 0-based data index of the first chunk on the next page. */
  i: number;
}

function encodeChunksCursor(cursor: ChunksCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64');
}

function decodeChunksCursor(cursor: string): ChunksCursor | undefined {
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64').toString('utf-8'));
    if (
      typeof decoded === 'object' &&
      decoded !== null &&
      typeof (decoded as ChunksCursor).c === 'string' &&
      typeof (decoded as ChunksCursor).i === 'number'
    ) {
      return decoded as ChunksCursor;
    }
  } catch {
    // Malformed cursor: treat as start-of-stream (matches world-local).
  }
  return undefined;
}

function decodeChunkData(doc: ChunkDoc): Uint8Array {
  return new Uint8Array(Buffer.from(doc.chunkData, 'base64'));
}

/**
 * Sorts before every real chunk id, so readers stop at it and see no data.
 * The marker's chunkId is shared; its document id carries the run, because
 * runs may share a stream name and so share a partition. Markers written
 * before runs were scoped use the bare id and still stop their own run.
 */
const PURGE_MARKER_ID = 'chnk_00000000000000000000000000';
const purgeMarkerDocId = (runId: string) => `${PURGE_MARKER_ID}:${runId}`;

export function createStreamer(config: StreamerConfig): Streamer & {
  /** Drop every chunk of a run's streams, leaving an end marker that serves nothing. */
  purgeRun(runId: string): Promise<void>;
} {
  const { streamsContainer } = config;
  const ulid = monotonicFactory();

  async function insertChunk(
    name: string,
    runId: string,
    chunkId: string,
    data: Buffer,
    eof: boolean,
    docId: string = chunkId,
  ): Promise<void> {
    await withCosmosRetry(() =>
      streamsContainer.items.create({
        id: docId,
        streamId: name,
        runId,
        chunkId,
        chunkData: data.toString('base64'),
        eof,
        createdAt: new Date().toISOString(),
      }),
    );
  }

  /** Cosmos batches hold 100 operations and 2 MB; stay well inside both. */
  const MAX_BATCH_OPERATIONS = 100;
  const MAX_BATCH_BYTES = 1_500_000;

  /**
   * Insert chunks with ids chosen by the caller, in same-partition batches.
   * A batch commits whole, so a 409 means an earlier attempt of the same
   * batch already landed and the ids are safe to retry.
   */
  async function insertChunks(
    name: string,
    runId: string,
    ids: string[],
    chunks: Buffer[],
    eof: boolean,
  ): Promise<void> {
    let start = 0;
    while (start < ids.length) {
      const operations: OperationInput[] = [];
      let bytes = 0;
      while (start + operations.length < ids.length && operations.length < MAX_BATCH_OPERATIONS) {
        const index = start + operations.length;
        const chunk = chunks[index] as Buffer;
        if (operations.length > 0 && bytes + chunk.length * 1.4 > MAX_BATCH_BYTES) break;
        bytes += chunk.length * 1.4;
        const chunkId = ids[index] as string;
        operations.push({
          operationType: BulkOperationType.Create,
          resourceBody: {
            id: chunkId,
            streamId: name,
            runId,
            chunkId,
            chunkData: chunk.toString('base64'),
            eof,
            createdAt: new Date().toISOString(),
          },
        });
      }
      try {
        await withCosmosRetry(async () => {
          const response = await streamsContainer.items.batch(operations, name);
          assertBatchCommitted(response);
        });
      } catch (error: unknown) {
        if (!(error instanceof BatchOperationError && error.code === 409)) throw error;
      }
      start += operations.length;
    }
  }

  /**
   * An ordered writer for one stream. A group that failed is retried under the
   * same chunk ids, so a write that committed before its reply was lost is
   * not stored twice.
   */
  function createWriteSession(runId: string, name: string): StreamWriteSession {
    let durable = 0;
    let closed = false;
    let tail: Promise<unknown> = Promise.resolve();
    let attempt: { seq: number; ids: string[] } | undefined;
    let closeId: string | undefined;
    const serial = <T>(task: () => Promise<T>): Promise<T> => {
      const next = tail.then(task);
      tail = next.catch(() => undefined);
      return next;
    };
    return {
      write(chunkSeq, chunks) {
        return serial(async () => {
          if (closed) throw new Error('Stream writer is closed');
          const end = chunkSeq + chunks.length;
          if (end <= durable) return;
          if (chunkSeq !== durable) {
            throw new Error(`Expected stream chunk sequence ${durable}, got ${chunkSeq}`);
          }
          const ids =
            attempt?.seq === chunkSeq && attempt.ids.length === chunks.length
              ? attempt.ids
              : chunks.map(() => `chnk_${ulid()}`);
          attempt = { seq: chunkSeq, ids };
          await insertChunks(
            name,
            runId,
            ids,
            chunks.map((chunk) => Buffer.from(chunk)),
            false,
          );
          durable = end;
          attempt = undefined;
        });
      },
      close() {
        return serial(async () => {
          if (closed) return;
          closeId ??= `chnk_${ulid()}`;
          await insertChunks(name, runId, [closeId], [Buffer.from([])], true);
          closed = true;
        });
      },
    };
  }

  /**
   * Fetch chunks for a stream in chunkId (ULID) order, strictly after the
   * given cursor. Passing `null` fetches from the start of the stream.
   */
  async function fetchChunksAfter(
    runId: string,
    name: string,
    afterChunkId: string | null,
  ): Promise<ChunkDoc[]> {
    const conditions = ['c.streamId = @streamId', 'c.runId = @runId'];
    const parameters: { name: string; value: string }[] = [
      { name: '@streamId', value: name },
      { name: '@runId', value: runId },
    ];
    if (afterChunkId !== null) {
      conditions.push('c.chunkId > @cursor');
      parameters.push({ name: '@cursor', value: afterChunkId });
    }
    const querySpec: SqlQuerySpec = {
      query: `SELECT * FROM c WHERE ${conditions.join(' AND ')} ORDER BY c.chunkId ASC`,
      parameters,
    };
    const { resources } = await withCosmosRetry(() =>
      streamsContainer.items.query<ChunkDoc>(querySpec, { partitionKey: name }).fetchAll(),
    );
    return resources;
  }

  async function purgeRun(runId: string): Promise<void> {
    const { resources: streamIds } = await withCosmosRetry(() =>
      streamsContainer.items
        .query<string>({
          query: 'SELECT DISTINCT VALUE c.streamId FROM c WHERE c.runId = @runId',
          parameters: [{ name: '@runId', value: runId }],
        })
        .fetchAll(),
    );
    for (const streamId of streamIds) {
      const { resources: ids } = await withCosmosRetry(() =>
        streamsContainer.items
          .query<string>(
            {
              query:
                'SELECT VALUE c.id FROM c WHERE c.streamId = @streamId AND c.runId = @runId AND c.chunkId != @marker',
              parameters: [
                { name: '@streamId', value: streamId },
                { name: '@runId', value: runId },
                { name: '@marker', value: PURGE_MARKER_ID },
              ],
            },
            { partitionKey: streamId },
          )
          .fetchAll(),
      );
      for (const id of ids) {
        try {
          await withCosmosRetry(() => streamsContainer.item(id, streamId).delete());
        } catch (error: unknown) {
          if (!isNotFoundError(error)) throw error;
        }
      }
      try {
        await insertChunk(
          streamId,
          runId,
          PURGE_MARKER_ID,
          Buffer.from([]),
          true,
          purgeMarkerDocId(runId),
        );
      } catch (error: unknown) {
        if (!isConflictError(error)) throw error;
      }
    }
  }

  return {
    purgeRun,
    streams: {
      createWriteSession,
      async write(runId: string, name: string, chunk: string | Uint8Array) {
        const chunkId = `chnk_${ulid()}` as `chnk_${string}`;
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
        await insertChunk(name, runId, chunkId, buffer, false);
      },

      async close(runId: string, name: string) {
        const chunkId = `chnk_${ulid()}` as `chnk_${string}`;
        await insertChunk(name, runId, chunkId, Buffer.from([]), true);
      },

      async get(runId: string, name: string, startIndex = 0) {
        let closed = false;
        let pollTimer: ReturnType<typeof setTimeout> | undefined;
        // Exclusive lower bound for the poll query: the last chunkId we have
        // seen (data or eof). Full-ULID comparison never collides, unlike a
        // millisecond-derived numeric sequence.
        let lastSeenChunkId: string | null = null;

        return new ReadableStream<Uint8Array>({
          async start(controller) {
            function finish() {
              closed = true;
              if (pollTimer) clearTimeout(pollTimer);
              controller.close();
            }

            /**
             * Enqueue chunks in order, skipping the first `skipCount` data
             * chunks. Returns 'eof' when the stream-end marker is reached;
             * anything ordered after the marker is never delivered.
             */
            function deliver(docs: ChunkDoc[], skipCount: number): 'eof' | 'continue' {
              let skipped = 0;
              for (const doc of docs) {
                lastSeenChunkId = doc.chunkId;
                if (doc.eof) {
                  finish();
                  return 'eof';
                }
                if (skipped < skipCount) {
                  skipped++;
                  continue;
                }
                controller.enqueue(decodeChunkData(doc));
              }
              return 'continue';
            }

            // Deliver the existing backlog, resolving a negative startIndex
            // against the number of data chunks currently written.
            const initial = await fetchChunksAfter(runId, name, null);
            const initialDataCount = initial.filter((doc) => !doc.eof).length;
            const resolvedStartIndex =
              startIndex < 0 ? Math.max(0, initialDataCount + startIndex) : startIndex;
            if (deliver(initial, resolvedStartIndex) === 'eof') return;

            // Poll for new chunks (Cosmos DB Change Feed alternative). Polling
            // is simpler and more reliable for this use case than the Change
            // Feed processor, which requires leases and is designed for
            // multi-consumer scenarios.
            function poll() {
              if (closed) return;

              fetchChunksAfter(runId, name, lastSeenChunkId)
                .then((docs) => {
                  if (closed) return;
                  if (deliver(docs, 0) === 'eof') return;
                  pollTimer = setTimeout(poll, 100);
                })
                .catch((err) => {
                  if (!closed) {
                    debug('[streams.get] Poll error:', err);
                    pollTimer = setTimeout(poll, 500);
                  }
                });
            }

            pollTimer = setTimeout(poll, 100);
          },

          cancel() {
            closed = true;
            if (pollTimer) {
              clearTimeout(pollTimer);
            }
          },
        });
      },

      async list(runId: string): Promise<string[]> {
        // Cross-partition query: chunk docs carry the owning runId.
        const querySpec: SqlQuerySpec = {
          query: 'SELECT DISTINCT VALUE c.streamId FROM c WHERE c.runId = @runId',
          parameters: [{ name: '@runId', value: runId }],
        };
        const { resources } = await withCosmosRetry(() =>
          streamsContainer.items.query<string>(querySpec).fetchAll(),
        );
        return resources;
      },

      async getChunks(
        runId: string,
        name: string,
        options?: GetChunksOptions,
      ): Promise<StreamChunksResponse> {
        const limit = Math.min(options?.limit ?? 100, 1000);
        const cursor = options?.cursor ? decodeChunksCursor(options.cursor) : undefined;
        const startAfter = cursor?.c ?? null;
        const startDataIndex = cursor?.i ?? 0;

        // Fetch one extra doc beyond the page so eof/hasMore can be detected
        // without another round-trip (the extra doc is either the eof marker
        // or proof that more data chunks exist).
        const conditions = ['c.streamId = @streamId', 'c.runId = @runId'];
        const parameters: { name: string; value: string | number }[] = [
          { name: '@streamId', value: name },
          { name: '@runId', value: runId },
        ];
        if (startAfter !== null) {
          conditions.push('c.chunkId > @cursor');
          parameters.push({ name: '@cursor', value: startAfter });
        }
        const querySpec: SqlQuerySpec = {
          query: `SELECT * FROM c WHERE ${conditions.join(' AND ')} ORDER BY c.chunkId ASC OFFSET 0 LIMIT @limit`,
          parameters: [...parameters, { name: '@limit', value: limit + 1 }],
        };
        const { resources } = await withCosmosRetry(() =>
          streamsContainer.items.query<ChunkDoc>(querySpec, { partitionKey: name }).fetchAll(),
        );

        let done = false;
        let hasMore = false;
        let lastChunkId = startAfter;
        const chunks: StreamChunksResponse['data'] = [];
        for (const doc of resources) {
          if (doc.eof) {
            done = true;
            break;
          }
          if (chunks.length === limit) {
            hasMore = true;
            break;
          }
          chunks.push({ index: startDataIndex + chunks.length, data: decodeChunkData(doc) });
          lastChunkId = doc.chunkId;
        }

        return {
          data: chunks,
          cursor:
            hasMore && lastChunkId !== null
              ? encodeChunksCursor({ c: lastChunkId, i: startDataIndex + chunks.length })
              : null,
          hasMore,
          done,
        };
      },

      async getInfo(runId: string, name: string): Promise<StreamInfoResponse> {
        // Only the eof flags are needed; never fetch chunk payloads.
        const querySpec: SqlQuerySpec = {
          query:
            'SELECT c.eof FROM c WHERE c.streamId = @streamId AND c.runId = @runId ORDER BY c.chunkId ASC',
          parameters: [
            { name: '@streamId', value: name },
            { name: '@runId', value: runId },
          ],
        };
        const { resources } = await withCosmosRetry(() =>
          streamsContainer.items
            .query<{ eof: boolean }>(querySpec, { partitionKey: name })
            .fetchAll(),
        );

        let dataCount = 0;
        let done = false;
        for (const doc of resources) {
          if (doc.eof) {
            done = true;
            break;
          }
          dataCount++;
        }
        return { tailIndex: dataCount - 1, done };
      },
    },
  };
}
