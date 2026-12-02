# @fantasticfour/world-azure

Azure Cosmos DB + Service Bus World implementation for the @fantasticfour/workflow ecosystem.

## Architecture

| Component | Service                   | Notes                                                            |
| --------- | ------------------------- | ---------------------------------------------------------------- |
| Storage   | Azure Cosmos DB (SQL API) | Single-container model with type discriminators                  |
| Queue     | Azure Service Bus         | FIFO, deduplication, sessions; embedded world-local in tests     |
| Streaming | Cosmos DB polling         | Sequence-based chunk ordering with polling for real-time updates |

### Container Strategy

All workflow entities live in a single `workflow_runs` container with `/runId` as the partition key. Documents are distinguished by a `type` discriminator field:

```
workflow_runs (partition key: /runId)
  type: "run"    - workflow run entities
  type: "event"  - event-sourced history
  type: "step"   - step entities
  type: "hook"   - webhook hooks

hooks_by_token (partition key: /token)
  O(1) hook lookup by token

workflow_streams (partition key: /streamId)
  Stream chunks for real-time streaming
```

This minimizes container count (lower cost, simpler management) while maintaining excellent query performance via partition isolation per run.

## Quick Start

```bash
pnpm add @fantasticfour/world-azure
```

```typescript
import { createAzureWorld } from '@fantasticfour/world-azure';

const world = createAzureWorld({
  databaseName: 'my-workflow-db',
  deploymentId: 'my-app-v1',
});

await world.start();
```

## Authentication

### Local Development (Cosmos DB Emulator)

```bash
# Start the Cosmos DB Linux emulator
docker run -p 8081:8081 -p 10251-10254:10251-10254 \
  mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:latest

# Set environment variables
export COSMOS_ENDPOINT=https://localhost:8081
export COSMOS_KEY=C2y6yDjf5/R+ob0N8A7Cgv30VRDJIWEHLM+4QDU5DE2nQ9nDuVTqobD4b8mGGyPMbIZnqyMsEcaGQy67XIw/Jw==
```

### Production (Azure AD / Managed Identity)

```typescript
import { DefaultAzureCredential } from '@azure/identity';
import { CosmosClient } from '@azure/cosmos';
import { createAzureWorld } from '@fantasticfour/world-azure';

const cosmosClient = new CosmosClient({
  endpoint: process.env.COSMOS_ENDPOINT!,
  aadCredentials: new DefaultAzureCredential(),
});

const world = createAzureWorld({ cosmosClient });
await world.start();
```

### Production (Connection String)

```typescript
import { CosmosClient } from '@azure/cosmos';
import { createAzureWorld } from '@fantasticfour/world-azure';

const cosmosClient = new CosmosClient(process.env.COSMOS_CONNECTION_STRING!);
const world = createAzureWorld({ cosmosClient });
await world.start();
```

## Environment Variables

| Variable                        | Description                   | Default                  |
| ------------------------------- | ----------------------------- | ------------------------ |
| `COSMOS_ENDPOINT`               | Cosmos DB endpoint URL        | `https://localhost:8081` |
| `COSMOS_KEY`                    | Cosmos DB account key         | Emulator key             |
| `COSMOS_DATABASE`               | Database name                 | `workflow`               |
| `SERVICE_BUS_CONNECTION_STRING` | Service Bus connection string | (none, uses embedded)    |
| `SERVICE_BUS_QUEUE`             | Service Bus queue name        | `workflow-queue`         |
| `WORKFLOW_DEPLOYMENT_ID`        | Deployment identifier         | `azure-default`          |

### Service Bus queue requirements

The runtime relies on queue-level deduplication of `idempotencyKey` (mapped to
the Service Bus `messageId`), which only works when the queue was created with
**duplicate detection** enabled. When a connection string is available,
`start()` creates the queue with `requiresDuplicateDetection: true` (or fails
loudly if an existing queue lacks it; the setting cannot be changed after
creation). When only a `ServiceBusClient` is injected, the configuration cannot
be introspected; ensure the queue was provisioned with duplicate detection.

