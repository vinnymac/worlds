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

Migrate every world to the Workflow 5 spec (@workflow/world 5.0.0-beta.33,
spec version 7).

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
- specVersion is declared from the spec constants and every package exports a
  createWorld factory. world-mysql and world-mysql-redis declare and stamp
  from mintedSpecVersion() so an env pinned world can never stamp a run above
  the version it advertises; the other eight use SPEC_VERSION_CURRENT.
- New surface: attr_set events, experimentalSetAttributes, lazy step_started,
  run attributes, errorCode, and sinceCursor event deltas.

Behavior changes worth checking against your callers:

- Deliveries that arrive after a run reaches a terminal status are refused
  rather than appended behind the terminal event, which produced an unreadable
  log. hook_received is refused with RunExpiredError, matching world-local and
  world-postgres. wait_completed is refused with EntityConflictError: it is a
  stricter guard than either reference keeps, and EntityConflictError is the
  only refusal core's wakeUpRun counts as benign, so waking a run that already
  ended still returns a stoppedCount instead of raising an AggregateError.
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

Rollout warning: runs created by 4.x worlds cannot be replayed by 5.x code.
There is no mixed scheme. Drain in-flight runs on the 4.x build before
deploying these versions. Every world now enforces log identity in the
store: a slot id is never written into a ULID era log nor the reverse, and a
violation fails loudly instead of corrupting. Pre-slot runs either continue
on their legacy path (SQL worlds via marker tables; redis family for
continuation event types) or are refused with a descriptive error naming the
run. SQL worlds ship schema migrations (world-mysql 0005,
world-postgres-redis 0007, world-mysql-redis 0008); world-upstash also
renames the queue wire field from message to payload, so in-flight QStash
messages need the same drain. world-redis-bullmq no longer consumes the old
steps queue: drain it or delete its bull keys before upgrading, or parked
v4 step jobs sit in waiting forever.
