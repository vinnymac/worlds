import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  type AppServer,
  type Client,
  createClient,
  startAppServer,
  type WorldBoot,
} from './harness.js';

const FILE = 'workflows/scenarios.ts';
const RUN_TIMEOUT = 90_000;

export interface E2eWorld {
  /** Published package name, for the suite title. */
  world: string;
  /** Absolute path to the built world entrypoint (dist/index.js). */
  entry: string;
  /** Start backing services and return the env the world needs. */
  boot: () => Promise<WorldBoot>;
  /** Budget for boot plus server start; raise it for slow emulators. */
  bootTimeoutMs?: number;
}

/**
 * End-to-end scenarios through the real `workflow` runtime: the workflows in
 * test/e2e/app are compiled by `wf build` and served by test/e2e/server.mts
 * with the world under test doing all storage, queueing, and streaming.
 */
export function defineE2eSuite(target: E2eWorld): void {
  describe(`e2e ${target.world}`, () => {
    let booted: WorldBoot;
    let server: AppServer;
    let client: Client;

    beforeAll(async () => {
      booted = await target.boot();
      server = await startAppServer(target.entry, booted.env);
      client = createClient(server);
    }, target.bootTimeoutMs ?? 300_000);

    afterAll(async () => {
      if (server) await server.stop();
      if (booted) await booted.teardown();
    });

    test('run suspends on steps and resumes to completion', async () => {
      const runId = await client.invoke(FILE, 'stepChain', [2, 3]);
      await client.waitForStatus(runId, 'completed', RUN_TIMEOUT);
      expect(await client.returnValue(runId)).toBe(8);
      // More than one flow delivery proves the run suspended and resumed.
      expect(await client.flowInvocations(runId)).toBeGreaterThan(1);
    });

    test('run suspends on sleep and resumes after the timer fires', async () => {
      const runId = await client.invoke(FILE, 'sleepBetween', []);
      await client.waitForStatus(runId, 'completed', RUN_TIMEOUT);
      const value = (await client.returnValue(runId)) as { before: number; after: number };
      expect(value.after - value.before).toBeGreaterThanOrEqual(1_000);
    });

    test('parallel fan-out completes with unique event ids', async () => {
      const runId = await client.invoke(FILE, 'fanOut', [6]);
      await client.waitForStatus(runId, 'completed', RUN_TIMEOUT);
      expect(await client.returnValue(runId)).toEqual([0, 2, 4, 6, 8, 10]);
      const events = await client.getEvents(runId);
      // Six racing events.create calls must never collide on an event id.
      const ids = events.map((e) => e.eventId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(events.length).toBeGreaterThanOrEqual(6);
    });

    test('hook resumes a run that progressed past its creation', async () => {
      const token = randomUUID();
      const runId = await client.invoke(FILE, 'hookAfterProgress', [token]);
      // Both post-creation steps have run once their chunks arrive.
      const reader = await client.openReadable(runId);
      await reader.until('p1;p2;', RUN_TIMEOUT);
      await client.resumeHook(token, { note: 'hello' });
      await client.waitForStatus(runId, 'completed', RUN_TIMEOUT);
      expect(await client.returnValue(runId)).toEqual({ note: 'hello' });
    });

    test('stream is readable while the run is live', async () => {
      const token = randomUUID();
      const runId = await client.invoke(FILE, 'streamGated', [token]);
      const reader = await client.openReadable(runId);
      // Reader is attached and receiving while the stream is still open.
      await reader.until('before;', RUN_TIMEOUT);
      await client.resumeHook(token, { go: true });
      await client.waitForStatus(runId, 'completed', RUN_TIMEOUT);
      expect(await reader.rest()).toBe('before;after;');
      expect(await client.returnValue(runId)).toBe('streamed');
    });

    test('stream closed before the reader attaches is fully replayed', async () => {
      const runId = await client.invoke(FILE, 'streamAndClose', []);
      await client.waitForStatus(runId, 'completed', RUN_TIMEOUT);
      // Attach only after the run (and its stream) has closed.
      const reader = await client.openReadable(runId);
      expect(await reader.rest()).toBe('early;');
      expect(await client.returnValue(runId)).toBe('closed');
    });
  });
}
