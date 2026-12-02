import { test } from 'vitest';

// Out of scope for this suite, deliberately: test/e2e/server.mts is a Node
// process, and `createWorld` in @fantasticfour/world-cloudflare requires the
// workerd bindings WORKFLOW_DB (Durable Object), WORKFLOW_INDEX (KV),
// WORKFLOW_QUEUE (Queues), and WORKFLOW_STREAMS, which only exist inside a
// Worker. Faking them would test the fakes, not the world.
//
// Real workerd coverage lives in
// packages/world-cloudflare/test/real-workers.test.ts
// (@cloudflare/vitest-pool-workers).
test.todo('cloudflare needs a workerd host for the runtime server, not Node');
