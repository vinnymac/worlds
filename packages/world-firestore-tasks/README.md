# @fantasticfour/world-firestore-tasks

GCP-native workflow backend using Cloud Firestore for storage and Cloud Tasks for queue management. Features best-in-class real-time streaming via native Firestore listeners.

## Why Use This Package

- **Real-Time Excellence**: Native Firestore listeners for true push-based streaming
- **Cost-Effective**: 30-50% cheaper than AWS for many workloads
- **Auto-Scaling**: Serverless infrastructure with multi-region support
- **ACID Transactions**: Strong consistency guarantees
- **Rich Querying**: Composite indexes for complex queries
- **Developer Experience**: Excellent GCP tooling and documentation

Best for GCP deployments requiring real-time updates, cost optimization, and serverless NoSQL storage.

## Installation

```bash
pnpm add @fantasticfour/world-firestore-tasks
```

## Prerequisites

- **GCP Account**: Active Google Cloud Platform account
- **Firestore**: Native mode database enabled
- **Cloud Tasks**: API enabled in your project
- **Service Account**: Credentials with Firestore and Cloud Tasks permissions

## Usage

```typescript
import { Firestore } from '@google-cloud/firestore';
import { CloudTasksClient } from '@google-cloud/tasks';
import { createWorld } from '@fantasticfour/world-firestore-tasks';

const firestore = new Firestore({
  projectId: 'my-project',
});

const tasksClient = new CloudTasksClient();

const world = createWorld({
  firestore,
  tasksClient,
  project: 'my-project',
  location: 'us-central1',
  queueName: 'workflow-queue',
  targetUrl: 'https://my-app.run.app',
  deploymentId: 'production',
});

// Create a workflow run
const run = await world.runs.create({
  runId: ulid(),
  workflowName: 'my-workflow',
  status: 'pending',
  input: ['arg1', 'arg2'],
  deploymentId: 'production',
  executionContext: {},
  createdAt: new Date(),
  updatedAt: new Date(),
});
```

## Architecture

- **Storage**: Cloud Firestore (serverless NoSQL document database)
- **Queue**: Cloud Tasks (HTTP-based task queue)
- **Streaming**: Firestore real-time listeners (native push updates)
- **Indexes**: Composite indexes for efficient querying
- **IDs**: slot-numbered event ids (`evnt_` + zero-padded position); ULID run ids

## Workflow SDK 5 contract

The spec version is minted with `mintedSpecVersion()`, so runs are created at
spec 10 unless `WORKFLOW_SPEC_VERSION` selects 6 to 9.

Declared capabilities:

- `dynamicWorkflowCode`: stored inline with the run, echoed on create, and returned
  by `runs.get` with `resolveData: 'all'`. A `dynamicWorkflowCodeRef` is rejected
  (no upload hook), so code must fit one document. Safe because every delivery
  is authenticated (see Queue authentication).
- `hookResumeDedup`: a `hook_received` carrying a `resumeId` commits at most
  once per `(runId, resumeId)`. A `resumes` document is written in the same
  transaction as the event, so a redelivery returns the first event. A reused
  `resumeId` with a different hook or payload digest is an `EntityConflictError`.

- `hookForceClaim`: `createHook({ experimental_force: true })` runs in one
  transaction. It appends `hook_disposed{forceClaimedBy}` to the victim's log,
  deletes the victim's hook, re-points the token with `claimedFrom` and journals
  the claimer's `hook_created`. A later `hook_received` on the taken hook gets a
  `HookForceClaimedError` naming the current owner. A victim below spec 8 is
  never taken from: the claimer gets a `hook_conflict` with
  `forceRefusedReason: 'victim-spec-version'`.

- `hookRetention`: `tokenRetentionUntil` is stored on the hook and its token
  document and capped at 30 days (`WORKFLOW_FIRESTORE_HOOK_RETENTION_LIMIT_DAYS`;
  a longer request is a 400). When the run ends, hooks with a running retention
  stay readable, take no deliveries (`RunExpiredError`) and hold the token; once
  it passes, the hook is hidden from reads and the token can be claimed. A
  `hook_disposed` frees the token at once.

