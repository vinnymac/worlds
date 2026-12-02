import { bulkCancel } from './bulk-cancel.js';
import {
  mintedSpecVersion,
  SPEC_VERSION_RATE_LIMITS,
  type Storage,
  type World,
} from '@workflow/world';
import { connect, type NatsConnection } from '@nats-io/transport-node';
import { jetstream, type JetStreamClient } from '@nats-io/jetstream';
import type { NatsJetStreamWorldConfig } from './config.js';
import { createQueue, type WorkerHealth } from './queue.js';
import {
  compactTerminalRuns,
  createEventsStorage,
  createHooksStorage,
  createRunsStorage,
  createStepsStorage,
  createSnapshotsStorage,
} from './storage.js';
import { createStreamer } from './streamer.js';

function createStorage(
  getJetStream: () => Promise<JetStreamClient>,
  keyPrefix: string,
  terminalRunTTLMs?: number,
  maxEventsPerRun?: number,
  purgeStreams?: (id: string) => Promise<void>,
): Storage {
  const base = { getJetStream, keyPrefix, terminalRunTTLMs, maxEventsPerRun, purgeStreams };
  const { recoverRun, recoverToken, ...events } = createEventsStorage(base);
  const config = { ...base, recoverRun, recoverToken };
  const storage: Storage = {
    runs: createRunsStorage(config),
    events,
    hooks: createHooksStorage(config),
    steps: createStepsStorage(config),
    experimental_snapshots: createSnapshotsStorage(config),
  };
  storage.runs.cancelMany = bulkCancel(storage);
  return storage;
}

export function createWorld(
  config: NatsJetStreamWorldConfig = {
    nats: process.env.WORKFLOW_NATS_URL || process.env.NATS_URL || 'nats://localhost:4222',
    jobPrefix: process.env.WORKFLOW_NATS_JOB_PREFIX,
    queueConcurrency:
      Number.parseInt(process.env.WORKFLOW_NATS_WORKER_CONCURRENCY || '10', 10) || 10,
    keyPrefix: process.env.WORKFLOW_NATS_KEY_PREFIX || 'workflow_',
  },
): World & {
  start(): Promise<void>;
  close(): Promise<void>;
  getHealth(): WorkerHealth;
  compactTerminalRuns(): Promise<number>;
} {
  if (Number(process.env.WORKFLOW_SPEC_VERSION) > SPEC_VERSION_RATE_LIMITS) {
    throw new Error(
      `This world supports Workflow spec versions through ${SPEC_VERSION_RATE_LIMITS}`,
    );
  }
  let nc: NatsConnection | undefined;
  let js: JetStreamClient | undefined;
  let connectionPromise: Promise<NatsConnection> | undefined;

  const getJetStream = async (): Promise<JetStreamClient> => {
    if (!js) {
      // Lazy connection - only connect on first access
      if (!connectionPromise) {
        connectionPromise =
          typeof config.nats === 'string'
            ? connect({ servers: config.nats })
            : connect(config.nats);
      }
      nc = await connectionPromise;
      js = jetstream(nc);
    }
    return js;
  };

  const keyPrefix = config.keyPrefix || 'workflow_';

  const streamer = createStreamer({ getJetStream, keyPrefix });
  const storage = createStorage(
    getJetStream,
    keyPrefix,
    config.terminalRunTTLMs,
    config.maxEventsPerRun,
    streamer.purgeStreams,
  );
  const queue = createQueue(getJetStream, config);

  return {
    // Event ids are slot-numbered and allocated by the KV create() that
    // commits each event, so this World is current-spec compliant by
    // construction (no pre-assigned positions, no noop sealing needed).
    capabilities: {
      dynamicWorkflowCode: true,
      hookRetention: { active: true },
      hookResumeDedup: true,
      // maxConcurrency: The per-run queue gate is process-local across JetStream consumers.
      // invoke: the queue has no exclusive active runner for request/response.
      // experimental_queueHold: queue publication has no sender claim.
      // resolvedHookResume: cached hook delivery has no endpoint capability check.
      // deploymentAffinity: the queue does not route to deployment-specific workers.
      // rateEventsInBatch: JetStream has no batch append API.
      inBandFence: true,
      rateLimits: true,
      atomicStartHook: { active: true },
      hookForceClaim: true,
    },
    specVersion: mintedSpecVersion(process.env, { inBandFence: true, rateLimits: true }),
    ...storage,
    streams: streamer.streams,
    ...queue,
    async start() {
      // Ensure connection is established
      await getJetStream();
      await queue.start();
    },
    async close() {
      // Workers first: a pull issued on a draining connection throws, and the
      // drain flushes the acks of the deliveries this waits for.
      await queue.close();
      if (nc) {
        await nc.drain();
        await nc.close();
      }
    },
    getHealth() {
      return queue.getHealth();
    },
    async compactTerminalRuns() {
      return compactTerminalRuns({
        getJetStream,
        keyPrefix,
        terminalRunTTLMs: config.terminalRunTTLMs,
      });
    },
  };
}

// Re-export config for users
export type { NatsJetStreamWorldConfig } from './config.js';
export type { WorkerHealth } from './queue.js';
