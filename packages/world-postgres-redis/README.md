# @fantasticfour/world-postgres-redis

Hybrid workflow backend combining PostgreSQL for durable storage with Redis Lists for queue management. Provides SQL queryability and maximum durability while maintaining performant job processing.

## Why Use This Package

- **SQL Queryability**: Query workflow runs, steps, and events with SQL
- **Maximum Durability**: PostgreSQL ACID guarantees for workflow state
- **Relational Data**: Join workflows with your application tables
- **Audit & Compliance**: SQL-based reporting and audit trails
- **Hybrid Performance**: Postgres durability + Redis queue speed

Best for applications that need SQL access to workflow data, strong consistency guarantees, or integration with existing PostgreSQL databases.

## Installation

```bash
pnpm add @fantasticfour/world-postgres-redis
```

## Prerequisites

- **PostgreSQL**: 13+ required
- **Redis**: 6+ required

## Supported PostgreSQL Providers

This package works with any PostgreSQL 15+ database (CI runs 19):

### Neon (Serverless PostgreSQL)

```bash
export WORKFLOW_POSTGRES_URL="postgresql://user:pass@ep-xxx.neon.tech/dbname"
```

- **Best for**: Cost optimization, variable traffic, branching workflows
- **Benefits**: Scales to zero, instant provisioning, database branches
- **Pricing**: Free tier available, $0.16/compute hour when active

### Supabase (PostgreSQL + Auth)

```bash
export WORKFLOW_POSTGRES_URL="postgresql://postgres:pass@db.xxx.supabase.co:5432/postgres"
```

- **Best for**: Apps needing auth + workflows, realtime features
- **Benefits**: Built-in authentication, storage, edge functions
- **Pricing**: Free tier available, $25/month pro tier

### AWS RDS (Managed PostgreSQL)

```bash
export WORKFLOW_POSTGRES_URL="postgresql://user:pass@xxx.rds.amazonaws.com:5432/dbname"
```

- **Best for**: Enterprise deployments, compliance requirements
- **Benefits**: High availability, automated backups, VPC isolation
- **Pricing**: Starts at ~$15/month for small instances

### Railway (Developer-Friendly PostgreSQL)

```bash
export WORKFLOW_POSTGRES_URL="postgresql://user:pass@xxx.railway.app:5432/dbname"
```

- **Best for**: Quick prototyping, developer convenience
- **Benefits**: One-click deploy, automatic migrations, fair pricing
- **Pricing**: $5/month for 8GB storage

### Self-Hosted PostgreSQL

```bash
export WORKFLOW_POSTGRES_URL="postgresql://user:pass@your-host:5432/dbname"
```

- **Best for**: Complete control, on-premises requirements
- **Benefits**: Full control, no vendor lock-in, cost predictability

## Usage

### Environment Variables

```bash
# Required
export WORKFLOW_POSTGRES_URL="postgresql://user:password@localhost:5432/workflows"
export WORKFLOW_REDIS_URL="redis://localhost:6379"  # or REDIS_URL

# Optional
export WORKFLOW_POSTGRES_JOB_PREFIX="workflow_"         # Default: 'workflow_'
export WORKFLOW_POSTGRES_WORKER_CONCURRENCY="10"       # Default: 10
```

### Programmatic Usage

```typescript
import { createWorld } from '@fantasticfour/world-postgres-redis';

const world = createWorld({
  connectionString: 'postgresql://user:password@localhost:5432/workflows',
  redis: 'redis://localhost:6379',
  // or use RedisOptions object:
  // redis: { host: 'localhost', port: 6379, password: 'secret' },

  // Optional
  jobPrefix: 'workflow_',
  queueConcurrency: 10,
});

await world.start();
```

## Database Setup

### Running Migrations

The package includes a CLI tool to set up the database schema:

```bash
# Run migrations
pnpm --filter @fantasticfour/world-postgres-redis db:push

# Or with environment variables
WORKFLOW_POSTGRES_URL="postgresql://..." pnpm db:push
```

