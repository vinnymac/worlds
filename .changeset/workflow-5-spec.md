---
'@fantasticfour/world-azure': major
'@fantasticfour/world-cloudflare': major
'@fantasticfour/world-firestore-tasks': major
'@fantasticfour/world-mysql': major
'@fantasticfour/world-mysql-redis': major
'@fantasticfour/world-nats-jetstream': major
'@fantasticfour/world-postgres-redis': major
'@fantasticfour/world-redis': major
'@fantasticfour/world-redis-bullmq': major
'@fantasticfour/world-upstash': major
---

Migrate every world to the stable Workflow 5 line (workflow 5.9.2,
@workflow/world 5.4.4, @workflow/core 5.9.2).

Breaking changes shared by all worlds:

- Event IDs are slot positions, not ULIDs. Each world allocates the dense,
  1-based slot atomically in its store (Lua EVAL, SQL insert with a composite
  primary key, Firestore transaction, Durable Object transaction, Cosmos
  transactional batch, or NATS KV conditional create) and implements bump and
  report: a stale eventCount is never rejected, the write commits at the next
  free slot and the response carries the skipped events.
- The stateUpdatedAt 412 precondition guard is removed. Bump and report
  supersedes it.
- Streams move to the streams namespace with runId-first arguments.
- The step queue is retired. Steps and waits ride the workflow topic;
  waits are plain delaySeconds continuations.
- specVersion comes from mintedSpecVersion() with the capabilities each world
  declares, and every package exports a createWorld factory. A world that
  declares inBandFence and rateLimits stamps new runs at spec 10, otherwise
  at 8. Setting WORKFLOW_SPEC_VERSION to a version the world cannot honour
  throws at construction instead of downgrading quietly.
- Queue deliveries are authenticated. Worlds declare queueAuthMode
  'loopback' and check the @workflow/utils queue auth key, so every process
  that sends or receives needs the same WORKFLOW_QUEUE_AUTH_KEY.
  world-upstash refuses to start on QStash without signing keys unless
  dangerouslyAcceptUnsignedDeliveries is set. world-cloudflare's private
  Queue consumer uses 'skip'.
- Run retention is enforced. A run finishing with zero retention has its
  user data, stream chunks and snapshots purged with the terminal write, an
  interrupted purge is resumed, and purged events read back as bare records.
- New surface: attr_set events, experimentalSetAttributes, lazy step_started,
  run attributes, errorCode, sinceCursor event deltas, the 'skip-step-inputs'
  resolve mode, status arrays in runs.list, dynamic workflow code, start
  hooks, and delivery metadata on queue handlers.

Opt-in capabilities, declared only where the store converges under fault
injection:

- All ten worlds: hookForceClaim, atomicStartHook, inBandFence (spec 9) and
  rateLimits (spec 10), with streams.createWriteSession, runs.getMany,
  runs.waitForTerminalStatus, queueBatch and experimental_snapshots.
- hookRetention, dynamicWorkflowCode and hookResumeDedup: all ten worlds.
  The SQL worlds add a nullable unique key on (run_id, resume_id) in a new
  migration.
- rateEventsInBatch with events.createBatch: world-mysql, world-mysql-redis,
  world-postgres-redis, world-cloudflare, world-redis, world-redis-bullmq,
  world-upstash, world-azure and world-firestore-tasks. The redis family plans
  a batch in JS and commits it in one script that rechecks every read. Azure
  commits one Cosmos transactional batch per run and refuses a batch over 100
  operations or 2 MiB. Firestore commits one transaction. world-nats-jetstream
  cannot admit a batch at consecutive slots in one atomic step and leaves it
  undeclared; the runtime falls back to single writes, so no feature is lost.
  hook_received is refused inside a batch because a batch item carries no
  resume id to deduplicate on.
- maxConcurrency: the three SQL worlds, world-redis and world-redis-bullmq.
  The rest have no per-run delivery gate that holds across processes.
- events.subscribe: every world except world-upstash, whose REST transport
  has no push channel.
- runs.cancelMany: the SQL, redis family, cloudflare and nats worlds.
  world-azure and world-firestore-tasks leave it out because the runtime's
  bulk path skips the wake a single cancel sends.