## Workflow SDK 5 contract

Spec version is minted with `mintedSpecVersion()`, so runs are created at spec 8
unless `WORKFLOW_SPEC_VERSION` selects 6 to 8. A value of 9 or 10 is ignored
with a warning, because this world has no in-band fence or rate-limit slots.

Declared capabilities:

- `dynamicWorkflowCode`: stored inline with the run, echoed on create, and returned
  by `runs.get` with `resolveData: 'all'`. A `dynamicWorkflowCodeRef` is rejected
  (no upload hook), so code must fit one document. Safe because every delivery
  is authenticated (see Queue authentication).
- `hookResumeDedup`: a `hook_received` carrying a `resumeId` commits at most
  once per `(runId, resumeId)`. A `resume:` document is created in the same
  transactional batch as the event, so a redelivery returns the first event.
- `hookForceClaim`: the token claim and the run logs live in different containers,
  so a force claim is a transfer record written onto the token document behind its
  ETag. Any instance that meets a pending transfer finishes it: dispose the victim
  hook (the `hook_disposed` event, the victim run document's ETag and the hook
  delete share one batch, so a racing `hook_received` is ordered before it or
  refused), create the claimer's hook, then re-point the token. Each step is
  idempotent, so a crash at any point converges. A refused delivery surfaces
  `HookForceClaimedError`. Under contention a delivery can still exhaust its
  retries on the victim run document and surface the batch error; it was not
  accepted and is safe to retry.

- `hookRetention`: `tokenRetentionUntil` is stored on the hook and its token
  document and capped at 30 days (`WORKFLOW_AZURE_HOOK_RETENTION_LIMIT_DAYS`; a
  longer request is a 400). When the run ends, hooks with a running retention
  stay readable, take no deliveries (`RunExpiredError`) and hold the token; once
  it passes, the hook is hidden from reads and the token can be claimed. A
  `hook_disposed` frees the token at once.

- `atomicStartHook`: a `run_created` or `run_started` carrying `startHook`
  claims the token first (an ETag-conditional create or replace of the token
  document), then writes the run, its start hook, the `run_created` event and the
  accepted decision in one batch in the run's partition. A refusal writes a
  decision document, so repeats refuse the same way. A crash between the claim
  and the batch leaves a reservation that only the same candidate completes. A
  rival is refused while it holds, and may take the token once the candidate is
  older than the admission bound.

- `inBandFence` (spec 9): a `fence:<runId>` document in the run's partition
  holds `seqInBand`, starting at 1. An in-band write reads it with the slot
  allocation, refuses a mismatch with `InBandSupersededError` (nothing
  written), and replaces it ETag-conditionally in the same batch as the events,
  so a racing writer loses the batch. `events.list` returns `snapshot` (count,
  then top slot) before the page. An in-band write without `expectedSeqInBand`
  is a 400, `occurredAt` becomes `createdAt`, an out-of-band `wait_completed`
  on a spec 9 run is a 409, and a lazy `step_started` on one records creation on
  itself. A valid in-band `wait_completed` stays accepted after the run ended: it
  appends at the next slot with a `waitdone:` marker in the same batch, which
  also decides duplicates (terminal cleanup deletes the wait entity), and a
  stale fence is still a 412. `wait_created` rides the run document's etag, so a
  terminal transition that lands first refuses it. The world mints spec 10
  (spec 9 and 8 can be forced with `WORKFLOW_SPEC_VERSION`).

