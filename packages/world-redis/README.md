# @fantasticfour/world-redis

Pure Redis-based workflow backend using Redis Lists for lightweight queue management. Ideal for simple deployments, development environments, and small to medium-scale production workloads.

## Why Use This Package

- **Minimal Dependencies**: Single Redis instance for both storage and queuing
- **Simple Setup**: No additional queue infrastructure required
- **Cost-Effective**: Pure Redis solution without external services
- **Fast Development**: Quick local setup with Docker
- **Proven Patterns**: Based on @workflow/world-local architecture

Best for applications that need reliable workflow execution without the complexity of advanced queue systems.

## Installation

```bash
pnpm add @fantasticfour/world-redis
```

## Usage

### Environment Variables

```bash
# Required
export WORKFLOW_REDIS_URL="redis://localhost:6379"
export PORT="3000"                               # Port for embedded world HTTP server

# Optional
export WORKFLOW_REDIS_KEY_PREFIX="workflow:"     # Default: 'workflow:'
export WORKFLOW_REDIS_WORKER_CONCURRENCY="10"   # Default: 10
```

### Programmatic Usage

```typescript
import { createWorld } from '@fantasticfour/world-redis';

const world = createWorld({
  redis: 'redis://localhost:6379',
  // or use RedisOptions object:
  // redis: { host: 'localhost', port: 6379, password: 'secret' },

  keyPrefix: 'workflow:', // optional
  queueConcurrency: 10, // optional
});

await world.start();
```

## Architecture

- **Storage**: Redis Hashes and Sorted Sets
- **Queue**: Redis Lists (LPUSH/BRPOP pattern)
- **Streaming**: Redis Pub/Sub
- **IDs**: slot-numbered event ids (`evnt_` + zero-padded position); ULID run ids

## Configuration Options

| Option             | Type                     | Default                  | Description                                                                                             |
| ------------------ | ------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------- |
| `redis`            | `string \| RedisOptions` | `redis://localhost:6379` | Redis connection URL or ioredis options                                                                 |
| `keyPrefix`        | `string`                 | `workflow:`              | Prefix for all Redis keys                                                                               |
| `queueConcurrency` | `number`                 | `10`                     | Number of concurrent queue workers                                                                      |
| `heartbeatTtlMs`   | `number`                 | `90000`                  | Worker liveness TTL before reclaim (ms). Set to at least 1.5x the longest event-loop block; min `15000` |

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
- `hookResumeDedup`: a `hook_received` carrying a `resumeId` commits at most
  once per run. The append script records the claim in
  `hook_resumes:{runId}` in the same script as the event, so a retry returns
  the original event even if the hook has since been disposed or the run has
  finished. Reusing the key for a different hook or with a conflicting
  payload digest returns an entity conflict. Deleting the run's data deletes
  its claims too, after which a retry is refused.
- `hookRetention`: a run's end keeps a Hook whose retention runs on; it reads
  as a Hook, refuses deliveries and holds its token until the retention
  passes. Retentions beyond 30 days are refused.
- `atomicStartHook`: `run_created` (and the resilient `run_started`) admit the
  start Hook in the script that creates the run.
- `maxConcurrency`: a spec 9 run's orchestrator deliveries hold a per-run
  lease; the others wait in the delayed set until its release wakes them.
  Step messages skip the lease.
- `inBandFence`: each run keeps its in-band count in `in_band:{runId}`. Every
  append script checks the expected count and advances it in the same
  script, so a stale orchestrator write is refused before anything is
  written.
- `rateLimits`: each key's arrival time lives in `rate:{sha256(key)}`, shared
  by every run under the same `keyPrefix`. One script checks that neither the
  key nor the call moved since the decision, stores the new arrival time and
  commits the decided event; a lost race decides again. The arrival time
  expires once it lapses.
- `rateEventsInBatch`: `events.createBatch` decides trailing `rate_created`
  and `rate_acquired` items in order, after the fence, against the arrival
  times earlier items in the same batch moved. A key that keeps moving under
  the batch defers that item and every later rate item with a retryable
  `503 rate-batch-deferred`; nothing is reserved for them.

Not declared: `resolvedHookResume` (the storage API has no cached Hook
delivery endpoint).

