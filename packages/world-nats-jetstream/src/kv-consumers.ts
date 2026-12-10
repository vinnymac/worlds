import { DeliverPolicy, type ConsumerMessages, type JsMsg } from '@nats-io/jetstream';
import { DeliveryTracker } from '@nats-io/jetstream/internal';
import type { KV } from '@nats-io/kv';
import { Bucket } from '@nats-io/kv/internal';

// kv.keys() and kv.watch() never delete their ordered consumer, so each call
// leaves one on the stream until its 5 minute inactive threshold. NATS 2.15
// caps a stream at 1000 consumers by default, so these delete theirs.

/** Reaps a consumer whose delete never reached the server. */
const INACTIVE_THRESHOLD_MS = 30_000;

export type KvOperation = 'PUT' | 'DEL' | 'PURGE';

export interface KvChange {
  key: string;
  operation: KvOperation;
  value: Uint8Array;
}

export interface KvWatch extends AsyncIterable<KvChange> {
  stop(): void;
}

function asBucket(kv: KV): Bucket {
  if (!(kv instanceof Bucket)) throw new TypeError('Expected a @nats-io/kv bucket');
  return kv;
}

function operationOf(msg: JsMsg): KvOperation {
  const op = msg.headers?.get('KV-Operation') || 'PUT';
  if (op !== 'PUT' && op !== 'DEL' && op !== 'PURGE')
    throw new Error(`Unknown KV operation: ${op}`);
  return op;
}

async function openLastPerKey(bucket: Bucket, key: string, headersOnly: boolean) {
  bucket.validateSearchKey(key);
  return bucket.js.consumers.getPushConsumer(bucket.stream, {
    filter_subjects: bucket.fullKeyName(bucket.encodeKey(key)),
    deliver_policy: DeliverPolicy.LastPerSubject,
    headers_only: headersOnly,
    inactive_threshold: INACTIVE_THRESHOLD_MS,
  });
}

// A failed delete is left to the inactive threshold rather than failing a
// call whose reads already succeeded.
function release(consumer: { delete(): Promise<boolean> }) {
  return consumer.delete().then(
    () => undefined,
    () => undefined,
  );
}

/** The live keys matching `filter`, like kv.keys() but without the leak. */
export async function listKeys(kv: KV, filter = '>'): Promise<string[]> {
  const bucket = asBucket(kv);
  const consumer = await openLastPerKey(bucket, filter, true);
  try {
    const info = await consumer.info(true);
    if (info.num_pending === 0) return [];
    const tracker = new DeliveryTracker(info.name);
    const messages: ConsumerMessages = await consumer.consume();
    const done = () => {
      tracker.done = true;
      messages.stop();
    };
    // A heartbeat confirms the end when the last keys vanished before delivery.
    void (async () => {
      for await (const status of messages.status()) if (tracker.isComplete(status)) done();
    })();
    const keys: string[] = [];
    for await (const msg of messages) {
      tracker.received(msg);
      if (operationOf(msg) === 'PUT')
        keys.push(bucket.decodeKey(msg.subject.substring(bucket.prefixLen)));
      if (msg.info.pending === 0) done();
    }
    const error = tracker.closeError(await messages.closed(), 'KV key listing ended early');
    if (error) throw error;
    return keys;
  } finally {
    await release(consumer);
  }
}

/** Current value of each matching key, then every change, until stopped. */
export async function watchKeys(
  kv: KV,
  key: string,
  options: { headersOnly?: boolean } = {},
): Promise<KvWatch> {
  const bucket = asBucket(kv);
  const consumer = await openLastPerKey(bucket, key, options.headersOnly ?? false);
  let messages: ConsumerMessages;
  try {
    messages = await consumer.consume();
  } catch (error) {
    await release(consumer);
    throw error;
  }
  void messages.closed().then(() => release(consumer));
  return {
    stop: () => messages.stop(),
    async *[Symbol.asyncIterator]() {
      for await (const msg of messages) {
        yield {
          key: bucket.decodeKey(msg.subject.substring(bucket.prefixLen)),
          operation: operationOf(msg),
          value: msg.data,
        };
      }
    },
  };
}
