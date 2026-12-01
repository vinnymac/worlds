import type {
  CreateStreamWriteSessionOptions,
  GetChunksOptions,
  StreamChunksResponse,
  StreamInfoResponse,
  Streamer,
  StreamWriteSession,
} from '@workflow/world';
import type { Redis } from '@upstash/redis';
import { debug } from './util.js';

interface UpstashStreamerConfig {
  redis: Redis;
  keyPrefix: string;
  /**
   * Default polling interval in milliseconds for streams.get.
   * Upstash Redis HTTP API does not support long-lived SUBSCRIBE/BLPOP,
   * so streams.get polls at this interval.
   * @default 500
   */
  pollIntervalMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Encode a chunk for storage. Both string and binary chunks are stored
 * base64-encoded so reads can decode unconditionally; Node's base64 decoder
 * never throws on invalid input (it silently skips non-alphabet characters),
 * so a "decode, fall back to utf-8" strategy silently corrupts string chunks.
 */
function encodeChunk(chunk: string | Uint8Array): string {
  const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : Buffer.from(chunk);
  return buffer.toString('base64');
}

/**
 * Decode a stored chunk back to bytes.
 *
 * The `String()` coercion guards against @upstash/redis auto-deserialization:
 * a base64 value that happens to parse as JSON (e.g. "1234" or "true") comes
 * back as a number/boolean; the client only auto-parses numbers whose
 * canonical string form matches the raw value, so coercion restores the
 * original base64 text exactly.
 */
function decodeChunk(raw: unknown): Uint8Array {
  return new Uint8Array(Buffer.from(String(raw), 'base64'));
}

/** Read the stream-closed marker, tolerating auto-deserialization ('1' -> 1). */
async function readClosedFlag(redis: Redis, closedKey: string): Promise<boolean> {
  const value = await redis.get(closedKey);
  return value != null && String(value) === '1';
}

/**
 * Append chunks and index the stream under its run on the first write, in
 * one request. Chunks for a run whose data retention purged it are dropped:
 * the purge blanked what was there, and a late write must not restore data.
 *
 * KEYS[1] = chunks list, KEYS[2] = streams by run set, KEYS[3] = run expiry marker
 * ARGV[1] = stream name, ARGV[2..] = encoded chunks
 * Returns the list length, or -1 when the chunks were dropped.
 */
const LUA_PUSH_CHUNKS = `
  if redis.call('EXISTS', KEYS[3]) == 1 then
    return -1
  end
  local length = redis.call('RPUSH', KEYS[1], unpack(ARGV, 2))
  if length == #ARGV - 1 then
    redis.call('SADD', KEYS[2], ARGV[1])
  end
  return length
`;

/**
 * Mark a stream closed and index it under its run in one request, so a
 * stream closed before any chunk was written still shows in streams.list.
 *
 * KEYS[1] = closed marker, KEYS[2] = streams by run set
 * ARGV[1] = stream name
 */
const LUA_CLOSE_STREAM = `
  redis.call('SET', KEYS[1], '1')
  redis.call('SADD', KEYS[2], ARGV[1])
  return 1
`;

/**
 * Create a streamer for Upstash world using Redis lists as storage.
 *
 * Because Upstash Redis is HTTP-based, there is no long-lived connection for
 * SUBSCRIBE or BLPOP. streams.get uses polling with a configurable interval.
 * For serverless environments where long-running responses are not practical,
 * prefer streams.getChunks() for explicit polling from the client side.
 */
export function createStreamer(config: UpstashStreamerConfig): Streamer {
  const { redis, keyPrefix } = config;
  const defaultPollIntervalMs = config.pollIntervalMs ?? 500;

  const streamChunksKey = (runId: string, name: string) =>
    `${keyPrefix}stream:${runId}:${name}:chunks`;
  const streamClosedKey = (runId: string, name: string) =>
    `${keyPrefix}stream:${runId}:${name}:closed`;
  const streamsByRunKey = (runId: string) => `${keyPrefix}streams:by_run:${runId}`;

  const runExpiredKey = (runId: string) => `${keyPrefix}run_expired:${runId}`;

  /** One billed request per write; see {@link LUA_PUSH_CHUNKS}. */
  async function pushChunks(runId: string, name: string, chunks: (string | Uint8Array)[]) {
    const length = await redis.eval<string[], number>(
      LUA_PUSH_CHUNKS,
      [streamChunksKey(runId, name), streamsByRunKey(runId), runExpiredKey(runId)],
      [name, ...chunks.map(encodeChunk)],
    );
    if (length === -1) {
      debug(`dropped ${chunks.length} chunk(s) for purged run ${runId} stream ${name}`);
    }
  }

  const writeChunks = async (runId: string, name: string, chunks: (string | Uint8Array)[]) => {
    if (chunks.length > 0) await pushChunks(runId, name, chunks);
  };
  const closeStream = async (runId: string, name: string) => {
    await redis.eval<string[], number>(
      LUA_CLOSE_STREAM,
      [streamClosedKey(runId, name), streamsByRunKey(runId)],
      [name],
    );
  };

  /** One writer lifetime: chunks commit in writer order, close after them. */
  function createWriteSession(
    runId: string,
    name: string,
    _options: CreateStreamWriteSessionOptions,
  ): StreamWriteSession {
    let nextSequence = 0;
    let pending = Promise.resolve();
    let closing: Promise<void> | undefined;
    return {
      async write(chunkSeq, chunks) {
        if (closing) throw new Error('Stream writer is closed');
        if (chunkSeq !== nextSequence) {
          throw new Error(`Expected stream chunk sequence ${nextSequence}, got ${chunkSeq}`);
        }
        nextSequence += chunks.length;
        pending = pending.then(() => writeChunks(runId, name, chunks));
        await pending;
      },
      close() {
        closing ??= pending.then(() => closeStream(runId, name));
        return closing;
      },
    };
  }

  return {
    // Deliberate coalescing: every flush is a billed HTTP request on this
    // transport, so trade 10ms of first-chunk latency for batched writeMulti.
    streamFlushIntervalMs: 10,

    streams: {
      createWriteSession,
      write: (runId: string, name: string, chunk: string | Uint8Array) =>
        writeChunks(runId, name, [chunk]),
      writeMulti: writeChunks,
      close: closeStream,

      async get(
        runId: string,
        name: string,
        startIndex?: number,
      ): Promise<ReadableStream<Uint8Array>> {
        // Polling-based ReadableStream: the Upstash Redis HTTP API has no
        // SUBSCRIBE or BLPOP, so poll at a configurable interval until the
        // stream is closed.
        const pollInterval = defaultPollIntervalMs;
        const chunksKey = streamChunksKey(runId, name);
        const closedKey = streamClosedKey(runId, name);
        let currentIndex: number | undefined;

        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              if (currentIndex === undefined) {
                // Resolve a negative startIndex relative to the current end of
                // the stream (interface contract: -3 on a 10-chunk stream
                // starts at 7, clamped to 0). LRANGE would otherwise interpret
                // negative indices end-relative per chunk fetch, duplicating/
                // skipping chunks as the index is incremented.
                if (startIndex !== undefined && startIndex < 0) {
                  const length = await redis.llen(chunksKey);
                  currentIndex = Math.max(0, length + startIndex);
                } else {
                  currentIndex = startIndex ?? 0;
                }
              }

              // Poll until we get new data or the stream is closed
              for (;;) {
                const rawChunks = await redis.lrange<string>(
                  chunksKey,
                  currentIndex,
                  currentIndex + 99,
                );

                if (rawChunks.length > 0) {
                  for (const chunk of rawChunks) {
                    controller.enqueue(decodeChunk(chunk));
                    currentIndex++;
                  }
                  // Yield control after enqueuing a batch
                  return;
                }

                // No new data -- check if stream is closed. A final write can
                // land between the LRANGE above and this flag read (the
                // writer's close only follows durable writes), so the stream
                // may only end after an empty read issued AFTER observing the
                // flag; a non-empty re-read drains now and re-checks on the
                // next pull.
                if (await readClosedFlag(redis, closedKey)) {
                  const finalChunks = await redis.lrange<string>(
                    chunksKey,
                    currentIndex,
                    currentIndex + 99,
                  );
                  if (finalChunks.length > 0) {
                    for (const chunk of finalChunks) {
                      controller.enqueue(decodeChunk(chunk));
                      currentIndex++;
                    }
                    return;
                  }
                  controller.close();
                  return;
                }

                // Wait before next poll
                await sleep(pollInterval);
              }
            } catch (err) {
              debug('streams.get poll error:', err);
              controller.error(err);
              return;
            }
          },
        });
      },

      async list(runId: string): Promise<string[]> {
        const streams = await redis.smembers<string[]>(streamsByRunKey(runId));
        return streams || [];
      },

      async getChunks(
        runId: string,
        name: string,
        options?: GetChunksOptions,
      ): Promise<StreamChunksResponse> {
        const limit = Math.min(options?.limit ?? 100, 1000);
        const fromIndex = options?.cursor ? Number.parseInt(options.cursor, 10) : 0;

        const chunksKey = streamChunksKey(runId, name);
        const closedKey = streamClosedKey(runId, name);

        const rawChunks = await redis.lrange<string>(chunksKey, fromIndex, fromIndex + limit - 1);
        const isClosed = await readClosedFlag(redis, closedKey);
        const totalLength = await redis.llen(chunksKey);

        // Decode base64 back to Uint8Array and create StreamChunk objects
        const data = (rawChunks || []).map((chunk: string, offset: number) => ({
          index: fromIndex + offset,
          data: decodeChunk(chunk),
        }));

        const hasMore = fromIndex + rawChunks.length < totalLength;
        const nextCursor = hasMore ? String(fromIndex + rawChunks.length) : null;

        return {
          data,
          cursor: nextCursor,
          hasMore,
          done: isClosed && !hasMore,
        };
      },

      async getInfo(runId: string, name: string): Promise<StreamInfoResponse> {
        const chunksKey = streamChunksKey(runId, name);
        const closedKey = streamClosedKey(runId, name);

        const length = await redis.llen(chunksKey);
        const isClosed = await readClosedFlag(redis, closedKey);

        return {
          tailIndex: length - 1,
          done: isClosed,
        };
      },
    },
  };
}