- `atomicStartHook`: `run_created` and a resilient `run_started` carrying
  `startHook` decide the candidate in one transaction. It claims the token,
  writes the start hook (`hookId` from `startHookId(runId)`) and records an
  immutable decision in `start_hook_decisions`, together with the run. A refused
  candidate writes only its decision and throws `HookConflictError`; repeats
  return the same answer. A candidate older than 24 hours, a token mismatch, a
  run made without a start hook or a retention over the limit is a
  `START_HOOK_ADMISSION_REJECTED`. The orphan-staging conformance cases are
  skipped: admission and the run are one commit, so no rowless state exists.

- `inBandFence` (spec 9): each run document holds `seqInBand`, starting at 1.
  An in-band write reads it in the same transaction as the slot allocation,
  refuses a mismatch with `InBandSupersededError` (nothing written) and
  advances it with the events. `events.list` returns `snapshot` (the count,
  then the top slot) before the page. An in-band write without
  `expectedSeqInBand` is a 400, `occurredAt` becomes `createdAt`, an
  out-of-band `wait_completed` on a spec 9 run is a 409, and a lazy
  `step_started` on one records creation on itself. A valid in-band
  `wait_completed` stays accepted after the run ended: it appends at the next
  slot, and a `wait_done` marker written with every completion decides
  duplicates because terminal cleanup deletes the wait. A stale fence is still a 412.

- `rateLimits` (spec 10): a `rate_created` or `rate_acquired` is decided inside
  the run's event transaction, so the key's next free time, the call's record
  and the committed event land together or not at all; a refused write
  reserves nothing. A key lives in `workflow_rate_limits/{sha256(scope, key)}`
  and each call in `workflow_runs/{runId}/rates/{correlationId}`. The decision
  is the SDK's own GCRA (`decideRateLimit`, `decideRateWake`), on the world's
  clock. Rate events need an in-band write on a spec 10 run; `rate_failed` is
  written only by the world. `rateLimitScope` (default `workflow`) separates
  limits for worlds that share one Firestore. Keys idle past their time are
  inert; enable a Firestore TTL policy on `workflow_rate_limits.expireAt` to
  delete them. Every call on one key serializes on that key's document, so
  expect a few hundred reservations per second per key at most.

- `events.subscribe`: a snapshot listener on the run's `events` collection,
  started after the given slot. Events reach the consumer once, in slot order;
  a skipped slot, a failing consumer or a listener error ends the feed through
  `onError`, and the runtime's own poll covers the rest. Each live
  subscription holds one listener open, so Firestore bills a read per delivered
  event.

- `streams.createWriteSession`: an ordered writer per stream. Groups commit in
  batches of up to 500 writes under chunk ids fixed at the first attempt, so a
  retry after a lost reply overwrites itself. A group already durable is
  accepted again without a write; a gap or a write after close is refused.

- Bulk and read APIs: `runs.getMany` (input order, `null` for a missing run),
  `runs.waitForTerminalStatus` (re-reads every 250 ms, returns the latest
  snapshot when the budget ends) and `queueBatch` (Cloud Tasks has no batch send,
  so it runs the single sends 10 at a time and reports each entry).

- `events.createBatch` and `rateEventsInBatch`: one Firestore transaction plans
  every item and commits once, so the block takes consecutive slots with no
  other writer between its items (a racing writer that takes a slot below the
  block fails the commit and the whole batch replans against the advanced log).
  Handlers stage their writes on an in-memory overlay (`src/event-tx.ts`), so
  each item reads what the earlier items wrote and a refused item rolls back only
  its own writes. Per item: a refusal answers its status and code, and later
  items of the same entity are answered `409 batch-earlier-position-failed`.
  `allocated` counts the admitted items; a stale `expectedSeqInBand` refuses the
  whole block with 412. Rate events must end the batch and are decided in order;
  past 25 decisions per attempt the rest answer `503 rate-batch-deferred` with
  nothing committed, and the runtime sends them again. A batch carries at most
  100 items and is refused, never split. `run_created`, `run_started`,
  `run_cancelled`, `hook_created`, `hook_disposed`, `attr_set`, `hook_received`
  (resume dedup keys on a `resumeId` a batch item cannot carry) and
  `rate_failed` are refused with 400. A retried in-band batch is refused with
  412; a retried plain batch answers 409 per item.

