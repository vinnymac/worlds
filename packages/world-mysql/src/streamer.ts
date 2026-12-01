import type {
  GetChunksOptions,
  StreamChunk,
  StreamChunksResponse,
  StreamInfoResponse,
  Streamer,
  StreamWriteSession,
} from '@workflow/world';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import { decodeTime, monotonicFactory } from 'ulid';
import * as schema from './schema.js';

const { streams, runs, streamWriteLocks } = schema;

function liveStreamScope(runId: string) {
  return and(
    sql`(${streams.runId} = ${runId} OR ${streams.runId} IS NULL)`,
    sql`NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.runId} = ${runId}
      AND ${runs.expiredAt} IS NOT NULL)`,
  );
}

/** Opaque pagination cursor for streams.getChunks: last chunkId + running index. */
interface ChunkCursor {
  c: string;
  i: number;
}

function decodeChunkCursor(cursor: string | undefined): ChunkCursor | null {
  if (!cursor) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64').toString('utf-8'));
    if (
      decoded !== null &&
      typeof decoded === 'object' &&
      typeof (decoded as ChunkCursor).c === 'string' &&
      typeof (decoded as ChunkCursor).i === 'number'
    ) {
      return decoded as ChunkCursor;
    }
    return null;
  } catch {
    // Invalid cursor, start from beginning
    return null;
  }
}

/**
 * MySQL streamer using polling-based approach.
 *
 * Unlike PostgreSQL which uses NOTIFY/LISTEN for real-time push notifications,
 * MySQL lacks native pub/sub. Readers poll for new chunks instead.
 *
 * Ordering is by the monotonic ULID chunkId, never by timestamp. Chunks
 * written within the same millisecond (the norm for token streaming) would
 * collide on a timestamp sequence and be silently dropped or reordered.
 */
