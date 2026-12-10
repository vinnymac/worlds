import type {
  GetChunksOptions,
  StreamChunk,
  StreamChunksResponse,
  StreamInfoResponse,
  Streamer,
} from '@workflow/world';

export interface CloudflareStreamerConfig {
  isPurged?(runId: string): Promise<boolean>;
  env: {
    WORKFLOW_STREAMS: StreamDONamespace;
  };
}

/**
 * RPC surface of StreamDO (see durable-objects/StreamDO.ts). The streamer
 * talks to the DO exclusively via these methods; there is no fetch()
 * protocol.
 */
export interface StreamDOStub {
  writeGroup(writerId: string, seq: number, chunks: Uint8Array[]): Promise<void>;
  /** Returns the chunk index, or `null` when the stream is already closed. */
  writeChunk(data: Uint8Array): Promise<number | null | 'too-large'>;
  closeStream(): Promise<void>;
  getChunks(params: {
    startIndex: number;
    limit: number;
  }): Promise<{ chunks: Uint8Array[]; done: boolean; tailIndex: number }>;
  getInfo(): Promise<{ tailIndex: number; done: boolean }>;
  sealRegistry(): Promise<Array<{ name: string; legacy: boolean }>>;
  purgeChunks(): Promise<void>;
  resolveStream(name: string, register: boolean): Promise<'legacy' | 'scoped' | null>;
  registerStream(name: string): Promise<void>;
  listStreams(): Promise<string[]>;
}

export interface StreamDONamespace {
  idFromName(name: string): StreamDOId;
  get(id: StreamDOId): StreamDOStub;
}

export interface StreamDOId {
  toString(): string;
}

/** Poll interval while waiting for new chunks on a live stream. */
const READ_POLL_MS = 100;
/** Chunks fetched per DO round-trip while reading. */
const READ_BATCH_SIZE = 32;
/** Default / maximum page sizes for streams.getChunks. */
const DEFAULT_CHUNK_PAGE_SIZE = 100;
const MAX_CHUNK_PAGE_SIZE = 1000;

export function createStreamer(
  config: CloudflareStreamerConfig,
): Streamer & { purgeStreams(runId: string): Promise<void> } {
  const { env } = config;

  const streamStub = (address: string): StreamDOStub => {
    const id = env.WORKFLOW_STREAMS.idFromName(address);
    return env.WORKFLOW_STREAMS.get(id);
  };

  const getRunRegistryDO = (runId: string): StreamDOStub => {
    const id = env.WORKFLOW_STREAMS.idFromName(`run-streams:${runId}`);
    return env.WORKFLOW_STREAMS.get(id);
  };

  function address(runId: string, name: string, legacy: boolean) {
    return legacy ? 'stream:' + name : 'scoped-stream:' + JSON.stringify([runId, name]);
  }

  async function getStreamDO(runId: string, name: string, register: boolean) {
    if (await config.isPurged?.(runId)) throw new Error('Run stream data has been purged');
    const scope = await getRunRegistryDO(runId).resolveStream(name, register);
    if (scope === null) throw new Error('Run stream data has been purged');
    return streamStub(address(runId, name, scope === 'legacy'));
  }

  function toBytes(chunk: string | Uint8Array): Uint8Array {
    return typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
  }

  /** Write one chunk, converting the DO's closed-stream sentinel into the
   * thrown error (thrown here so no exception crosses the RPC boundary). */
  async function writeChunkOrThrow(stub: StreamDOStub, chunk: string | Uint8Array): Promise<void> {
    const index = await stub.writeChunk(toBytes(chunk));
    if (index === 'too-large')
      throw new RangeError('Stream chunk exceeds the Durable Object SQLite value limit');
    if (index === null) {
      throw new Error('Cannot write to a closed stream');
    }
  }

  return {
    async purgeStreams(runId) {
      const streams = await getRunRegistryDO(runId).sealRegistry();
      for (const { name, legacy } of streams)
        await streamStub(address(runId, name, legacy)).purgeChunks();
    },
    streams: {
      createWriteSession(runId, name, { writerId }) {
        let pending = Promise.resolve();
        return {
          write(seq, chunks) {
            const write = async () => {
              const stub = await getStreamDO(runId, name, true);
              await stub.writeGroup(writerId, seq, chunks.map(toBytes));
            };
            pending = pending.then(write, write);
            return pending;
          },
          close() {
            pending = pending.then(async () =>
              (await getStreamDO(runId, name, true)).closeStream(),
            );
            return pending;
          },
        };
      },
      async write(runId: string, name: string, chunk: string | Uint8Array) {
        await writeChunkOrThrow(await getStreamDO(runId, name, true), chunk);
      },

      async writeMulti(runId: string, name: string, chunks: (string | Uint8Array)[]) {
        const stub = await getStreamDO(runId, name, true);
        for (const chunk of chunks) {
          await writeChunkOrThrow(stub, chunk);
        }
      },

      async close(runId: string, name: string) {
        await (await getStreamDO(runId, name, true)).closeStream();
      },

      async get(runId: string, name: string, startIndex = 0) {
        const stub = await getStreamDO(runId, name, false);

        // Negative startIndex counts back from the current end, clamped to 0.
        let nextIndex: number;
        if (startIndex < 0) {
          const info = await stub.getInfo();
          nextIndex = Math.max(0, info.tailIndex + 1 + startIndex);
        } else {
          nextIndex = startIndex;
        }

        let cancelled = false;

        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            // Loop until we can enqueue data, close, or the reader cancels.
            // Errors from the DO propagate and error the stream; readers must
            // never see a silently-truncated stream.
            while (!cancelled) {
              if (await config.isPurged?.(runId)) {
                controller.close();
                return;
              }
              const { chunks, done } = await stub.getChunks({
                startIndex: nextIndex,
                limit: READ_BATCH_SIZE,
              });
              if (chunks.length > 0) {
                for (const chunk of chunks) {
                  controller.enqueue(chunk);
                }
                nextIndex += chunks.length;
                return;
              }
              if (done) {
                controller.close();
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, READ_POLL_MS));
            }
          },

          cancel() {
            cancelled = true;
          },
        });
      },

      async list(runId: string): Promise<string[]> {
        return getRunRegistryDO(runId).listStreams();
      },

      async getChunks(
        runId: string,
        name: string,
        options?: GetChunksOptions,
      ): Promise<StreamChunksResponse> {
        const limit = Math.min(options?.limit ?? DEFAULT_CHUNK_PAGE_SIZE, MAX_CHUNK_PAGE_SIZE);
        const startIndex = options?.cursor ? Number.parseInt(options.cursor, 10) : 0;
        if (Number.isNaN(startIndex) || startIndex < 0) {
          throw new Error(`Invalid stream cursor: ${options?.cursor}`);
        }

        const stub = await getStreamDO(runId, name, false);
        const result = await stub.getChunks({ startIndex, limit: limit + 1 });
        const hasMore = result.chunks.length > limit;
        const data: StreamChunk[] = result.chunks
          .slice(0, limit)
          .map((chunk, offset) => ({ index: startIndex + offset, data: chunk }));

        return {
          data,
          cursor: hasMore ? String(startIndex + limit) : null,
          hasMore,
          done: result.done,
        };
      },

      async getInfo(runId: string, name: string): Promise<StreamInfoResponse> {
        return (await getStreamDO(runId, name, false)).getInfo();
      },
    },
  };
}
