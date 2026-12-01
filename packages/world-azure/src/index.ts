import type { CosmosClient, Database } from '@azure/cosmos';
import { CosmosClient as CosmosClientClass } from '@azure/cosmos';
import type { ServiceBusClient } from '@azure/service-bus';
import { ServiceBusClient as ServiceBusClientClass } from '@azure/service-bus';
import type { World } from '@workflow/world';
import { createQueue } from './queue.js';
import { resolveMintedSpecVersion } from './spec-version.js';
import { createStorage } from './storage.js';
import { createStreamer } from './streamer.js';
import https from 'https';

export interface AzureWorldConfig {
  cosmosClient?: CosmosClient;
  serviceBusClient?: ServiceBusClient;
  /** Cosmos DB database name. Defaults to 'workflow' */
  databaseName?: string;
  /** Service Bus queue name. Defaults to 'workflow-queue' */
  queueName?: string;
  deploymentId?: string;
  /** Shared Service Bus delivery key (32-byte base64url). Required with a
   * Service Bus client; defaults to `WORKFLOW_QUEUE_AUTH_KEY`. */
  queueAuthKey?: string;
  /** Per-run event ceiling reported on `run_started`
   * (`EventResult.maxEvents`). Defaults to `WORKFLOW_MAX_EVENTS`, then 25,000. */
  maxEventsPerRun?: number;
  /** Namespace for rate limit keys, so worlds sharing a database keep separate limits. Defaults to `workflow`. */
  rateLimitScope?: string;
  /** How long a rate reservation may wait for its event before another writer reclaims it. Defaults to 60 s. */
  rateLeaseMs?: number;
}

/**
 * Container names used by the Azure world.
 * - workflow_runs: Main container with partition key /runId (stores runs, events, steps, hooks)
 * - hooks_by_token: Secondary container with partition key /token (O(1) hook lookups)
 * - workflow_streams: Stream chunks with partition key /streamId
 */
const CONTAINER_WORKFLOW_RUNS = 'workflow_runs';
const CONTAINER_HOOKS_BY_TOKEN = 'hooks_by_token';
const CONTAINER_WORKFLOW_STREAMS = 'workflow_streams';

/**
 * Ensure the database and containers exist. Creates them if they don't.
 * This is safe to call multiple times (idempotent).
 */
async function ensureInfrastructure(
  cosmosClient: CosmosClient,
  databaseName: string,
): Promise<Database> {
  const { database } = await cosmosClient.databases.createIfNotExists({
    id: databaseName,
  });

  await Promise.all([
    database.containers.createIfNotExists({
      id: CONTAINER_WORKFLOW_RUNS,
      partitionKey: { paths: ['/runId'] },
    }),
    database.containers.createIfNotExists({
      id: CONTAINER_HOOKS_BY_TOKEN,
      partitionKey: { paths: ['/token'] },
    }),
    database.containers.createIfNotExists({
      id: CONTAINER_WORKFLOW_STREAMS,
      partitionKey: { paths: ['/streamId'] },
    }),
  ]);

  return database;
}

