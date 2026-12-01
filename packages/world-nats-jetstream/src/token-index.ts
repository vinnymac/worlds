import { Kvm, type KV } from '@nats-io/kv';
import type { JetStreamClient } from '@nats-io/jetstream';

export async function tokenIndex(js: JetStreamClient, prefix: string) {
  const kvm = new Kvm(js);
  const plain = await kvm.create(prefix + 'hooks_by_token', { history: 1 });
  const encoded = await kvm.create(prefix + 'encoded_hook_tokens', { history: 1 });
  function address(token: string): [KV, string] {
    if (/^[-/=\w]+(?:\.[-/=\w]+)*$/.test(token)) return [plain, token];
    return [encoded, 't' + Buffer.from(token).toString('base64url')];
  }
  return {
    get(token: string) {
      const [bucket, key] = address(token);
      return bucket.get(key);
    },
    create(token: string, value: string) {
      const [bucket, key] = address(token);
      return bucket.create(key, value);
    },
    update(token: string, value: string, revision: number) {
      const [bucket, key] = address(token);
      return bucket.update(key, value, revision);
    },
    delete(token: string, options?: { previousSeq: number }) {
      const [bucket, key] = address(token);
      return bucket.delete(key, options);
    },
  };
}
