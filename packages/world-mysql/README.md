# @fantasticfour/world-mysql

Pure MySQL world implementation with zero external dependencies. Uses MySQL 8.4+ for storage, queueing, and streaming.

## Features

- **Storage**: MySQL with Drizzle ORM + CBOR serialization
- **Queue**: MySQL tables with `FOR UPDATE SKIP LOCKED` row-level locking
- **Streaming**: MySQL polling at 100ms intervals
- **Performance**: 50+ jobs/sec with default 10 workers
- **Zero Dependencies**: No Redis, no QStash - just MySQL

## Installation

```bash
pnpm add @fantasticfour/world-mysql
```

## Quick Start

### 1. Set up environment variable

```bash
DATABASE_URL="mysql://user:pass@host:3306/database"
```

### 2. Initialize database schema

```bash
pnpm world-mysql-setup
```

Or programmatically:

```typescript
import { setupDatabase } from '@fantasticfour/world-mysql/cli';
await setupDatabase(); // Runs migrations
```

### 3. Create and use the world

```typescript
import { createWorld } from '@fantasticfour/world-mysql';

const world = createWorld({
  databaseUrl: process.env.DATABASE_URL,
  queueConcurrency: 10, // Number of workers per queue
  pollInterval: 100, // Queue polling interval (ms)
  maxRetryAttempts: 3, // Max job retries
});

await world.start();
```

## Configuration

```typescript
interface MysqlWorldConfig {
  databaseUrl: string; // MySQL connection string
  deploymentId?: string; // Optional deployment tracking ID
  queueConcurrency?: number; // Workers per queue (default: 10)
  pollInterval?: number; // Queue poll interval in ms (default: 100)
  maxRetryAttempts?: number; // Max retries (default: 3)
}
```

## Performance Characteristics

- **Queue Latency**: <200ms p95 (polling-based)
- **Throughput**: 50+ jobs/sec with 10 workers
- **Storage**: MySQL provider-dependent (20-200ms)
- **Streaming**: 100ms polling interval

## Key Innovation

Uses `SELECT ... FOR UPDATE SKIP LOCKED` for concurrent job queue processing:

```sql
SELECT * FROM workflow_jobs
WHERE queue_name = ? AND status = 'pending'
ORDER BY id
LIMIT 1
FOR UPDATE SKIP LOCKED;
```

This provides similar semantics to Redis `BRPOPLPUSH` but entirely within MySQL, enabling:

- Atomic job claiming (no race conditions)
- Concurrent workers without blocking
- FIFO job processing
- Built-in MySQL transaction guarantees

## Use Cases

- **Simple Deployments**: Single database, lower operational complexity
- **Cost-Sensitive**: No additional Redis/queue service costs
- **Development/Testing**: Easy local setup with just MySQL
- **Existing MySQL Shops**: Teams already running MySQL
- **PlanetScale Users**: Works great with PlanetScale's MySQL-compatible database

## Database Schema

Creates the following tables:

- `workflow.workflow_runs` - Workflow execution state
- `workflow.workflow_events` - Event sourcing
- `workflow.workflow_steps` - Step execution tracking
- `workflow.workflow_hooks` - Webhook/callback management
- `workflow.workflow_stream_chunks` - Streaming data
- `workflow.workflow_jobs` - **Job queue**
- `workflow.workflow_job_idempotency` - **Idempotency tracking**

## Requirements

**Critical**: MySQL 8.4 LTS or newer is supported, and CI runs 9.7 LTS. The
technical floor is 8.0.13 (`SKIP LOCKED` from 8.0.1, plus functional index key
parts and window functions from 8.0.13, used by the
`workflow_events_entity_creation_unique` migration), but 8.0 is end of life.
All tables pin `ROW_FORMAT=DYNAMIC`, so a server configured with
`innodb_default_row_format=compact` works out of the box.

MySQL 8.4+ authenticates with `caching_sha2_password` by default, and mysql2
3.26+ will not fetch the server's RSA key over plain TCP. Connect over TLS
(`?ssl={"rejectUnauthorized":true}`), or append `?allowPublicKeyRetrieval=true`
to the URL only on a trusted network such as localhost.

Compatible providers:

- MySQL 8.4+
- PlanetScale
- AWS RDS for MySQL 8.4+
- Aiven MySQL
- Google Cloud SQL for MySQL
- Azure Database for MySQL

## Migration from Other Worlds

### From world-upstash

Replace QStash HTTP queue with pure MySQL queue. Same MySQL schema for storage.

### From world-mysql-redis

Remove Redis dependency - all queue logic moves to MySQL tables.

## Performance Tuning

### Adjust Poll Interval

Lower for lower latency (more database load):

```typescript
createWorld({ pollInterval: 50 }); // 50ms polling = ~20ms avg latency
```

Higher for lower database load:

```typescript
createWorld({ pollInterval: 500 }); // 500ms polling = lower DB queries
```

### Adjust Concurrency

More workers = higher throughput:

```typescript
createWorld({ queueConcurrency: 20 }); // 20 workers per queue
```

### Connection Pooling

The world automatically sets connection pool size to `2 * workers + 5`.

## Error Handling

Jobs automatically retry with exponential backoff:

- Attempt 1: Immediate
- Attempt 2: 2 seconds delay
- Attempt 3: 4 seconds delay
- Attempt 4+: Marked as failed

Configure max attempts:

```typescript
createWorld({ maxRetryAttempts: 5 });
```

## Idempotency

Uses MySQL `ON DUPLICATE KEY UPDATE` for race-condition-safe idempotency:

```typescript
// Same idempotency key = same job (no duplicates)
await world.queue('__wkf_workflow_abc', message, {
  idempotencyKey: 'unique-key-123',
});
```

## License

Apache-2.0

### Workflow SDK v5 stable

Run `world-mysql-setup` to apply the stable schema migrations before upgrading
the workers. Runs already using slot-numbered events can continue on the shared
queue. Drain active runs with legacy ULID event IDs on their previous release
before switching shared workers to v5.

Migration `0013_hook_resume_dedup` adds nullable resume metadata and
enforces uniqueness on `(run_id, resume_id)`. Apply it before deploying this
release. Upgrade every hook producer and queue consumer that can write to the
same run log before relying on deduplication. Existing events need no backfill.

A keyed `hook_received` retry returns the original event even if the hook has
since been disposed or the run has finished. Reusing the key for a different hook
or with a conflicting payload digest returns an entity conflict. The SDK v5
`createBatch` API has no resume key, so batched hook deliveries each append an
event.

The world mints spec 10 by default. Keep `WORKFLOW_SPEC_VERSION=8` until all
workers have upgraded. Once a spec 9 or 10 run exists, every worker that handles it
must support that spec. Run data can be cleared on finish with
`experimental_retention: 0`, or after finish through `runs.deleteDataMany()`.
Run history retains its IDs, statuses, timestamps and attributes. Dynamic
workflow code is stored inline. Cross-process queue deliveries require the
same `WORKFLOW_QUEUE_AUTH_KEY` (a base64url-encoded 32-byte key) on the sender
and application. In a single process, the world generates that key in memory.

Atomic start Hooks are admitted in the same transaction as the run. Both
the direct start and the queue delivery reuse the same decision for a
candidate.

Spec 10 supports experimental rate limits in single writes and event batches.
Reservations on a key are shared by workers using the same SQL store.
Orchestrator deliveries use a per-run queue lease. Event feeds tail committed
slots. Stream write sessions persist each group before advancing, and QuickJS
snapshots store the bytes with their metadata.