world-cloudflare now runs the real runtime in workerd on QuickJS with
precompiled WASM modules. The package ships a Worker example and wrangler
config, moves hook token ownership to a per-token coordinator, and guards
the Queues 128 KiB and 24 hour limits. Hosted deployment is not covered by
the test suite.

Behavior changes worth checking against your callers:

- Deliveries that arrive after a run reaches a terminal status are refused
  rather than appended behind the terminal event, which produced an unreadable
  log. hook_received is refused with RunExpiredError, matching world-local and
  world-postgres. wait_completed is refused with EntityConflictError: it is a
  stricter guard than either reference keeps, and EntityConflictError is the
  only refusal core's wakeUpRun counts as benign, so waking a run that already
  ended still returns a stoppedCount instead of raising an AggregateError.
- On runs at spec 9 or later, a valid in-band wait_completed that arrives
  after the run ended is accepted and appended, as the contract requires.
  Duplicates, stale fences and out-of-band completions are still refused.
  Runs at spec 8 or lower keep the refusal described above.
- hook_disposed is deliberately not fenced. The runtime issues it after a
  terminal transition by design and the disposal destroys the hook entity
  before the append, so refusing it would leave a torn hook with no journal
  entry. Both references append it on terminal runs too.
- experimentalSetAttributes refuses a run stamped with a newer spec version,
  matching the event path.
- events.create with eventCount 0 now reports the skipped span instead of
  returning no events. Zero is a legitimate empty log snapshot, so callers
  that treated an absent events field as "nothing skipped" will now receive
  the span. This deliberately diverges from world-local, whose own guard
  drops the report at zero against the spec contract.
- world-upstash removes the claimTtlSeconds option. The attr_set claim, apply,
  and append are now one atomic script deduplicated by the event log itself,
  so there is no TTL keyed claim left to configure or to expire.
- world-mysql-redis restores the connection pool sizing option its port
  dropped, so queue workers no longer queue behind the driver default.

Performance and capacity, measured rather than estimated:

- world-redis-bullmq now mirrors every event to a capped per-run Redis Stream
  at `events:stream:{runId}`, for external event log consumers. world-redis
  already did this; bullmq did not. Each run gains a stream key holding up
  to 1000 entries, so size Redis for it. The mirror is written inside the
  append script in both worlds, so an append is 13 commands over 2 round
  trips and the mirror is atomic with the event.
- world-upstash is substantially faster. v5 batches an append into a single
  pipelined payload where 4.x made about five separate REST round trips, which
  over HTTP dominates everything else. Measured about 5x fewer round trips and
  roughly double the serial throughput, despite v5 issuing more commands.
- world-redis drops from 3 round trips per append to 2.

Numbers come from an in-process A/B against a single local Redis, alternating
sides per operation with an A/A noise floor. Treat the direction as reliable
and the magnitude as environment specific. Anyone upgrading redis-bullmq on a
write-heavy workload should benchmark their own before and after.

Rollout warning: runs created by 4.x worlds cannot be replayed by 5.x code.
There is no mixed scheme. Drain in-flight runs on the 4.x build before
deploying these versions. Every world now enforces log identity in the
store: a slot id is never written into a ULID era log nor the reverse, and a
violation fails loudly instead of corrupting. Pre-slot runs either continue
on their legacy path (SQL worlds via marker tables; redis family for
continuation event types) or are refused with a descriptive error naming the
run. SQL worlds ship schema migrations (world-mysql 0005 through
0014, world-postgres-redis 0007 through 0014, world-mysql-redis 0008 through
0016), applied in order; world-upstash also
renames the queue wire field from message to payload, so in-flight QStash
messages need the same drain. world-redis-bullmq no longer consumes the old
steps queue: drain it or delete its bull keys before upgrading, or parked
v4 step jobs sit in waiting forever.

Rolling upgrades: a world that mints spec 10 writes runs an older process
cannot replay. Set WORKFLOW_SPEC_VERSION=8 until every process runs this
release, then remove it. Apply each SQL package's schema migrations before
upgrading workers. world-cloudflare deployments must drain KV-only hook
writers before the token coordinator takes over. The redis family worlds do
not support Redis Cluster: their scripts touch keys shared across runs.
