# @fantasticfour/world-redis-bullmq

Production-grade Redis workflow backend powered by BullMQ. Uses Redis for storage and BullMQ for advanced job queue management with priorities, delays, retries, and observability.

## Why Use This Package

- **Production-Ready**: Battle-tested BullMQ queue system
- **Advanced Queue Features**: Job priorities, delays, retries, rate limiting
- **Observability**: Built-in queue monitoring and metrics via BullMQ
- **Reliable Processing**: Automatic retries and dead letter queues
- **Scalable Workers**: Horizontal scaling with multiple worker processes

Best for production deployments that require robust job processing, queue management, and operational visibility.

## Installation

```bash
pnpm add @fantasticfour/world-redis-bullmq
```

## Usage

### Environment Variables

```bash
# Required
export WORKFLOW_REDIS_URL="redis://localhost:6379"

# Optional
export WORKFLOW_REDIS_KEY_PREFIX="workflow:"      # Default: 'workflow:'
export WORKFLOW_REDIS_JOB_PREFIX="workflow_"      # Default: 'workflow_'
export WORKFLOW_REDIS_WORKER_CONCURRENCY="10"    # Default: 10
```

### Programmatic Usage

```typescript
import { createWorld } from '@fantasticfour/world-redis-bullmq';

const world = createWorld({
  redis: 'redis://localhost:6379',
  // or use RedisOptions object:
  // redis: { host: 'localhost', port: 6379, password: 'secret' },

  keyPrefix: 'workflow:', // optional, for storage keys
  jobPrefix: 'workflow_', // optional, for BullMQ queue names
  queueConcurrency: 10, // optional, worker concurrency
});

await world.start();
```

## Architecture

- **Storage**: Redis Hashes and Sorted Sets (same as world-redis)
- **Queue**: BullMQ with Redis-backed job processing
- **Streaming**: Redis Pub/Sub
- **IDs**: slot-numbered event ids (`evnt_` + zero-padded position); ULID run ids

## BullMQ Features

This package provides advanced queue capabilities through BullMQ:

- **Job Priorities**: Process high-priority workflows first
- **Delayed Jobs**: Schedule workflows for future execution
- **Automatic Retries**: Configurable retry logic with exponential backoff
- **Rate Limiting**: Control job processing rate
- **Job Events**: Monitor job lifecycle (completed, failed, progress)
- **Queue Metrics**: Track throughput, latency, and failure rates
- **Worker Management**: Multiple workers with different concurrency settings

## Configuration Options

| Option             | Type                     | Default                  | Description                                                                                                           |
| ------------------ | ------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `redis`            | `string \| RedisOptions` | `redis://localhost:6379` | Redis connection URL or ioredis options                                                                               |
| `keyPrefix`        | `string`                 | `workflow:`              | Prefix for storage keys                                                                                               |
| `jobPrefix`        | `string`                 | `workflow_`              | Prefix for BullMQ queue names                                                                                         |
| `queueConcurrency` | `number`                 | `10`                     | Number of concurrent queue workers                                                                                    |
| `lockDuration`     | `number`                 | BullMQ's `30000`         | Job lock TTL before another worker takes over (ms). Set to at least 2x the longest event-loop block; max `2147483647` |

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
  lease; the others wait delayed until its release wakes them. Step jobs
  skip the lease.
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
reports a per-run outcome; `queue.queueBatch` adds every valid message in one
BullMQ `addBulk` transaction and reports a malformed entry without failing
the batch.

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
(`queueAuthMode: 'loopback'`). The key is created once per job prefix and
shared through Redis at `{jobPrefix}queue-auth-key`, so every process that
uses the same Redis accepts deliveries from the others. A delivery the app
refuses is retried with backoff without spending a job attempt, and is
dropped after five refusals.

## Redis Cluster

This World is not Redis Cluster safe. Its storage keys carry no `{runId}`
hash tag and its Lua scripts touch keys of one run across several slots.
Use a single Redis primary (with replicas or Sentinel) instead.

## Redis Data Structures

**Storage (same as world-redis):**

- Strings: `workflow:run:{runId}`, `workflow:step:{runId}:{stepId}`,
  `workflow:event:{runId}:{eventId}`, `workflow:run_expired:{runId}`
- Sorted Sets: `workflow:runs:index`, `workflow:runs:by_status:{status}`,
  `workflow:events:by_run:{runId}` (scored by event slot, the order replay
  reads it in)
- Hashes: `workflow:hook_resumes:{runId}` (resume claims, one field per
  `resumeId`)

**BullMQ Queue:**

- `{jobPrefix}flows` - Workflow invocations and step executions
- Plus BullMQ internal structures for job management

## Monitoring

BullMQ provides built-in monitoring capabilities:

```typescript
import { Queue } from 'bullmq';

// Access queue metrics
const flowQueue = new Queue('workflow_flows', {
  connection: { host: 'localhost', port: 6379 },
});

const counts = await flowQueue.getJobCounts();
console.log(counts); // { waiting, active, completed, failed, delayed }
```

Use tools like:

- **Bull Board**: Web UI for monitoring BullMQ queues
- **BullMQ Metrics**: Prometheus metrics exporter
- **Redis Commander**: View queue data structures

## Local Development

```bash
# Start Redis with Docker
docker run -d -p 6379:6379 redis:7-alpine

# Set environment
export WORKFLOW_REDIS_URL="redis://localhost:6379"

# Run your workflows
```

## When to Choose This Package

**Use world-redis-bullmq when:**

- Production deployments requiring reliability
- You need job priorities, delays, or retries
- Observability and monitoring are important
- Multiple worker processes for horizontal scaling
- Advanced queue features justify the complexity

**Consider alternatives when:**

- You need simplicity over features -> use @fantasticfour/world-redis
- You need SQL queryability -> use @fantasticfour/world-postgres-redis
- You're on serverless platforms -> use @fantasticfour/world-upstash

## Performance Considerations

- **BullMQ Overhead**: Slightly higher Redis memory usage than pure Lists
- **Worker Scaling**: Add more worker processes to increase throughput
- **Redis Configuration**: Use Redis Sentinel or Cluster for high availability
- **Job Retention**: Configure job retention policies to manage memory

## License

Apache License