- `rateLimits` (spec 10): the time of each limit key lives in one document in
  its own partition (`ratelimit:<hash of scope and key>`), moved by an
  ETag-conditional replace, so concurrent callers never take the same slot. The
  event that records the reservation commits later in the run's partition, in one
  batch with the call's record (`ratecall:<runId>:<correlationId>`), a
  `committed` marker and the run document's etag. Between the two the key holds
  a lease-bound receipt (`rateLeaseMs`, default 60 s). A writer that dies there
  is reclaimed after the lease: the reclaimer creates a `void` marker in the run's
  partition, which makes the slow writer's batch fail, and only then gives the
  time back (when no later reservation sits on it, otherwise the slot stays a
  one-interval gap). A `committed` marker means the event landed, so its time
  is kept. A redelivered call reuses its own receipt instead of reserving twice.
  `rate_failed` is only ever written by the world. Rate events need an in-band
  write on a spec 10 run. `rateLimitScope` namespaces keys that share a
  database. Receipts and markers of finished runs are not deleted (a marker is
  what tells a late reclaimer the event landed).

- `events.subscribe`: reads the run partition's change feed, pinned to now
  before the tail after the given slot is replayed from a query, so no event
  falls between the two. Events reach the consumer once, in slot order; a
  skipped slot, a failing consumer or a feed error ends it through `onError`.
  The feed is polled every 250 ms (`eventFeedPollIntervalMs`), and an idle poll
  costs about one request unit.

- `streams.createWriteSession`: an ordered writer per stream. Groups commit in
  same-partition batches (at most 100 operations and about 1.5 MB) under chunk
  ids fixed at the first attempt; a 409 on retry means the batch already
  landed. A group already durable is accepted again without a write; a gap or a
  write after close is refused.

- Bulk and read APIs: `runs.getMany` (input order, `null` for a missing run),
  `runs.waitForTerminalStatus` (re-reads every 250 ms, returns the latest
  snapshot when the budget ends) and `queueBatch` (Service Bus has no batch send,
  so it runs the single sends 10 at a time and reports each entry).

- `events.createBatch` and `rateEventsInBatch`: one Cosmos transactional batch in
  the run's partition. The existing handlers run against an in-memory plan
  (`src/batch-plan.ts`) instead of the container: each item reads what the
  earlier items planned, takes the next slot from one cursor, and a refused item
  rolls back only its own writes. The net writes (one per document, ETag
  conditioned, plus the run fence replace) then commit atomically, so the block
  takes consecutive slots or nothing. A racing writer that takes a slot makes
  the commit fail and the batch replans against the advanced log. Per item: a
  refusal answers its status and code, and later items of the same entity are
  answered `409 batch-earlier-position-failed`. `allocated` counts the admitted
  items; a stale `expectedSeqInBand` refuses the whole block with 412. Rate
  events must end the batch; their reservations in the rate limit partition
  follow the single-write claim and receipt protocol and are settled after the
  commit or released when it fails. Past 25 decisions per attempt the rest
  answer `503 rate-batch-deferred` with nothing committed. A batch needing more
  than 100 operations or 2 MiB is refused with 400, never split. `run_created`,
  `run_started`, `run_cancelled`, `hook_created`, `hook_disposed`, `attr_set`,
  `hook_received` (resume dedup keys on a `resumeId` a batch item cannot carry)
  and `rate_failed` are refused with 400. A retried in-band batch is refused with
  412; a retried plain batch answers 409 per item.

- Not declared: `runs.cancelMany`. `@workflow/world-postgres` 5.5.1 has no
  `cancelMany`, and the runtime's bulk cancel (`@workflow/core` 5.8.1
  `cancelRuns`) skips the wake that its single `cancelRun` sends to a spec 9 run,
  so the per-run loop is the correct one.

- Also not declared: `maxConcurrency` (Service Bus serializes a run only on a
  session-enabled queue; `start()` creates a plain one and the consumer setup
  lives outside this package, so the in-band fence alone keeps overlap safe),
  `invoke`, `experimental_queueHold`, `resolvedHookResume` and
  `deploymentAffinity` (the queue is asynchronous only and routes by neither
  deployment nor sender claim).

