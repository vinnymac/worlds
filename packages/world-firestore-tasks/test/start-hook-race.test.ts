/** Direct and queued writes of one start Hook candidate, interleaved (Firestore emulator). */
import { DocumentReference, Firestore } from '@google-cloud/firestore';
import type { StartedFirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { FirestoreEmulatorContainer } from '@testcontainers/gcloud';
import { ulid } from 'ulid';
import { afterAll, afterEach, beforeAll, describe, expect, it, test, vi } from 'vitest';
import { createStorage } from '../src/storage.js';
import { FIRESTORE_EMULATOR_IMAGE } from './emulator-image.js';

describe('start Hook candidate race (Firestore integration)', () => {
  if (process.platform === 'win32') {
    test.skip('skipped on Windows since it relies on a docker container', () => {});
    return;
  }

  let container: StartedFirestoreEmulatorContainer;
  let firestore: Firestore;
  let storage: ReturnType<typeof createStorage>;

  beforeAll(async () => {
    container = await new FirestoreEmulatorContainer(FIRESTORE_EMULATOR_IMAGE).start();
    firestore = new Firestore({
      projectId: 'start-hook-race',
      host: container.getEmulatorEndpoint(),
      ssl: false,
      customHeaders: { Authorization: 'Bearer owner' },
    });
    firestore.settings({ ignoreUndefinedProperties: true });
    storage = createStorage({ firestore, deploymentId: 'start-hook-race' });
  }, 120_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await firestore.terminate();
    if (container) await container.stop();
  });

  const candidateData = (token: string) => ({
    deploymentId: 'start-hook-race',
    workflowName: 'startHookRace',
    input: new Uint8Array([1]),
    startHook: { token },
  });

  it('replays the direct write when the queued copy commits after its run read', async () => {
    const runId = `wrun_${ulid()}`;
    const token = `race-${ulid()}`;
    const runPath = `workflow_runs/${runId}`;
    const get = DocumentReference.prototype.get;
    let queued: Promise<unknown> | undefined;
    vi.spyOn(DocumentReference.prototype, 'get').mockImplementation(
      async function (this: DocumentReference) {
        const snapshot = await get.call(this);
        if (this.path === runPath && !queued) {
          // The direct write has read "no run". The queued copy now creates it.
          queued = storage.events.create(runId, {
            eventType: 'run_started',
            specVersion: 8,
            eventData: candidateData(token),
          });
          await queued;
        }
        return snapshot;
      },
    );

    const direct = await storage.events.create(runId, {
      eventType: 'run_created',
      specVersion: 8,
      eventData: candidateData(token),
    });

    expect(queued).toBeDefined();
    expect(direct.run?.runId).toBe(runId);
    const log = await storage.events.list({ runId });
    expect(log.data.filter((event) => event.eventType === 'run_created')).toHaveLength(1);
    expect((await storage.runs.get(runId)).status).toBe('running');
  });
});
