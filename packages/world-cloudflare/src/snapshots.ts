import type { EventStore } from './apply-event.js';
import type { WorkflowRun } from '@workflow/world';

const countKey = 'snapshot:count';
const chunkSize = 512 * 1024;

export async function deleteSnapshot(store: EventStore) {
  const count = (await store.get<number>(countKey)) ?? 0;
  for (let i = 0; i < count; i++) await store.delete('snapshot:chunk:' + i);
  await store.delete(countKey);
}

export async function saveSnapshot(store: EventStore, bytes: Uint8Array) {
  const run = await store.get<WorkflowRun>('run');
  if (!run || (run.expiredAt && run.expiredAt <= new Date()))
    throw new Error('Cannot save a snapshot without a live run');
  await deleteSnapshot(store);
  const count = Math.ceil(bytes.length / chunkSize);
  for (let i = 0; i < count; i++)
    await store.put('snapshot:chunk:' + i, bytes.slice(i * chunkSize, (i + 1) * chunkSize));
  await store.put(countKey, count);
}

export async function loadSnapshot(store: EventStore) {
  const count = await store.get<number>(countKey);
  if (count === undefined) return null;
  const chunks = [];
  for (let i = 0; i < count; i++) {
    const chunk = await store.get<Uint8Array>('snapshot:chunk:' + i);
    if (!chunk) throw new Error('Missing snapshot chunk ' + i);
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  for (const [i, chunk] of chunks.entries()) bytes.set(chunk, i * chunkSize);
  return bytes;
}
