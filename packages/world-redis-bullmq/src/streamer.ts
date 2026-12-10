import { EventEmitter } from 'node:events';
import type {
  CreateStreamWriteSessionOptions,
  GetChunksOptions,
  StreamChunk,
  StreamChunksResponse,
  StreamInfoResponse,
  Streamer,
  StreamWriteSession,
} from '@workflow/world';
import type { Redis } from 'ioredis';
import { Mutex, Rc } from './util.js';

interface StreamPublishMessage {
  streamId: string;
  entryId: string;
  /** Base64 chunk, inline so subscribers need no XRANGE per notification. */
  data: string;
  eof: boolean;
}

function parseStreamPublishMessage(raw: string): StreamPublishMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const { streamId, entryId, data, eof } = parsed as Record<string, unknown>;
  if (typeof streamId !== 'string' || typeof entryId !== 'string') return null;
  if (typeof data !== 'string' || typeof eof !== 'boolean') return null;
  return { streamId, entryId, data, eof };
}

interface StreamChunkEvent {
  id: string;
  data: Uint8Array;
  eof: boolean;
}

/**
 * Compare two Redis stream entry IDs (`<ms>-<seq>`) numerically.
 *
 * String comparison is NOT safe here: within one millisecond `...-10` compares
 * lexicographically smaller than `...-9`, which would drop chunks (and the eof
 * marker) once the sequence number crosses a digit boundary.
 */
function compareStreamEntryIds(a: string, b: string): number {
  const [aMs, aSeq] = a.split('-').map(Number);
  const [bMs, bSeq] = b.split('-').map(Number);
  return aMs - bMs || aSeq - bSeq;
}

interface StreamerConfig {
  redis: Redis;
  keyPrefix: string;
}

/**
 * Append a group of chunks, index the stream under its run, and notify
 * subscribers in one round trip. Each chunk rides along in its message so
 * subscribers need no `XRANGE` per notification.
 *
 * Data on a run whose data was deleted is dropped (returns nil), so a late
 * writer cannot restore what the purge removed; eof still lands.
 *
 * KEYS[1] = stream key
 * KEYS[2] = streams-by-run key
 * KEYS[3] = run expiry marker key
 * ARGV[1] = notification channel
 * ARGV[2] = stream name
 * ARGV[3] = 'true' | 'false', append an eof marker after the data
 * ARGV[4..] = base64 chunk data
 * Returns: the number of data chunks written, or nil when dropped
 */
const LUA_APPEND_AND_PUBLISH = `
  local function add(data, eof)
    local entryId = redis.call('XADD', KEYS[1], '*', 'data', data, 'eof', eof)
    redis.call('PUBLISH', ARGV[1], cjson.encode({
      streamId = ARGV[2],
      entryId = entryId,
      data = data,
      eof = eof == 'true'
    }))
  end
  local dropped = #ARGV > 3 and redis.call('EXISTS', KEYS[3]) == 1
  if not dropped then
    for i = 4, #ARGV do add(ARGV[i], 'false') end
  end
  if ARGV[3] == 'true' then add('', 'true') end
  if dropped and ARGV[3] ~= 'true' then return false end
  redis.call('SADD', KEYS[2], ARGV[2])
  return #ARGV - 3
`;

type RedisWithStreamScript = Redis & {
  wfStreamAppend(...args: string[]): Promise<number | null>;
};

/**
 * Create a streamer implementation using Redis Streams.
 *
 * Uses Redis auto-generated stream entry IDs (timestamp-sequence format)
 * instead of custom IDs, since Redis Streams require IDs in
 * `<millisecondsTime>-<sequenceNumber>` format.
 */
