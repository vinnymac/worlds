# @fantasticfour/world-mysql-redis

Hybrid world implementation combining MySQL for durable storage with Redis Lists for high-performance queue management.

## Features

- **Storage**: MySQL with Drizzle ORM + CBOR serialization
- **Queue**: Redis Lists with BRPOPLPUSH (sub-10ms latency)
- **Streaming**: MySQL polling at 100ms intervals
- **Performance**: 100+ jobs/sec with default 10 workers
- **Compatibility**: Works with PlanetScale, AWS RDS, Aiven MySQL, and any Redis provider

## Installation

```bash
pnpm add @fantasticfour/world-mysql-redis
```

## Quick Start

### 1. Set up environment variables

```bash
WORKFLOW_MYSQL_URL="mysql://user:pass@host:3306/database"
WORKFLOW_REDIS_URL="redis://localhost:6379"
```

### 2. Initialize database schema

```bash
pnpm world-mysql-redis-setup
```

Or programmatically:

```typescript
import { sql } from '@fantasticfour/world-mysql-redis/cli';
await sql(); // Runs migrations
```

### 3. Create and use the world

```typescript
import { createWorld } from '@fantasticfour/world-mysql-redis';

const world = createWorld({
  databaseUrl: process.env.WORKFLOW_MYSQL_URL,
  redis: process.env.WORKFLOW_REDIS_URL,
  queueConcurrency: 10, // Number of workers per queue
  jobPrefix: 'workflow_', // Redis key prefix
});

await world.start();
```

## Configuration

```typescript
interface MysqlRedisWorldConfig {
  databaseUrl: string; // MySQL connection string
  redis: string | RedisOptions; // Redis connection string or options
  jobPrefix?: string; // Redis key prefix (default: 'workflow_')
  queueConcurrency?: number; // Workers per queue (default: 10)
  deploymentId?: string; // Optional deployment tracking ID
  httpTimeoutMs?: number; // Per-job dispatch timeout (default: 300_000)
  visibilityTimeoutMs?: number; // Lease before an in-flight item is requeued (default: httpTimeoutMs + 30_000); must be an integer >= httpTimeoutMs, else a RangeError is thrown at startup
}
```

## Performance Characteristics

- **Queue Latency**: <10ms p95 (Redis BRPOPLPUSH)
- **Throughput**: 100+ jobs/sec with 10 workers
- **Storage**: MySQL provider-dependent (20-200ms)
- **Streaming**: 100ms polling interval

## Use Cases

- Cost-effective alternative to PostgreSQL + Redis
- Existing MySQL infrastructure with need for fast queueing
- Multi-region deployments with MySQL read replicas
- Teams already comfortable with MySQL

## Migration from Other Worlds

### From world-postgres-redis

Replace PostgreSQL with MySQL - the queue layer is identical (Redis Lists).

### From world-upstash

Replace QStash HTTP queue with Redis Lists for 10-20x lower latency.

## Database Schema

The world creates the following tables:

- `workflow.workflow_runs` - Workflow execution state
- `workflow.workflow_events` - Event sourcing
- `workflow.workflow_event_slots` - Marker for slot-numbered (v5) runs
- `workflow.workflow_steps` - Step execution tracking
- `workflow.workflow_hooks` - Webhook/callback management
- `workflow.workflow_waits` - Wait entities
- `workflow.workflow_stream_chunks` - Streaming data

All tables use CBOR serialization for efficient binary storage with JSON fallback for compatibility.

## Requirements

- MySQL 8.4 LTS or newer (CI runs 9.7 LTS). The schema migrations need
  functional indexes and window functions (8.0.13+), but 8.0 is end of life.
- Redis 3.2+
- Node.js 24+

MySQL 8.4+ authenticates with `caching_sha2_password` by default, and mysql2
3.26+ will not fetch the server's RSA key over plain TCP. Connect over TLS
(`?ssl={"rejectUnauthorized":true}`), or append `?allowPublicKeyRetrieval=true`
to the URL only on a trusted network such as localhost.

## License

Apache-2.0

### Workflow SDK v5 stable

Run `world-mysql-redis-setup` to apply the stable schema migrations before upgrading
the workers. Runs already using slot-numbered events can continue on the shared
queue. Drain active runs with legacy ULID event IDs on their previous release
before switching shared workers to v5.

Migration `0016_hook_resume_dedup` adds nullable resume metadata and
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
Reservations on a key are shared by workers using the same SQL store and job prefix.
Orchestrator deliveries use a per-run queue lease. Event feeds tail committed
slots. Stream write sessions persist each group before advancing, and QuickJS
snapshots store the bytes with their metadata.
