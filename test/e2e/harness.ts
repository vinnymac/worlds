import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
export const APP_DIR = path.join(REPO_ROOT, 'test/e2e/app');
const SERVER_PATH = path.join(REPO_ROOT, 'test/e2e/server.mts');

/** Environment and cleanup for the world's backing services (containers). */
export interface WorldBoot {
  env: Record<string, string>;
  teardown: () => Promise<void>;
}

export interface AppServer {
  baseUrl: string;
  /** Raw stdout+stderr of the server, for failure diagnostics. */
  output: () => string;
  stop: () => Promise<void>;
}

/**
 * Spawn test/e2e/server.mts with WORKFLOW_TARGET_WORLD pointing at a built
 * world entrypoint, and wait for its readiness line.
 */
export async function startAppServer(
  worldEntry: string,
  env: Record<string, string>,
): Promise<AppServer> {
  const proc: ChildProcess = spawn(process.execPath, [SERVER_PATH], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...env,
      WORKFLOW_TARGET_WORLD: worldEntry,
      E2E_APP_DIR: APP_DIR,
      // The server assigns PORT itself; never inherit one from the runner.
      PORT: undefined,
    },
  });

  const buffer: string[] = [];
  const output = () => buffer.join('');
  const append = (chunk: Buffer) => buffer.push(chunk.toString('utf8'));
  proc.stdout?.on('data', append);
  proc.stderr?.on('data', append);

  const exited = new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
  });

  const deadline = Date.now() + 120_000;
  let port: number | undefined;
  while (port === undefined) {
    const match = output().match(/^E2E_READY (\{.*\})$/m);
    if (match) {
      port = (JSON.parse(match[1]) as { port: number }).port;
      break;
    }
    if (proc.exitCode !== null) {
      throw new Error(`e2e app server exited before becoming ready:\n${output()}`);
    }
    if (Date.now() > deadline) {
      proc.kill();
      throw new Error(`e2e app server did not become ready in time:\n${output()}`);
    }
    await delay(100);
  }

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    output,
    stop: async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill();
        await Promise.race([exited, delay(5_000, undefined, { ref: false })]);
      }
    },
  };
}

export interface RunRecord {
  status: string;
}

export interface EventRecord {
  eventId: string;
  eventType: string;
  correlationId: string | null;
}

async function expectOk(pending: Promise<Response>, what: string): Promise<Response> {
  const res = await pending;
  if (!res.ok) {
    throw new Error(`${what} failed with ${res.status}: ${await res.text()}`);
  }
  return res;
}

/** HTTP client for the routes test/e2e/server.mts exposes. */
export function createClient(server: AppServer) {
  const base = server.baseUrl;

  const getRun = async (runId: string): Promise<RunRecord> => {
    const res = await expectOk(fetch(`${base}/runs/${encodeURIComponent(runId)}`), 'getRun');
    const run = (await res.json()) as RunRecord;
    if (typeof run.status !== 'string') {
      throw new Error(`run record has no status: ${JSON.stringify(run)}`);
    }
    return run;
  };

  const getEvents = async (runId: string): Promise<EventRecord[]> => {
    const res = await expectOk(
      fetch(`${base}/runs/${encodeURIComponent(runId)}/events`),
      'getEvents',
    );
    return ((await res.json()) as { events: EventRecord[] }).events;
  };

  return {
    async invoke(file: string, workflow: string, args: unknown[]): Promise<string> {
      const res = await expectOk(
        fetch(`${base}/invoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ file, workflow, args }),
        }),
        'invoke',
      );
      return ((await res.json()) as { runId: string }).runId;
    },

    getRun,
    getEvents,

    async waitForStatus(runId: string, status: string, timeoutMs: number): Promise<RunRecord> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const run = await getRun(runId);
        if (run.status === status) return run;
        if (run.status === 'failed' && status !== 'failed') {
          throw new Error(
            `run ${runId} failed while waiting for ${status}: ${JSON.stringify(run)}\n` +
              `server output tail:\n${server.output().slice(-4000)}`,
          );
        }
        if (Date.now() > deadline) {
          throw new Error(
            `run ${runId} did not reach ${status} within ${timeoutMs}ms (last: ${run.status})\n` +
              `server output tail:\n${server.output().slice(-4000)}`,
          );
        }
        await delay(200);
      }
    },

    async returnValue(runId: string): Promise<unknown> {
      const res = await expectOk(
        fetch(`${base}/runs/${encodeURIComponent(runId)}/return`),
        'returnValue',
      );
      return ((await res.json()) as { value: unknown }).value;
    },

    async resumeHook(token: string, payload: Record<string, unknown>): Promise<void> {
      await expectOk(
        fetch(`${base}/hooks/${encodeURIComponent(token)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        'resumeHook',
      );
    },

    async flowInvocations(runId: string): Promise<number> {
      const res = await expectOk(
        fetch(`${base}/_flow-invocations/${encodeURIComponent(runId)}`),
        'flowInvocations',
      );
      return ((await res.json()) as { count: number }).count;
    },

    /**
     * Attach to the run's output stream. Returns an incremental reader:
     * `until` resolves once the marker has been received, `rest` drains to
     * end of stream. Both return everything read so far as text.
     */
    async openReadable(runId: string) {
      const res = await expectOk(
        fetch(`${base}/runs/${encodeURIComponent(runId)}/readable`),
        'openReadable',
      );
      if (!res.body) throw new Error('readable response has no body');
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      let done = false;
      const pump = async (): Promise<boolean> => {
        const chunk = await reader.read();
        if (chunk.done) {
          done = true;
          return false;
        }
        text += decoder.decode(chunk.value, { stream: true });
        return true;
      };
      return {
        async until(marker: string, timeoutMs: number): Promise<string> {
          const deadline = Date.now() + timeoutMs;
          while (!text.includes(marker)) {
            if (done) throw new Error(`stream closed before "${marker}" arrived; got "${text}"`);
            if (Date.now() > deadline) {
              throw new Error(`"${marker}" not received within ${timeoutMs}ms; got "${text}"`);
            }
            await pump();
          }
          return text;
        },
        async rest(): Promise<string> {
          while (!done) await pump();
          return text;
        },
      };
    },
  };
}

export type Client = ReturnType<typeof createClient>;