export function createStreamer(config: StreamerConfig): Streamer & {
  closeStreamer(): Promise<void>;
} {
  const { redis, keyPrefix } = config;
  const events = new EventEmitter<{
    [key: `strm:${string}`]: [StreamChunkEvent];
  }>();
  const mutexes = new Map<string, { mutex: Mutex; rc: Rc }>();

  // Serialize work per stream key through a shared, ref-counted Mutex so
  // concurrent pub/sub notifications for the same stream are processed in
  // order. The entry is dropped once the last holder releases it.
  const withStreamMutex = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    let entry = mutexes.get(key);
    if (!entry) {
      entry = {
        mutex: new Mutex(),
        rc: new Rc(() => {
          mutexes.delete(key);
        }),
      };
      mutexes.set(key, entry);
    }
    entry.rc.inc();
    try {
      return await entry.mutex.andThen(fn);
    } finally {
      await entry.rc.dec();
    }
  };

  redis.defineCommand('wfStreamAppend', { numberOfKeys: 3, lua: LUA_APPEND_AND_PUBLISH });
  const scripted = redis as RedisWithStreamScript;

  const streamKey = (name: string) => `${keyPrefix}stream:${name}`;
  // Per-run index of stream names, mirroring the `<entity>:by_run:<runId>`
  // convention used by storage. Populated on every write/close so
  // `streams.list` can enumerate a run's streams.
  const streamsByRunKey = (runId: string) => `${keyPrefix}streams:by_run:${runId}`;
  // Shared with storage, which sets it when a run's data is deleted.
  const runExpiredKey = (runId: string) => `${keyPrefix}run_expired:${runId}`;
  const STREAM_CHANNEL = `${keyPrefix}stream_notify`;

  // Set up pub/sub subscriber for stream notifications
  const subscriber = redis.duplicate();

  // CRITICAL: Must await subscribe() to avoid race condition where PUBLISH happens before SUBSCRIBE is ready
  // This was causing workflows to hang because completion events were published but never received
  const subscriptionReady: Promise<void> = subscriber.subscribe(STREAM_CHANNEL).then(() => {});

  subscriber.on('message', async (channel, message) => {
    if (channel !== STREAM_CHANNEL) return;

    try {
      const parsed = parseStreamPublishMessage(message);
      if (!parsed) return;

      const key = `strm:${parsed.streamId}` as const;
      if (!events.listenerCount(key)) {
        return;
      }

      await withStreamMutex(key, async () => {
        // The chunk travels with the notification, so no XRANGE per message.
        events.emit(key, {
          id: parsed.entryId,
          data: Buffer.from(parsed.data, 'base64'),
          eof: parsed.eof,
        });
      });
    } catch (error) {
      // Ignore parse errors
      console.error('Error processing stream notification:', error);
    }
  });

  // Notifications published while the subscriber reconnects are lost, so
  // once it is subscribed again replay every stream a reader still follows.
  // Readers skip entries they have already seen.
  let reconnecting = false;
  subscriber.on('close', () => {
    reconnecting = true;
  });
  subscriber.on('ready', () => {
    if (!reconnecting) return;
    reconnecting = false;
    replayFollowedStreams().catch((error: unknown) => {
      console.error('Error replaying stream notifications:', error);
    });
  });
  async function replayFollowedStreams(): Promise<void> {
    await subscriber.subscribe(STREAM_CHANNEL);
    for (const key of events.eventNames()) {
      const name = key.slice('strm:'.length);
      await withStreamMutex(key, async () => {
        for (const [id, fields] of await redis.xrange(streamKey(name), '-', '+')) {
          events.emit(key, {
            id,
            data: Buffer.from(fields[1] ?? '', 'base64'),
            eof: fields[3] === 'true',
          });
        }
      });
    }
  }

  // Subscribers read every entry the script announces, so the subscription
  // must be live before the first append.
  const append = async (
    runId: string,
    name: string,
    chunks: (string | Uint8Array)[],
    eof: boolean,
  ) => {
    await subscriptionReady;
    return scripted.wfStreamAppend(
      streamKey(name),
      streamsByRunKey(runId),
      runExpiredKey(runId),
      STREAM_CHANNEL,
      name,
      eof ? 'true' : 'false',
      ...chunks.map((chunk) => Buffer.from(chunk).toString('base64')),
    );
  };
  // A dropped write (the run's data was deleted) resolves, as upstream.
  const writeChunks = async (runId: string, name: string, chunks: (string | Uint8Array)[]) => {
    if (chunks.length > 0) await append(runId, name, chunks, false);
  };
  const closeStream = async (runId: string, name: string) => {
    const written = await append(runId, name, [], true);
    if (written !== 0) throw new Error(`Stream "${name}" close was not recorded`);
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

  async function getInfo(_runId: string, name: string): Promise<StreamInfoResponse> {
    const key = streamKey(name);
    const [length, tail] = await Promise.all([
      redis.xlen(key),
      redis.xrevrange(key, '+', '-', 'COUNT', 1),
    ]);
    // The eof marker is always the final entry (streams.close is the terminal
    // XADD, and auto-generated IDs are monotonic), so the last entry alone
    // tells us whether the stream is done. Data chunks are the non-eof
    // entries; an empty stream yields tailIndex -1.
    const done = tail.length > 0 && tail[0][1][3] === 'true';
    const dataCount = length - (done ? 1 : 0);
    return { tailIndex: dataCount - 1, done };
  }

  return {
    async closeStreamer(): Promise<void> {
      // Tear down the duplicated pub/sub connection so short-lived processes
      // do not leak it.
      try {
        await subscriber.quit();
      } catch {
        subscriber.disconnect();
      }
    },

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
        const cleanups: (() => void)[] = [];

        // A negative startIndex counts back from the current end of the
        // stream; resolve it to an absolute position (clamped to 0) before
        // attaching.
        let resolvedStart = startIndex ?? 0;
        if (resolvedStart < 0) {
          const info = await getInfo(runId, name);
          resolvedStart = Math.max(0, info.tailIndex + 1 + resolvedStart);
        }

        return new ReadableStream<Uint8Array>({
          async start(controller) {
            // Track last entry ID for ordering
            let lastEntryId = '';
            let offset = resolvedStart;
            let buffer = [] as StreamChunkEvent[] | null;

            const shouldSkipChunk = (entryId: string): boolean => {
              return lastEntryId !== '' && compareStreamEntryIds(lastEntryId, entryId) >= 0;
            };

            const shouldApplyOffset = (): boolean => {
              if (offset > 0) {
                offset--;
                return true;
              }
              return false;
            };

            const enqueueChunkData = (msg: StreamChunkEvent): void => {
              if (msg.data.byteLength) {
                controller.enqueue(new Uint8Array(msg.data));
              }
              if (msg.eof) {
                controller.close();
              }
              lastEntryId = msg.id;
            };

            function enqueue(msg: StreamChunkEvent) {
              if (shouldSkipChunk(msg.id)) return;
              if (msg.eof) {
                // The eof marker carries no data and must never consume the
                // start offset, or a reader skipping past the end would hang.
                enqueueChunkData(msg);
                return;
              }
              if (shouldApplyOffset()) {
                // A replayed copy of a skipped entry must not skip again.
                lastEntryId = msg.id;
                return;
              }
              enqueueChunkData(msg);
            }

            function onData(data: StreamChunkEvent) {
              if (buffer) {
                buffer.push(data);
                return;
              }
              enqueue(data);
            }

            events.on(`strm:${name}`, onData);
            cleanups.push(() => {
              events.off(`strm:${name}`, onData);
            });

            // Read all historical chunks from Redis Stream
            // XRANGE reads entries from start to end
            const chunks = await redis.xrange(streamKey(name), '-', '+');

            const parsedChunks: StreamChunkEvent[] = [];
            for (const [id, fields] of chunks) {
              const data = Buffer.from(fields[1] as string, 'base64');
              const eof = fields[3] === 'true';
              parsedChunks.push({
                id,
                data,
                eof,
              });
            }

            // Process historical chunks and buffered real-time chunks
            for (const chunk of [...parsedChunks, ...(buffer ?? [])]) {
              enqueue(chunk);
            }

            // From now on, process chunks in real-time
            buffer = null;
          },
          cancel() {
            cleanups.forEach((fn) => void fn());
          },
        });
      },

      async list(runId: string): Promise<string[]> {
        return (await redis.smembers(streamsByRunKey(runId))) ?? [];
      },

      async getChunks(
        _runId: string,
        name: string,
        options?: GetChunksOptions,
      ): Promise<StreamChunksResponse> {
        const limit = Math.min(options?.limit ?? 100, 1000);

        // Cursor carries the running 0-based data-chunk index plus the last
        // returned entry ID, letting us resume with a bounded XRANGE instead
        // of rescanning the whole stream on every page.
        let dataIndex = 0;
        let start = '-';
        if (options?.cursor) {
          try {
            const decoded = JSON.parse(Buffer.from(options.cursor, 'base64').toString('utf-8')) as {
              i?: number;
              id?: string;
            };
            if (typeof decoded.i === 'number') dataIndex = decoded.i;
            // '(' makes the range start exclusive of the last returned entry.
            if (typeof decoded.id === 'string') start = `(${decoded.id}`;
          } catch {
            // Malformed cursor -> restart from the beginning of the stream.
            dataIndex = 0;
            start = '-';
          }
        }

        // Fetch one extra entry to detect whether more data pages follow.
        const entries = await redis.xrange(streamKey(name), start, '+', 'COUNT', limit + 1);

        const data: StreamChunk[] = [];
        let done = false;
        let hasMore = false;
        let lastId: string | null = null;

        for (const [id, fields] of entries) {
          if (fields[3] === 'true') {
            // The eof marker is always the terminal entry, so reaching it
            // means the stream is complete and no further data pages exist.
            done = true;
            break;
          }
          if (data.length >= limit) {
            // A data entry beyond the requested page: more pages remain.
            hasMore = true;
            break;
          }
          data.push({
            index: dataIndex,
            data: new Uint8Array(Buffer.from(fields[1] as string, 'base64')),
          });
          dataIndex++;
          lastId = id;
        }

        const cursor =
          hasMore && lastId
            ? Buffer.from(JSON.stringify({ i: dataIndex, id: lastId })).toString('base64')
            : null;

        return { data, cursor, hasMore, done };
      },

      getInfo,
    },
  };
}