- `experimental_snapshots`: a VM snapshot is stored as base64 chunk documents of
  512 KB raw in the run partition, written first, then published by one batch
  that replaces the run document behind its etag and swaps the manifest. A run
  that ends in between changes the etag, so the publish fails and the chunks
  are dropped; a run ending (or being purged) deletes its snapshot.

### Queue authentication

The world always declares `queueAuthMode: 'loopback'`. Under test the embedded
pump sends the process key. In production every message carries a shared key
(`queueAuthKey` or `WORKFLOW_QUEUE_AUTH_KEY`, 32 random bytes as base64url;
generate one with `generateQueueAuthKey()` from `@workflow/utils`) in the
`x-workflow-auth` application property. Creating the world without a key throws.
Your Service Bus trigger glue must forward that property as the request header of
the same name when it posts to the queue route; the runtime then refuses any
delivery without the key with a 401, and the handler checks it again.

### Run retention

A run with the `$retention` attribute set to zero has its user data purged when
it finishes. The terminal write commits the run document without
input, output, error, dynamic workflow code or start hook metadata, sets
`expiredAt`, and flags `purgePending`. The purge then scrubs the run's step and
event documents (in pages, replacing each with an etag guard and marking it
`purged`), clears its stream chunks, and clears the flag. Every step is
idempotent: a crash leaves `purgePending` set and `start()` finishes the purge.
A step that completes late on a purged run stores no output and writes a scrubbed
event. A purged stream is empty and done.

`runs.deleteDataMany()` applies the same purge to terminal runs on demand and
reports `deleted`, `already_deleted`, `skipped`, `not_found` or `failed` per run.

### Atomic writes

A lazy `step_started` writes the synthetic `step_created`, the `step_started`
event, the step document and a run-document fence in one batch, so a crash
cannot strand a created-but-unstarted step. `events.list` reports `maxEvents`
and honors `signal`; the `specVersion` hint is ignored because the log is read
whole.

## Indexing

The `cosmos-indexes.json` file contains the recommended indexing policy with composite indexes for common query patterns. Listings order and paginate on lexicographically ordered ids (`runId`, `stepId`, `hookId` are monotonic ULIDs; `eventId` is a fixed-width slot number, so string order equals log position), never `createdAt`, whose millisecond ties can skip or duplicate rows at page boundaries:

- `workflowName + runId` (run listings filtered by workflow)
- `status + runId` (run listings filtered by status)
- `correlationId + eventId` (event correlation lookups)

Apply via the Azure CLI:

```bash
az cosmosdb sql container update \
  --account-name <account> \
  --database-name workflow \
  --name workflow_runs \
  --resource-group <rg> \
  --idx @cosmos-indexes.json
```

## Cost Estimates

Autoscale 100-1000 RU/s, single region:

| Workload                    | Monthly Cost |
| --------------------------- | ------------ |
| Low (100K workflows/month)  | $25-50       |
| Medium (1M workflows/month) | $150-300     |
| High (10M workflows/month)  | $800-1,500   |

Tips to reduce costs:

- Use autoscale to avoid paying for idle capacity
- Set appropriate TTL on completed runs
- Use `resolveData: 'none'` for list queries to reduce bandwidth
- Monitor RU consumption via Azure Portal metrics

## When to Use This World

**Choose world-azure when:**

- Your infrastructure runs on Azure
- You need Azure AD / Managed Identity integration
- You want a fully managed document database with global distribution
- You need enterprise compliance features (encryption, VNET, private endpoints)

**Consider alternatives when:**

- You need the lowest possible cost (use world-redis or world-postgres-\*)
- You want self-hosted with no cloud dependencies (use world-nats-jetstream)
- Your team is on GCP (use world-firestore-tasks)
- Your team is on AWS (use world-postgres-\* with RDS)

## Testing

Tests use the Cosmos DB Linux emulator via Testcontainers:

```bash
pnpm test
```

The emulator is large (~2GB) and takes 2-5 minutes to start. Test timeout is set to 120 seconds accordingly. In CI, consider running Azure tests as an optional workflow.

## License

Apache-2.0