- Not declared: `runs.cancelMany`. `@workflow/world-postgres` 5.5.1 has no
  `cancelMany`, and the runtime's bulk cancel (`@workflow/core` 5.8.1
  `cancelRuns`) skips the wake that its single `cancelRun` sends to a spec 9
  run, so the per-run loop is the correct one.

- Also not declared: `maxConcurrency` (Cloud Tasks limits dispatches per queue,
  never per run, so the in-band fence alone keeps overlap safe), `invoke`,
  `experimental_queueHold`, `resolvedHookResume` and `deploymentAffinity` (the
  queue is asynchronous only and routes by neither deployment nor sender claim).

- `experimental_snapshots`: a VM snapshot is stored as chunk documents of up to
  900 KB under the run, written first, then published by one transaction that
  also checks the run has not ended. A save for an ended run is dropped, and a
  run ending (or being purged) deletes its snapshot.

### Queue authentication

The world always declares `queueAuthMode: 'loopback'`. Under test the embedded
pump sends the process key. In production every Cloud Tasks task carries a shared
key (`queueAuthKey` or `WORKFLOW_QUEUE_AUTH_KEY`, 32 random bytes as base64url;
generate one with `generateQueueAuthKey()` from `@workflow/utils`) in the
`x-workflow-auth` header. Creating the world with a Cloud Tasks client and no key
throws. The runtime refuses any delivery without the key with a 401, and the
handler checks it again. Keep the target URL on HTTPS so the key is not exposed.

### Run retention

A run with the `$retention` attribute set to zero has its user data purged when
it finishes. The terminal transaction commits the run without input, output,
error, dynamic workflow code or start hook metadata, sets `expiredAt`, flags
`purgePending`, and writes the terminal event already scrubbed. The purge then
scrubs the run's step and event documents (in pages of 200, under the
500-write transaction limit), clears its stream chunks, and clears the flag.
Every step is idempotent: a crash leaves `purgePending` set and `start()`
finishes the purge. A step that completes late on a purged run stores no output
and writes a scrubbed event. A purged stream is empty and done.

`runs.deleteDataMany()` applies the same purge to terminal runs on demand and
reports `deleted`, `already_deleted`, `skipped`, `not_found` or `failed` per run.

### Other behaviour

A lazy `step_started` writes the synthetic `step_created`, the `step_started`
event and the step document in one transaction, and a start on a terminal run
is refused with `RunExpiredError` even if the step reads `running`. A hook
token left behind by a terminal run can be claimed by a new run. `runs.list`
accepts a status array (`[]` matches nothing; more than 30 statuses is not
supported by Firestore `in`). `events.list` reports `maxEvents` and honors
`signal`; the `specVersion` hint is ignored because the log is read whole.

## Firestore Collections

- `workflow_runs` - Main workflow state
- `workflow_runs/{runId}/events` - Event subcollection
- `workflow_runs/{runId}/steps` - Step subcollection
- `workflow_runs/{runId}/hooks` - Hook subcollection
- `workflow_runs/{runId}/rates` - Rate limit call records
- `workflow_rate_limits` - One document per rate limit key (TTL field `expireAt`)
- `workflow_streams/{streamId}/chunks` - Stream chunks with listeners

Composite indexes required:

- `workflowName ASC, createdAt DESC`
- `status ASC, createdAt DESC`
- `workflowName ASC, status ASC, createdAt DESC`
- events (collection group): `correlationId ASC, eventId ASC|DESC`
- events (collection group): `correlationId ASC, runId ASC, eventId ASC|DESC`
- hooks (collection group): `hookId ASC`

The full set lives in `firestore.indexes.json`; deploy it with
`firebase deploy --only firestore:indexes`.

