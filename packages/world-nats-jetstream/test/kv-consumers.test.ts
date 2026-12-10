import { jetstream, jetstreamManager, type JetStreamManager } from '@nats-io/jetstream';
import { Kvm, type KV } from '@nats-io/kv';
import { connect, type NatsConnection } from '@nats-io/transport-node';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { listKeys, watchKeys } from '../src/kv-consumers.js';

// kv.keys() and kv.watch() leave a consumer behind for 5 minutes, and NATS
// 2.15 refuses the 1001st consumer on a stream.
describe('KV consumers (NATS JetStream integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedTestContainer;
  let nc: NatsConnection;
  let jsm: JetStreamManager;
  let kv: KV;

  const consumerCount = async () => (await jsm.streams.info('KV_kvc')).state.consumer_count;

  beforeAll(async () => {
    container = await new GenericContainer('nats:2.15-alpine')
      .withExposedPorts(4222)
      .withCommand(['-js'])
      .start();
    nc = await connect({ servers: `${container.getHost()}:${container.getMappedPort(4222)}` });
    jsm = await jetstreamManager(nc);
    kv = await new Kvm(jetstream(nc)).create('kvc', { history: 1 });
  }, 120_000);

  afterAll(async () => {
    await nc?.close();
    await container?.stop();
  });

  test('listKeys deletes its consumer whether or not keys match', async () => {
    await kv.put('run.a', 'x');
    await kv.put('run.b', 'x');
    await kv.put('run.c', 'x');
    await kv.delete('run.c');
    for (let i = 0; i < 5; i++) {
      expect((await listKeys(kv, 'run.>')).sort()).toEqual(['run.a', 'run.b']);
      expect(await listKeys(kv, 'none.>')).toEqual([]);
    }
    expect(await consumerCount()).toBe(0);
  });

  test('watchKeys yields current values and changes, then deletes its consumer', async () => {
    for (let i = 0; i < 3; i++) {
      await kv.put('watch.k', 'first');
      const watch = await watchKeys(kv, 'watch.k');
      const seen: string[] = [];
      for await (const change of watch) {
        seen.push(`${change.operation}:${new TextDecoder().decode(change.value)}`);
        if (seen.length === 1) await kv.put('watch.k', 'second');
        else watch.stop();
      }
      expect(seen).toEqual(['PUT:first', 'PUT:second']);
    }
    await expect.poll(consumerCount).toBe(0);
  });
});