### Database Schema

The migrations create the following tables:

- `workflow_runs` - Workflow execution records
- `workflow_steps` - Individual step executions
- `workflow_events` - Event history
- `workflow_hooks` - Lifecycle hooks

Primary keys are lexicographically ordered: ULID run ids, and fixed-width slot ids for events (`evnt_` + zero-padded position), so string order equals log position. Tables include timestamps and indexes for efficient querying.

## Architecture

- **Storage**: PostgreSQL with Drizzle ORM
- **Queue**: Redis Lists (LPUSH/BRPOP pattern)
- **Streaming**: Redis Pub/Sub
- **Migrations**: Drizzle Kit for schema management
- **IDs**: slot-numbered event ids (`evnt_` + zero-padded position); ULID run ids

## Configuration Options

| Option                | Type                     | Default                  | Description                                                                                     |
| --------------------- | ------------------------ | ------------------------ | ----------------------------------------------------------------------------------------------- |
| `connectionString`    | `string`                 | Required                 | PostgreSQL connection URL                                                                       |
| `redis`               | `string \| RedisOptions` | `redis://localhost:6379` | Redis connection URL or ioredis options                                                         |
| `jobPrefix`           | `string`                 | `workflow_`              | Prefix for Redis job queue keys                                                                 |
| `queueConcurrency`    | `number`                 | `10`                     | Number of concurrent queue workers                                                              |
| `httpTimeoutMs`       | `number`                 | `300000`                 | Abort timeout for each job dispatch                                                             |
| `visibilityTimeoutMs` | `number`                 | `httpTimeoutMs + 60000`  | How long a claimed job stays invisible before redelivery; must be an integer >= `httpTimeoutMs` |

## Querying Workflow Data

Query workflows directly with SQL:

```sql
-- Find all failed workflows in the last 24 hours
SELECT * FROM workflow_runs
WHERE status = 'failed'
  AND created_at > NOW() - INTERVAL '24 hours';

-- Get step execution history for a run
SELECT * FROM workflow_steps
WHERE run_id = 'your-run-id'
ORDER BY created_at ASC;

-- Join with your application data
SELECT w.*, u.email
FROM workflow_runs w
JOIN users u ON w.user_id = u.id
WHERE w.status = 'running';
```

## Local Development

```bash
# Start PostgreSQL and Redis with Docker
docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:19-alpine
docker run -d -p 6379:6379 redis:8-alpine

# Set environment
export WORKFLOW_POSTGRES_URL="postgresql://postgres:postgres@localhost:5432/workflows"
export WORKFLOW_REDIS_URL="redis://localhost:6379"

# Run migrations
pnpm db:push

# Run your workflows
```

## When to Choose This Package

**Use world-postgres-redis when:**

- You need SQL queryability for workflow data
- Maximum durability and ACID guarantees required
- Integration with existing PostgreSQL databases
- Reporting and analytics on workflow execution
- Audit trails and compliance requirements

**Consider alternatives when:**

- Pure in-memory speed is priority -> use @fantasticfour/world-redis
- You need advanced queue features -> use @fantasticfour/world-redis-bullmq
- You're on serverless platforms -> use @fantasticfour/world-upstash
- You're on AWS -> use @fantasticfour/world-dynamodb-sqs

## Performance Considerations

- **Write Latency**: Postgres writes are slower than pure Redis
- **Connection Pooling**: Use connection pooling (pg-pool) for production
- **Indexes**: Schema includes indexes on common query patterns
- **Queue Performance**: Redis Lists provide fast job processing
- **Scaling**: Scale Postgres reads with replicas, Redis with Sentinel/Cluster

## License

Apache License

### Workflow SDK v5 stable

Run `world-postgres-redis-setup` to apply the stable schema migrations before upgrading
the workers. Runs already using slot-numbered events can continue on the shared
queue. Drain active runs with legacy ULID event IDs on their previous release
before switching shared workers to v5.

Migration `0014_hook_resume_dedup` adds nullable resume metadata and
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
