// Generic redis-family world benchmark: run creation (serial + 16-way),
// event appends (serial + 16-way contended on one run), and event list reads.
// The Storage surface driven here is shape-identical on the 4.x and 5.x
// specs, so the same script produces comparable numbers on main and vt/wf-5.
//
// Usage:
//   node bench/world.bench.mjs <world> [dist]
// where <world> is one of: world-redis, world-redis-bullmq, world-upstash
// and [dist] defaults to ../packages/<world>/dist/index.js.
//
// Required env per world:
//   world-redis, world-redis-bullmq:  REDIS_URL
//   world-upstash: UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
//
// Local upstash-compatible endpoint (matches the package test setup):
//   docker network create wfbench
//   docker run -d --name wfbench-redis --network wfbench -p 6390:6379 redis:7-alpine
//   docker run -d --name wfbench-srh --network wfbench -p 8079:80 \
//     -e SRH_MODE=env -e SRH_TOKEN=bench-token \
//     -e SRH_CONNECTION_STRING=redis://wfbench-redis:6379 \
//     ghcr.io/vinnymac/serverless-redis-http:latest
//   UPSTASH_REDIS_REST_URL=http://localhost:8079 UPSTASH_REDIS_REST_TOKEN=bench-token \
//     node bench/world.bench.mjs world-upstash

import { pathToFileURL } from 'node:url';
import path from 'node:path';

const RUNS_SERIAL = 300;
const RUNS_CONCURRENT = 200;
const CONCURRENCY = 16;
const APPENDS_SERIAL = 400;
const APPENDS_CONCURRENT = 200;
const LIST_READS = 100;

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for this world`);
  return value;
}

// Per-world createWorld config. keyPrefix isolates each bench invocation.
const ADAPTERS = {
  'world-redis': (keyPrefix) => ({
    redis: requireEnv('REDIS_URL'),
    keyPrefix,
    queueConcurrency: 1,
  }),
  'world-redis-bullmq': (keyPrefix) => ({
    redis: requireEnv('REDIS_URL'),
    keyPrefix,
    queueConcurrency: 1,
  }),
  // loopback keeps the queue off hosted QStash; storage is what we measure.
  'world-upstash': (keyPrefix) => ({
    redisUrl: requireEnv('UPSTASH_REDIS_REST_URL'),
    redisToken: requireEnv('UPSTASH_REDIS_REST_TOKEN'),
    keyPrefix,
    queueMode: 'loopback',
  }),
};

const worldName = process.argv[2];
const adapter = ADAPTERS[worldName];
if (!adapter) {
  console.error(`Usage: node bench/world.bench.mjs <${Object.keys(ADAPTERS).join('|')}> [dist]`);
  process.exit(1);
}

const distArg =
  process.argv[3] ?? path.resolve(import.meta.dirname, `../packages/${worldName}/dist/index.js`);

const { createWorld } = await import(pathToFileURL(distArg).href);

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function timed(name, total, fn) {
  const latencies = Array.from({ length: total });
  const start = performance.now();
  await fn(latencies);
  const wall = performance.now() - start;
  const sorted = latencies.filter((v) => v !== undefined).sort((a, b) => a - b);
  return {
    name,
    ops: sorted.length,
    wallMs: Math.round(wall),
    opsPerSec: Math.round((sorted.length / wall) * 1000),
    p50Ms: Number(percentile(sorted, 50).toFixed(2)),
    p95Ms: Number(percentile(sorted, 95).toFixed(2)),
    p99Ms: Number(percentile(sorted, 99).toFixed(2)),
  };
}

async function pooled(total, concurrency, work) {
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const i = next++;
        if (i >= total) return;
        await work(i);
      }
    }),
  );
}

const world = createWorld(adapter(`bench:${Date.now()}:`));

const createRun = async () => {
  const result = await world.events.create(null, {
    eventType: 'run_created',
    eventData: { deploymentId: 'bench-deploy', workflowName: 'bench-workflow', input: [1, 2, 3] },
  });
  return result.run;
};

const results = [];

results.push(
  await timed('runs.create serial', RUNS_SERIAL, async (lat) => {
    for (let i = 0; i < RUNS_SERIAL; i++) {
      const t = performance.now();
      await createRun();
      lat[i] = performance.now() - t;
    }
  }),
);

results.push(
  await timed(`runs.create x${CONCURRENCY} concurrent`, RUNS_CONCURRENT, async (lat) => {
    await pooled(RUNS_CONCURRENT, CONCURRENCY, async (i) => {
      const t = performance.now();
      await createRun();
      lat[i] = performance.now() - t;
    });
  }),
);

const serialRun = await createRun();
await world.events.create(serialRun.runId, { eventType: 'run_started' });
results.push(
  await timed('events.create serial one run', APPENDS_SERIAL, async (lat) => {
    for (let i = 0; i < APPENDS_SERIAL; i++) {
      const t = performance.now();
      await world.events.create(serialRun.runId, {
        eventType: 'step_created',
        correlationId: `step-serial-${i}`,
        eventData: { stepName: 'bench-step', input: [i] },
      });
      lat[i] = performance.now() - t;
    }
  }),
);

const contendedRun = await createRun();
await world.events.create(contendedRun.runId, { eventType: 'run_started' });
results.push(
  await timed(
    `events.create x${CONCURRENCY} contended one run`,
    APPENDS_CONCURRENT,
    async (lat) => {
      await pooled(APPENDS_CONCURRENT, CONCURRENCY, async (i) => {
        const t = performance.now();
        await world.events.create(contendedRun.runId, {
          eventType: 'step_created',
          correlationId: `step-contended-${i}`,
          eventData: { stepName: 'bench-step', input: [i] },
        });
        lat[i] = performance.now() - t;
      });
    },
  ),
);

// Note: list takes a single params object on both specs. The explicit limit
// covers the full ~400-event log on both (4.x defaults to a 100-event page).
results.push(
  await timed('events.list 400-event log', LIST_READS, async (lat) => {
    for (let i = 0; i < LIST_READS; i++) {
      const t = performance.now();
      const page = await world.events.list({
        runId: serialRun.runId,
        pagination: { limit: 500 },
      });
      if (page.data.length < APPENDS_SERIAL) {
        throw new Error(
          `events.list returned ${page.data.length} events, expected >= ${APPENDS_SERIAL}`,
        );
      }
      lat[i] = performance.now() - t;
    }
  }),
);

console.log(
  JSON.stringify({ world: worldName, dist: distArg, node: process.version, results }, null, 2),
);
await world.close?.();
process.exit(0);