`events.createBatch` takes up to 100 step, wait, `run_completed`,
`run_failed` and rate events. The World plans every item in JavaScript against
the values it read, then one script checks the fence and that none of those
values moved, and commits the whole plan: consecutive slots, entity changes,
index updates, the run's release and retention purge, and the stream mirror.
If a value moved, nothing is written and the World plans again. Each item gets
the status its single write would get; a refused item takes no slot and
refuses the later items for the same entity. A stale fence refuses the whole
block with a 412. `hook_received` is not batchable, because a batch item
cannot carry a `resumeId`.

Every entity change commits in one Lua script together with its event, so a
run or step never changes state without the matching event in the log.

`events.subscribe` pushes a run's new events to the runtime. The append script
publishes each committed slot on the run's channel; one shared subscriber
connection wakes the listeners, which read the new slots from the index. A
dropped subscriber connection ends every subscription through `onError`, and
the runtime falls back to polling.

`streams.createWriteSession` and `streams.writeMulti` commit a group of chunks,
index the stream and notify readers in one script call. A session refuses a
chunk sequence gap and closes only after its earlier writes are durable.

Bulk and waiting reads: `runs.getMany` reads every run in one `MGET`;
`runs.waitForTerminalStatus` re-reads the run when its channel reports a new
event, with a one second safety poll, and returns the live snapshot at its
budget; `runs.cancelMany` cancels each run through the atomic cancel script and
reports a per-run outcome; `queue.queueBatch` pipelines every enqueue script in
one round trip and reports a malformed entry without failing the batch.

`experimental_snapshots` keeps one snapshot envelope per run, stored as raw
bytes. A save on an ended run stores nothing, and the terminal run transition
deletes the snapshot in the same script that ends the run.

## Data Retention

A run started with `retention: 0` (the `$retention` attribute set to `"0"`)
has its user data deleted when it finishes, in the same script as the
terminal event: run input, output, error and dynamic code; step input,
output and error; every event's `eventData`; and stream chunk data. Run,
step and event metadata stay, and the run gains `expiredAt`. A step write
that lands after the purge is stored without its data. Any other
`$retention` value keeps the data and logs a warning.

`runs.deleteDataMany({ runIds })` deletes the same data from finished runs
on demand and reports one outcome per run.

## Queue Authentication

Queue deliveries to the workflow route carry an `x-workflow-auth` key
(`queueAuthMode: 'loopback'`). The key is created once per key prefix and
shared through Redis at `{jobPrefix}queue-auth-key`, so every process that
uses the same Redis accepts deliveries from the others.

## Redis Cluster

This World is not Redis Cluster safe. Its keys carry no `{runId}` hash tag
and its Lua scripts touch keys of one run across several slots. Use a single
Redis primary (with replicas or Sentinel) instead.

## Redis Data Structures

**Strings** - JSON records:

- `workflow:run:{runId}`
- `workflow:step:{runId}:{stepId}`
- `workflow:event:{runId}:{eventId}`
- `workflow:hook:{hookId}`
- `workflow:run_expired:{runId}` - set once a run's data is deleted

**Sorted Sets** - Indexes for queries. A run's event index is scored by
event slot, the order replay reads it in:

- `workflow:runs:index`
- `workflow:runs:by_name:{workflowName}`
- `workflow:runs:by_status:{status}`
- `workflow:steps:by_run:{runId}`
- `workflow:events:by_run:{runId}`

**Hashes** - Resume claims, one field per `resumeId`:

- `workflow:hook_resumes:{runId}`

**Lists** - Job queue (`jobPrefix` defaults to `workflow_`):

- `{jobPrefix}flows`

**Streams** - Ordered stream chunks (base64-encoded, with an `eof` marker):

- `workflow:stream:{name}`

**Sets** - Stream membership index (powers `listStreamsByRunId`):

- `workflow:streams:by_run:{runId}`

## Local Development

```bash
# Start Redis with Docker
docker run -d -p 6379:6379 redis:7-alpine

# Set environment
export WORKFLOW_REDIS_URL="redis://localhost:6379"
export PORT="3000"

# Run your workflows
```

## When to Choose This Package

**Use world-redis when:**

- You need a simple, single-dependency solution
- Development or small-scale production
- Redis persistence (AOF/RDB) meets your durability needs
- Basic queue functionality is sufficient

**Consider alternatives when:**

- You need advanced queue features (priorities, delays, retries) -> use @fantasticfour/world-redis-bullmq
- You need SQL queryability -> use @fantasticfour/world-postgres-redis
- You're on serverless platforms -> use @fantasticfour/world-upstash

## License

Apache License