## Real-Time Streaming

Firestore provides the best streaming experience among all world implementations:

```typescript
// True push-based updates, no polling required
const unsubscribe = firestore
  .collection('workflow_streams')
  .doc(streamId)
  .collection('chunks')
  .orderBy('sequence', 'asc')
  .onSnapshot((snapshot) => {
    snapshot.docChanges().forEach((change) => {
      if (change.type === 'added') {
        const chunk = change.doc.data();
        controller.enqueue(chunk.data);
      }
    });
  });
```

**Streaming Comparison:**

- Firestore: <50ms latency, native listeners, excellent efficiency
- Redis/Postgres: <100ms, pub/sub, good efficiency
- Others: 100-200ms+, polling-based, fair efficiency

## Testing

Tests run against the Firestore emulator.

### Setup

Install Firebase CLI (includes emulator):

```bash
npm install -g firebase-tools
```

### Run Tests

1. **Start emulator** (separate terminal):

   ```bash
   firebase emulators:start --only firestore --project=test-project
   ```

2. **Run tests**:
   ```bash
   pnpm --filter @fantasticfour/world-firestore-tasks test
   ```

### Test Coverage

- **storage.test.ts**: CRUD operations, status transitions, filtering
- **spec.test.ts**: @workflow/world interface compliance
- **realtime.test.ts**: Real-time listeners, transactions, lifecycle

Total: ~1,100 lines ensuring production reliability.

## Cost Estimate

**Firestore:**

- Document reads: $0.06 per 100K
- Document writes: $0.18 per 100K
- Storage: $0.18/GB-month

**Cloud Tasks:**

- First 1M tasks/month: Free
- Additional: $0.40 per million

**Estimated Monthly Cost:**

- **Low usage** (100K workflows/month): $5-10
- **Medium usage** (1M workflows/month): $15-30
- **High usage** (10M workflows/month): $80-150

Typically 30-50% cheaper than AWS DynamoDB + SQS.

## Configuration Options

| Option               | Type               | Description                                                                                                                                |
| -------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `firestore`          | `Firestore`        | Firestore client instance                                                                                                                  |
| `tasksClient`        | `CloudTasksClient` | Cloud Tasks client instance                                                                                                                |
| `project`            | `string`           | GCP project ID                                                                                                                             |
| `location`           | `string`           | Cloud Tasks location (e.g., 'us-central1')                                                                                                 |
| `queueName`          | `string`           | Cloud Tasks queue name                                                                                                                     |
| `targetUrl`          | `string`           | HTTP endpoint for task delivery                                                                                                            |
| `deploymentId`       | `string`           | Deployment identifier                                                                                                                      |
| `dispatchDeadlineMs` | `number`           | How long Cloud Tasks waits for a task's response before retrying it. Integer in 15000..1800000. Default: Cloud Tasks' own, 600000 (10 min) |

## Environment Variables

```bash
# GCP credentials (or use service account key file)
export GOOGLE_APPLICATION_CREDENTIALS="/path/to/service-account.json"

# Application config
export GCP_PROJECT_ID="my-project"
export GCP_LOCATION="us-central1"
export CLOUD_TASKS_QUEUE="workflow-queue"
export TARGET_URL="https://my-app.run.app"
```

## When to Choose This Package

**Use world-firestore-tasks when:**

- GCP-native architecture required
- Real-time streaming is important
- Cost optimization desired
- NoSQL document model fits your data
- Already using GCP ecosystem

**Consider alternatives when:**

- SQL queryability required -> use @fantasticfour/world-postgres-redis
- AWS ecosystem -> use @fantasticfour/world-dynamodb-sqs
- Multi-cloud strategy -> use @fantasticfour/world-upstash
- Edge deployment -> use @fantasticfour/world-cloudflare

## Performance Characteristics

- **Latency**: 10-50ms per operation (GCP region-dependent)
- **Streaming**: <50ms real-time updates (native listeners)
- **Throughput**: Auto-scales with traffic
- **Consistency**: Strong consistency with ACID transactions

## License

Apache License
