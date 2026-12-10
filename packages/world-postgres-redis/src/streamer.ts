import { EventEmitter } from 'node:events';
import type {
  GetChunksOptions,
  StreamChunk,
  StreamChunksResponse,
  StreamInfoResponse,
  Streamer,
  StreamWriteSession,
} from '@workflow/world';
import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import type { Sql } from 'postgres';
import { decodeTime, monotonicFactory } from 'ulid';
import { type Drizzle, Schema } from './drizzle/index.js';

export function createStreamer(postgres: Sql, drizzle: Drizzle): Streamer {
  const ulid = monotonicFactory();
  const events = new EventEmitter<{ [key: `strm:${string}`]: [] }>();
  const { streams, runs, streamWriteLocks } = Schema;
  const topic = 'workflow_event_chunk';

  void postgres
    .listen(topic, (message) => {
      let data: unknown;
      try {
        data = JSON.parse(message);
      } catch (error: unknown) {
        console.error('Invalid Workflow stream notification', error);
        return;
      }
      if (
        typeof data === 'object' &&
        data !== null &&
        'streamId' in data &&
        typeof data.streamId === 'string'
      ) {
        events.emit(`strm:${data.streamId}`);
      }
    })
    .catch((error: unknown) => {
      console.error('Could not listen for Workflow stream updates', error);
    });

  function liveScope(runId: string) {
    return and(
      sql`(${streams.runId} = ${runId} OR ${streams.runId} IS NULL)`,
      sql`NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.runId} = ${runId}
        AND ${runs.expiredAt} IS NOT NULL)`,
    );
  }

  async function runExpired(runId: string): Promise<boolean> {
    const [run] = await drizzle
      .select({ expiredAt: runs.expiredAt })
      .from(runs)
      .where(eq(runs.runId, runId));
    return Boolean(run?.expiredAt);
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

        await tx.insert(streamWriteLocks).values({ runId, streamId: name }).onConflictDoNothing();
        await tx
          .select({ runId: streamWriteLocks.runId })
          .from(streamWriteLocks)
          .where(and(eq(streamWriteLocks.runId, runId), eq(streamWriteLocks.streamId, name)))
          .for('update');
        const [last] = await tx
          .select({ id: streams.chunkId })
          .from(streams)
          .where(and(liveScope(runId), eq(streams.streamId, name)))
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
        }));
        await tx.insert(streams).values(rows);
        await tx.execute(sql`
        SELECT pg_notify(${topic}, payload)
        FROM jsonb_array_elements_text(${JSON.stringify(
          rows.map(({ chunkId }) => JSON.stringify({ streamId: name, chunkId })),
        )}::jsonb)
          WITH ORDINALITY AS notifications(payload, ordinal)
        ORDER BY ordinal
      `);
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
        let reading = false;
        let readAgain = false;
        let offset = startIndex ?? 0;
        let lastChunkId = '';
        let poll: ReturnType<typeof setInterval> | undefined;
        let wake: (() => void) | undefined;
        const key = `strm:${name}` as const;
        function cleanup() {
          closed = true;
          clearInterval(poll);
          if (wake) events.off(key, wake);
        }

        return new ReadableStream<Uint8Array>({
          start(controller) {
            async function read() {
              try {
                do {
                  readAgain = false;
                  if (await runExpired(runId)) {
                    if (!closed) controller.close();
                    cleanup();
                    return;
                  }
                  const chunks = await drizzle
                    .select({ id: streams.chunkId, eof: streams.eof, data: streams.chunkData })
                    .from(streams)
                    .where(
                      and(
                        liveScope(runId),
                        eq(streams.streamId, name),
                        sql`${streams.chunkId} > ${lastChunkId}`,
                      ),
                    )
                    .orderBy(streams.chunkId);
                  if (offset < 0)
                    offset = Math.max(0, chunks.filter((chunk) => !chunk.eof).length + offset);
                  for (const chunk of chunks) {
                    if (closed) return;
                    if (chunk.eof) {
                      controller.close();
                      cleanup();
                      return;
                    }
                    lastChunkId = chunk.id;
                    if (offset > 0) offset--;
                    else if (chunk.data.byteLength) controller.enqueue(new Uint8Array(chunk.data));
                  }
                } while (readAgain && !closed);
              } catch (error: unknown) {
                if (!closed) controller.error(error);
                cleanup();
              } finally {
                reading = false;
              }
            }
            wake = () => {
              if (closed) return;
              if (reading) readAgain = true;
              else {
                reading = true;
                void read();
              }
            };
            events.on(key, wake);
            poll = setInterval(wake, 1_000);
            poll.unref();
            wake();
          },
          cancel: cleanup,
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

        // Decode cursor: { c: last seen chunkId, i: running chunk index }
        let cursorChunkId: `chnk_${string}` | null = null;
        let baseIndex = 0;
        if (options?.cursor) {
          try {
            const decoded: unknown = JSON.parse(
              Buffer.from(options.cursor, 'base64').toString('utf-8'),
            );
            if (decoded && typeof decoded === 'object') {
              const { c, i } = decoded as { c?: unknown; i?: unknown };
              if (typeof c === 'string' && c.startsWith('chnk_')) {
                cursorChunkId = c as `chnk_${string}`;
              }
              if (typeof i === 'number') baseIndex = i;
            }
          } catch {
            // Invalid cursor, start from beginning
          }
        }

        // Fetch only data rows (exclude EOF) with limit + 1 to detect hasMore.
        const rows = await drizzle
          .select({ chunkId: streams.chunkId, data: streams.chunkData })
          .from(streams)
          .where(
            and(
              liveScope(runId),
              eq(streams.streamId, name),
              eq(streams.eof, false),
              cursorChunkId ? gt(streams.chunkId, cursorChunkId) : undefined,
            ),
          )
          .orderBy(asc(streams.chunkId))
          .limit(limit + 1);
        const hasMore = rows.length > limit;
        const pageRows = rows.slice(0, limit);

        // Check if stream is complete via a separate EOF query
        const [eofRow] = await drizzle
          .select({ eof: streams.eof })
          .from(streams)
          .where(and(liveScope(runId), eq(streams.streamId, name), eq(streams.eof, true)))
          .limit(1);

        const chunks: StreamChunk[] = pageRows.map((row, i) => ({
          index: baseIndex + i,
          data: new Uint8Array(row.data),
        }));
        const lastRow = pageRows.at(-1);
        const nextCursor =
          hasMore && lastRow
            ? Buffer.from(
                JSON.stringify({ c: lastRow.chunkId, i: baseIndex + pageRows.length }),
              ).toString('base64')
            : null;

        return {
          data: chunks,
          cursor: nextCursor,
          hasMore,
          done: !!eofRow,
        };
      },

      async getInfo(runId: string, name: string): Promise<StreamInfoResponse> {
        const [countResult] = await drizzle
          .select({ count: sql<number>`count(*)::int` })
          .from(streams)
          .where(and(liveScope(runId), eq(streams.streamId, name), eq(streams.eof, false)));
        const dataCount = countResult?.count ?? 0;

        const [eofRow] = await drizzle
          .select({ eof: streams.eof })
          .from(streams)
          .where(and(liveScope(runId), eq(streams.streamId, name), eq(streams.eof, true)))
          .limit(1);

        return {
          tailIndex: dataCount - 1,
          done: !!eofRow,
        };
      },
    },
  };
}