export function createAzureWorld(
  config: AzureWorldConfig = {},
): World & { start(): Promise<void>; close(): Promise<void> } {
  // Refuses a forced spec this world cannot honour before any client is built.
  const specVersion = resolveMintedSpecVersion({ inBandFence: true, rateLimits: true });

  const databaseName = config.databaseName || process.env.COSMOS_DATABASE || 'workflow';
  const queueName = config.queueName || process.env.SERVICE_BUS_QUEUE || 'workflow-queue';
  const deploymentId = config.deploymentId || process.env.WORKFLOW_DEPLOYMENT_ID || 'azure-default';

  // Initialize Cosmos DB client if not provided
  const cosmosClient =
    config.cosmosClient ||
    (() => {
      const endpoint = process.env.COSMOS_ENDPOINT || 'https://localhost:8081';
      const key = process.env.COSMOS_KEY;

      // Determine if using emulator (localhost addresses)
      const isEmulator = endpoint.includes('localhost') || endpoint.includes('127.0.0.1');
      const isHttp = endpoint.startsWith('http://');

      // Configure connection policy with timeouts for emulator
      const connectionPolicy = isEmulator
        ? {
            requestTimeout: 30000,
          }
        : {
            requestTimeout: 10000,
          };

      // Configure HTTPS agent for emulator's self-signed certificate
      // See: https://learn.microsoft.com/en-us/azure/cosmos-db/local-emulator-export-ssl-certificates
      let agent;
      let allowInsecureConnection = false;

      if (isEmulator) {
        if (isHttp) {
          // HTTP mode - allow insecure connection
          // See: https://learn.microsoft.com/en-us/azure/cosmos-db/emulator-linux
          allowInsecureConnection = true;
        } else {
          // HTTPS mode with self-signed cert
          agent = new https.Agent({
            rejectUnauthorized: false, // Accept self-signed certificates for emulator
            keepAlive: true,
            // Allow older TLS versions for emulator compatibility
            minVersion: 'TLSv1',
            maxVersion: 'TLSv1.3',
          });
        }
      }

      if (key) {
        return new CosmosClientClass({
          endpoint,
          key,
          connectionPolicy,
          ...(allowInsecureConnection && { allowInsecureConnection }),
          ...(agent && { agent }),
        });
      }

      // For Azure AD authentication in production
      try {
        const { DefaultAzureCredential } = require('@azure/identity');
        return new CosmosClientClass({
          endpoint,
          aadCredentials: new DefaultAzureCredential(),
          connectionPolicy,
          ...(allowInsecureConnection && { allowInsecureConnection }),
        });
      } catch {
        // Fall back to emulator key for local development
        return new CosmosClientClass({
          endpoint,
          key: 'C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw==',
          connectionPolicy,
          ...(allowInsecureConnection && { allowInsecureConnection }),
          ...(agent && { agent }),
        });
      }
    })();

  // Service Bus client (optional for test mode)
  let serviceBusClient: ServiceBusClient | undefined = config.serviceBusClient;
  let serviceBusConnectionString: string | undefined;
  if (!serviceBusClient && process.env.SERVICE_BUS_CONNECTION_STRING) {
    serviceBusConnectionString = process.env.SERVICE_BUS_CONNECTION_STRING;
    serviceBusClient = new ServiceBusClientClass(serviceBusConnectionString);
  }

  // Lazy-initialized database reference
  let database: Database | undefined;

  async function getDatabase(): Promise<Database> {
    if (!database) {
      database = await ensureInfrastructure(cosmosClient, databaseName);
    }
    return database;
  }

  // Create the world components with lazy container access
  // We use a proxy pattern to defer container access until the database is initialized
  let storageInstance: ReturnType<typeof createStorage> | undefined;
  let streamerInstance: ReturnType<typeof createStreamer> | undefined;

  const queue = createQueue({
    client: serviceBusClient,
    queueName,
    deploymentId,
    connectionString: serviceBusConnectionString,
    queueAuthKey: config.queueAuthKey,
  });

  return {
    // Event ids are slot-numbered and allocated at the commit (the batch
    // Create of the slot-keyed document), so this World is current-spec
    // compliant by construction: no pre-assigned positions, no noop sealing.
    specVersion,

    // hookForceClaim converges through a transfer record on the token document.
    // dynamicWorkflowCode is inline only, and every delivery is authenticated.
    // Undeclared on purpose:
    // maxConcurrency: Service Bus serializes a run only on a session-enabled queue,
    //   which start() does not provision and the consumer setup is outside this package.
    // invoke: the queue is asynchronous only, with no exclusive active runner.
    // experimental_queueHold: a sender cannot claim a queued message for inline work.
    // resolvedHookResume: no refusal path guarantees nothing was written for cached delivery.
    // deploymentAffinity: deployment ids do not route deliveries to immutable builds.
    // rateEventsInBatch: needs events.createBatch, which this world does not implement.
    capabilities: {
      hookResumeDedup: true,
      hookForceClaim: true,
      hookRetention: { active: true },
      atomicStartHook: { active: true },
      inBandFence: true,
      rateLimits: true,
      dynamicWorkflowCode: true,
    },

    get runs() {
      if (!storageInstance) {
        throw new Error('Azure world not started. Call start() first.');
      }
      return storageInstance.runs;
    },

    get events() {
      if (!storageInstance) {
        throw new Error('Azure world not started. Call start() first.');
      }
      return storageInstance.events;
    },

    get steps() {
      if (!storageInstance) {
        throw new Error('Azure world not started. Call start() first.');
      }
      return storageInstance.steps;
    },

    get hooks() {
      if (!storageInstance) {
        throw new Error('Azure world not started. Call start() first.');
      }
      return storageInstance.hooks;
    },

    get experimental_snapshots() {
      if (!storageInstance) {
        throw new Error('Azure world not started. Call start() first.');
      }
      return storageInstance.experimental_snapshots;
    },

    queue: queue.queue,
    queueBatch: queue.queueBatch,
    queueAuthMode: queue.queueAuthMode,
    createQueueHandler: queue.createQueueHandler,
    getDeploymentId: queue.getDeploymentId,

    get streams() {
      if (!streamerInstance) {
        throw new Error('Azure world not started. Call start() first.');
      }
      return streamerInstance.streams;
    },

    async start() {
      const db = await getDatabase();

      const streamer = createStreamer({
        streamsContainer: db.container(CONTAINER_WORKFLOW_STREAMS),
      });
      streamerInstance = streamer;

      const storage = createStorage({
        container: db.container(CONTAINER_WORKFLOW_RUNS),
        hooksByTokenContainer: db.container(CONTAINER_HOOKS_BY_TOKEN),
        deploymentId,
        maxEventsPerRun: config.maxEventsPerRun,
        rateLimitScope: config.rateLimitScope,
        rateLeaseMs: config.rateLeaseMs,
        purgeStreams: (runId) => streamer.purgeRun(runId),
      });
      storageInstance = storage;

      // Finish any retention purge a crashed process left half-done.
      await storage.resumePendingPurges();

      // Start the queue (embedded world in test mode)
      if (queue.start) {
        await queue.start();
      }
    },

    async close() {
      await queue.close();
      // Only tear down clients this world created itself; injected clients
      // stay owned by the caller.
      if (!config.serviceBusClient && serviceBusClient) {
        await serviceBusClient.close();
      }
      if (!config.cosmosClient) {
        cosmosClient.dispose();
      }
    },
  };
}

// Export createWorld as an alias for compatibility with @workflow/world
export { createAzureWorld as createWorld };
