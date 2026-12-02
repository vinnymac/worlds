# @fantasticfour/world-upstash

Serverless World implementation using [Upstash Redis](https://upstash.com/docs/redis) and [QStash](https://upstash.com/docs/qstash) for edge-ready durable workflows.

## Features

- **Serverless-first**: Built for edge runtimes and serverless environments
- **Global distribution**: Upstash Redis provides global replication with sub-millisecond latency
- **HTTP-based queue**: QStash delivers reliable HTTP-based job queuing without persistent connections
- **Zero infrastructure**: No Redis or queue servers to manage
- **Pay-per-use**: Cost-effective pricing model based on actual usage

## Installation

```bash
pnpm add @fantasticfour/world-upstash
```

## Prerequisites

You'll need:

1. **Upstash Redis database** - [Create one for free](https://console.upstash.com/redis)
2. **QStash queue** - [Get your QStash token](https://console.upstash.com/qstash)

## Configuration

Set these environment variables:

```bash
# Upstash Redis (required)
UPSTASH_REDIS_REST_URL=https://your-redis.upstash.io
UPSTASH_REDIS_REST_TOKEN=your-redis-token

# QStash (required)
QSTASH_TOKEN=your-qstash-token
QSTASH_TARGET_URL=https://your-app.com/api/workflow
QSTASH_CURRENT_SIGNING_KEY=your-current-signing-key
QSTASH_NEXT_SIGNING_KEY=your-next-signing-key

# Optional
WORKFLOW_REDIS_KEY_PREFIX=workflow:
```

### Retry budget

When a delivery's handler responds with a non-2xx status, QStash redelivers the
message. QStash's own default retry count is small (3 on the free plan), which
is well below the workflow runtime's expectation of up to 48 total deliveries
before a run is marked failed. This world therefore defaults to **47 retries
(48 total deliveries)** so transient failures are not dropped prematurely.

Override it with `qstashRetries` (QStash clamps the value to your plan's
maximum):

```typescript
const world = createWorld({
  qstashRetries: 20,
});
```

## Usage

### Basic Setup

```typescript
import { createWorld } from '@fantasticfour/world-upstash';

const world = createWorld({
  redisUrl: process.env.UPSTASH_REDIS_REST_URL,
  redisToken: process.env.UPSTASH_REDIS_REST_TOKEN,
  qstashToken: process.env.QSTASH_TOKEN,
  qstashTargetUrl: 'https://your-app.com/api/workflow',
  keyPrefix: 'workflow:',
});
```

### With Environment Variables

```typescript
import { createWorld } from '@fantasticfour/world-upstash';

// Uses env vars: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN, QSTASH_TOKEN, QSTASH_TARGET_URL
const world = createWorld();
```

### Vercel Edge Runtime

This world works seamlessly with Vercel Edge Runtime:

```typescript
// app/api/workflow/route.ts
import { createWorld } from '@fantasticfour/world-upstash';
import { WorkflowRegistry } from '@workflow/core';

export const runtime = 'edge';

const world = createWorld();
const registry = new WorkflowRegistry();

export async function POST(request: Request) {
  const { runId } = await request.json();
  // Handle workflow execution
}
```

## Real-time Streaming

This world does not offer `events.subscribe`: the Upstash REST API has no
long-lived connection to push over, so the runtime tails the event log by
polling. `streams.get` polls the same way.

`streams.createWriteSession` and `streams.writeMulti` append a group of chunks
in one request. A session refuses a chunk sequence gap and closes only after
its earlier writes are durable.

Bulk and waiting reads: `runs.getMany` reads every run in one `MGET`;
`runs.waitForTerminalStatus` polls the run once a second and returns the live
snapshot at its budget or on abort; `runs.cancelMany` cancels each run through
the atomic cancel script and reports a per-run outcome; `queue.queueBatch`
publishes up to 100 messages per QStash batch request (loopback mode hands each
to the delivery pump) and reports a malformed entry without failing the batch.
A failed batch request rejects, since QStash may have accepted part of it.

`experimental_snapshots` keeps one snapshot envelope per run, stored base64
encoded. A save on an ended run stores nothing, and the terminal run transition
deletes the snapshot in the same script that ends the run.

To follow a run from your own code, poll:

```typescript
// Poll for events
const events = await world.events.list({
  runId: 'wrun_...',
  pagination: { limit: 100, sortOrder: 'desc' },
});

// Check run status
const run = await world.runs.get('wrun_...');
```

## QStash Webhook Handler

Your workflow endpoint receives QStash webhook calls:

```typescript
// app/api/workflow/route.ts
export async function POST(request: Request) {
  const { runId } = await request.json();

  // Process workflow run
  const run = await world.runs.get(runId);
  // ... execute workflow logic

  return new Response('OK', { status: 200 });
}
```

## Workflow Spec Version

The World mints spec version 10 (rate limits on single-orchestrator runs) and
honours `WORKFLOW_SPEC_VERSION` from 6 to 10. Keep `WORKFLOW_SPEC_VERSION=8`
until every worker has upgraded: once a spec 9 or 10 run exists, every worker
that handles it must support that spec.

Declared capabilities:

- `dynamicWorkflowCode`: inline code only; a deferred `dynamicWorkflowCodeRef`
  is refused with a 400.
- `hookForceClaim`: the token transfer, the owner's `hook_disposed` and the
  claimer's `hook_created` commit in one script.
- `hookResumeDedup`: each run keeps its claimed resume IDs in
  `hook_resumes:{runId}`. The `EVAL` that appends a keyed `hook_received`
  claims its resume ID, so a retried resume returns the original event even
  if the Hook was disposed or the run has finished. Reusing a resume ID for
  a different Hook or payload digest is refused as an entity conflict.
  Deleting the run's data deletes its claims too, after which a retry is
  refused.
- `hookRetention`: a run's end keeps a Hook whose retention runs on; it reads
  as a Hook, refuses deliveries and holds its token until the retention
  passes. Retentions beyond 30 days are refused.
- `atomicStartHook`: `run_created` (and the resilient `run_started`) admit the
  start Hook in the script that creates the run.
- `inBandFence`: each run keeps its in-band count in `in_band:{runId}`. Every
  appending `EVAL` checks the expected count and advances it in the same
  script, so a stale orchestrator write is refused before anything is
  written.
- `rateLimits`: each key's arrival time lives in `rate:{sha256(key)}`, shared
  by every run under the same `keyPrefix`. One `EVAL` checks that neither the
  key nor the call moved since the decision, stores the new arrival time and
  commits the decided event; a lost race decides again. The arrival time
  expires once it lapses.
- `rateEventsInBatch`: `events.createBatch` decides trailing `rate_created`
  and `rate_acquired` items in order, after the fence, against the arrival
  times earlier items in the same batch moved. A key that keeps moving under
  the batch defers that item and every later rate item with a retryable
  `503 rate-batch-deferred`; nothing is reserved for them.

Not declared: `maxConcurrency` and `resolvedHookResume` (the storage API has
no cached Hook delivery endpoint).

`events.createBatch` takes up to 100 step, wait, `run_completed`,
`run_failed` and rate events. The World plans every item in JavaScript against
the values it read, then one `EVAL` checks the fence and that none of those
values moved, and commits the whole plan: consecutive slots, entity changes,
index updates, and the run's release and retention purge. If a value moved,
nothing is written and the World plans again. Each item gets the status its
single write would get; a refused item takes no slot and refuses the later
items for the same entity. A stale fence refuses the whole block with a 412.
`hook_received` is not batchable, because a batch item cannot carry a
`resumeId`.

Every entity change commits in one Lua `EVAL` together with its event, so a
run or step never changes state without the matching event in the log.

## Data Retention

A run started with `retention: 0` (the `$retention` attribute set to `"0"`)
has its user data deleted when it finishes, in the same `EVAL` as the
terminal event: run input, output, error and dynamic code; step input,
output and error; every event's `eventData`; and stream chunk data. Run,
step and event metadata stay, and the run gains `expiredAt`. A step write
or stream chunk that lands after the purge is stored without its data. Any
other `$retention` value keeps the data and logs a warning.

`runs.deleteDataMany({ runIds })` deletes the same data from finished runs
on demand and reports one outcome per run.

## Queue Authentication

With `QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY` set, the
handler verifies the QStash signature before the runtime sees a delivery,
and the queue declares `queueAuthMode: 'skip'`. Without them `createWorld`
throws, because the flow route could not tell QStash deliveries from forged
ones. For local development only, pass
`dangerouslyAcceptUnsignedDeliveries: true` to accept unsigned deliveries;
the queue then leaves `queueAuthMode` undeclared and logs a warning.

Loopback mode declares `queueAuthMode: 'loopback'`. Each delivery carries
the app's queue auth key, which every process shares through the Redis key
`<keyPrefix>queue-auth-key`, and the runtime refuses deliveries without it.

## Comparison with Other Worlds

| Feature             | world-upstash     | world-redis-bullmq | world-firestore-tasks       |
| ------------------- | ----------------- | ------------------ | --------------------------- |
| Infrastructure      | None (serverless) | Redis + BullMQ     | GCP Firestore + Cloud Tasks |
| Real-time streaming | No (use polling)  | Yes                | Yes                         |
| Edge runtime        | Yes               | No                 | No                          |
| Global replication  | Yes               | No                 | Yes                         |
| Cost model          | Pay-per-use       | Fixed server costs | Pay-per-use                 |
| Local development   | Limited           | Yes                | Yes (emulators)             |

## Local Development

For local development, we recommend using `@fantasticfour/world-redis-bullmq` or `@workflow/world-local` instead. Upstash is optimized for production serverless environments.

## License

Apache-2.0
