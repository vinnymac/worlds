---
'@fantasticfour/world-azure': patch
'@fantasticfour/world-cloudflare': patch
'@fantasticfour/world-firestore-tasks': patch
'@fantasticfour/world-mysql': patch
'@fantasticfour/world-mysql-redis': patch
'@fantasticfour/world-nats-jetstream': patch
'@fantasticfour/world-postgres-redis': patch
'@fantasticfour/world-redis': patch
'@fantasticfour/world-redis-bullmq': patch
'@fantasticfour/world-upstash': patch
---

Update runtime dependencies to their latest releases.

- world-postgres-redis moves to postgres.js 4 (ESM only, server-typed
  parameters). Tested against PostgreSQL 19; PostgreSQL 15+ is supported.
- world-mysql and world-mysql-redis use mysql2 3.26, which will not fetch the
  server's RSA key over plain TCP. MySQL 8.4+ authenticates with
  `caching_sha2_password`, so connect over TLS or append
  `?allowPublicKeyRetrieval=true` on a trusted network. MySQL 8.4 LTS or newer
  is supported; CI runs 9.7 LTS.
- CI also runs Redis 8, NATS 2.15 and the 595.0.0 Google Cloud emulators.