export function createStreamer(drizzle: MySql2Database<typeof schema>): Streamer {
  const ulid = monotonicFactory();

  /** Count of data (non-EOF) chunks in a stream. */
  async function countDataChunks(runId: string, name: string): Promise<number> {
    const [countResult] = await drizzle
      .select({ count: sql<number>`count(*)` })
      .from(streams)
      .where(and(liveStreamScope(runId), eq(streams.streamId, name), eq(streams.eof, false)));
    return Number(countResult?.count ?? 0);
  }

  /** Whether the stream has an EOF marker (i.e. is closed). */
  async function isStreamDone(runId: string, name: string): Promise<boolean> {
    const [eofRow] = await drizzle
      .select({ eof: streams.eof })
      .from(streams)
      .where(and(liveStreamScope(runId), eq(streams.streamId, name), eq(streams.eof, true)))
      .limit(1);
    return Boolean(eofRow);
  }

  async function appendChunks(
    owner: string | Promise<string>,
    name: string,
    chunks: (string | Uint8Array)[],
    eof = false,
  ): Promise<void> {
    if (chunks.length === 0) return;
    const runId = await owner;
    await drizzle.transaction(
      async (tx) => {
        const [run] = await tx
          .select({ expiredAt: runs.expiredAt })
          .from(runs)
          .where(eq(runs.runId, runId))
          .for('share');
        if (run?.expiredAt) return;

        await tx
          .insert(streamWriteLocks)
          .values({ runId, streamId: name })
          .onDuplicateKeyUpdate({ set: { streamId: sql`${streamWriteLocks.streamId}` } });
        await tx
          .select({ runId: streamWriteLocks.runId })
          .from(streamWriteLocks)
          .where(and(eq(streamWriteLocks.runId, runId), eq(streamWriteLocks.streamId, name)))
          .for('update');
        const [last] = await tx
          .select({ id: streams.chunkId })
          .from(streams)
          .where(and(liveStreamScope(runId), eq(streams.streamId, name)))
          .orderBy(desc(streams.chunkId))
          .limit(1);
        let time = Date.now();
        let nextId = `chnk_${ulid(time)}` as const;
        if (last && nextId <= last.id) {
          time = decodeTime(last.id.slice('chnk_'.length)) + 1;
          nextId = `chnk_${ulid(time)}`;
        }
        const rows = chunks.map((chunk, i) => ({
          chunkId: i === 0 ? nextId : (`chnk_${ulid(time)}` as const),
          streamId: name,
          runId,
          chunkData: typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk),
          eof,
          sequence: Date.now(),
        }));
        await tx.insert(streams).values(rows);
      },
      { isolationLevel: 'read committed' },
    );
  }

  function closeStream(runId: string, name: string) {
    return appendChunks(runId, name, [''], true);
  }

  function createWriteSession(runId: string, name: string): StreamWriteSession {
    let nextSequence = 0;
    let pending = Promise.resolve();
    let closing: Promise<void> | undefined;
    return {
      async write(chunkSeq, chunks) {
        if (closing) throw new Error('Stream writer is closed');
        if (chunkSeq !== nextSequence)
          throw new Error(`Expected stream chunk sequence ${nextSequence}`);
        nextSequence += chunks.length;
        pending = pending.then(() => appendChunks(runId, name, chunks));
        await pending;
      },
      close() {
        closing ??= pending.then(() => closeStream(runId, name));
        return closing;
      },
    };
  }

  return {
    streams: {
      createWriteSession,
      write(runId, name, chunk) {
        return appendChunks(runId, name, [chunk]);
      },
      writeMulti: appendChunks,
      close: closeStream,

      async get(
        runId: string,
        name: string,
        startIndex?: number,
      ): Promise<ReadableStream<Uint8Array>> {
        let closed = false;

        async function expired() {
          const [run] = await drizzle
            .select({ expiredAt: runs.expiredAt })
            .from(runs)
            .where(eq(runs.runId, runId))
            .limit(1);
          return Boolean(run?.expiredAt);
        }

        // startIndex is a chunk index: positive skips that many data chunks
        // from the start, negative starts that many chunks before the end.
        let remainingSkip = startIndex ?? 0;
        if (remainingSkip < 0) {
          const dataCount = await countDataChunks(runId, name);
          remainingSkip = Math.max(0, dataCount + remainingSkip);
        }

        return new ReadableStream<Uint8Array>({
          async start(controller) {
            // Cursor over the monotonic ULID chunkId. The empty string sorts
            // before every ULID, so '' starts at the beginning.
            let lastChunkId = '';

            // Use a polling loop in start() rather than pull() because
            // Node.js ReadableStream doesn't reliably re-invoke pull()
            // when it resolves without enqueuing data.
            const poll = async () => {
              while (!closed) {
                const chunks = await drizzle
                  .select({
                    chunkId: streams.chunkId,
                    eof: streams.eof,
                    data: streams.chunkData,
                  })
                  .from(streams)
                  .where(
                    and(
                      liveStreamScope(runId),
                      eq(streams.streamId, name),
                      sql`${streams.chunkId} > ${lastChunkId}`,
                    ),
                  )
                  .orderBy(asc(streams.chunkId))
                  .limit(50);

                if (!chunks.length) {
                  if (await expired()) {
                    closed = true;
                    controller.close();
                    return;
                  }
                  await new Promise((resolve) => setTimeout(resolve, 100));
                  continue;
                }

                for (const chunk of chunks) {
                  lastChunkId = chunk.chunkId;

                  if (chunk.eof) {
                    closed = true;
                    controller.close();
                    return;
                  }

                  if (remainingSkip > 0) {
                    remainingSkip--;
                    continue;
                  }

                  if (chunk.data.byteLength) {
                    controller.enqueue(new Uint8Array(chunk.data));
                  }
                }
              }
            };

            poll().catch(() => {
              // Stream cancelled or error - silently close
              if (!closed) {
                closed = true;
                try {
                  controller.close();
                } catch {
                  // Already closed
                }
              }
            });
          },

          cancel() {
            closed = true;
          },
        });
      },

      async list(runId: string): Promise<string[]> {
        const results = await drizzle
          .selectDistinct({ streamId: streams.streamId })
          .from(streams)
          .where(eq(streams.runId, runId));
        return results.map((r) => r.streamId);
      },

      async getChunks(
        runId: string,
        name: string,
        options?: GetChunksOptions,
      ): Promise<StreamChunksResponse> {
        const limit = options?.limit ?? 100;
        const cursor = decodeChunkCursor(options?.cursor);

        // Fetch only data rows (exclude EOF) with limit + 1 to detect hasMore.
        const rows = await drizzle
          .select({
            chunkId: streams.chunkId,
            data: streams.chunkData,
          })
          .from(streams)
          .where(
            and(
              liveStreamScope(runId),
              eq(streams.streamId, name),
              eq(streams.eof, false),
              cursor ? sql`${streams.chunkId} > ${cursor.c}` : undefined,
            ),
          )
          .orderBy(asc(streams.chunkId))
          .limit(limit + 1);

        const hasMore = rows.length > limit;
        const pageRows = rows.slice(0, limit);
        const baseIndex = cursor?.i ?? 0;

        const chunks: StreamChunk[] = pageRows.map((row, i) => ({
          index: baseIndex + i,
          data: new Uint8Array(row.data),
        }));

        const lastRow = pageRows.at(-1);
        const nextCursor =
          hasMore && lastRow
            ? Buffer.from(
                JSON.stringify({
                  c: lastRow.chunkId,
                  i: baseIndex + pageRows.length,
                } satisfies ChunkCursor),
              ).toString('base64')
            : null;

        return {
          data: chunks,
          cursor: nextCursor,
          hasMore,
          done: await isStreamDone(runId, name),
        };
      },

      async getInfo(runId: string, name: string): Promise<StreamInfoResponse> {
        const dataCount = await countDataChunks(runId, name);
        return {
          tailIndex: dataCount - 1,
          done: await isStreamDone(runId, name),
        };
      },
    },
  };
}
