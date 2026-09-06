// Generic redis-family world A/B benchmark: run creation (serial + 16-way),
// event appends (serial + 16-way contended on one run), and event list reads.
// The Storage surface driven here is shape-identical on the 4.x and 5.x specs,
// so one process can drive a 4.x dist and a 5.x dist side by side.
//
// METHODOLOGY, and why it is not one-dist-per-process.
//
// Comparing two dists by running this file twice and diffing the numbers does
// not work on this workload. Process-level variance here is about 15 percent:
// back-to-back runs of the *same* dist have been measured swinging from 428 to
// 509 ops/s on `events.list`, which is wider than most deltas worth chasing.
// A cross-process comparison therefore cannot resolve anything below roughly
// 15 percent, and a "13 percent regression" read that way is indistinguishable
// from noise. Do not use cross-process deltas below that threshold.
//
// Instead this harness:
//   1. Loads BOTH dists into one process, so both sides share the same CPU
//      state, event loop, GC, and redis server for every measurement.
//   2. Alternates per operation within the serial phases, and alternates which
//      side leads on each round, cancelling warmup and ordering bias.
//   3. Runs an A/A pass (the baseline dist on both sides) to measure the
//      harness's own resolution limit. That A/A spread is the honest noise
//      floor: an A/B delta smaller than it is reported as "not significant",
//      never as a win or a regression.
//
// Usage:
//   node bench/world.bench.mjs <world> <baselineDist> [candidateDist]
// where <world> is one of: world-redis, world-redis-bullmq, world-upstash and
// [candidateDist] defaults to ../packages/<world>/dist/index.js, so pointing
// <baselineDist> at another checkout compares it against the working tree.
//
//   BENCH_ROUNDS=<n>  rounds per pass, default 5 (odd values give a true median)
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
//     node bench/world.bench.mjs world-upstash ../main/packages/world-upstash/dist/index.js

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

// Per-world createWorld config. keyPrefix isolates each side of each round.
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
const baselineDist = process.argv[3];
if (!adapter || !baselineDist) {
  console.error(
    `Usage: node bench/world.bench.mjs <${Object.keys(ADAPTERS).join('|')}> <baselineDist> [candidateDist]`,
  );
  process.exit(1);
}
const candidateDist =
  process.argv[4] ?? path.resolve(import.meta.dirname, `../packages/${worldName}/dist/index.js`);
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 5);
if (!Number.isInteger(ROUNDS) || ROUNDS < 1) {
  throw new Error(`BENCH_ROUNDS must be a positive integer, got ${process.env.BENCH_ROUNDS}`);
}

async function loadFactory(dist) {
  const { createWorld } = await import(pathToFileURL(path.resolve(dist)).href);
  if (typeof createWorld !== 'function') {
    throw new Error(`${dist} does not export createWorld`);
  }
  return createWorld;
}

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

async function pooled(total, concurrency, work) {
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const i = next++;
        if (i >= total) return;
        await work(i);
      }
    }),
  );
}

// `interleaved` phases alternate one operation at a time between the two
// sides. `block` phases measure throughput under 16-way contention, which
// cannot be interleaved per operation, so each side runs as a block and the
// leading side alternates per round instead.
const ALL_PHASES = [
  {
    name: 'runs.create serial',
    ops: RUNS_SERIAL,
    mode: 'interleaved',
    op: (ctx) => ctx.createRun(),
  },
  {
    name: `runs.create x${CONCURRENCY} concurrent`,
    ops: RUNS_CONCURRENT,
    mode: 'block',
    op: (ctx) => ctx.createRun(),
  },
  {
    name: 'events.create serial one run',
    ops: APPENDS_SERIAL,
    mode: 'interleaved',
    async prepare(ctx) {
      ctx.serialRun = await ctx.createRun();
      ctx.serialAppends = 0;
      await ctx.world.events.create(ctx.serialRun.runId, { eventType: 'run_started' });
    },
    async op(ctx, i) {
      await ctx.world.events.create(ctx.serialRun.runId, {
        eventType: 'step_created',
        correlationId: `step-serial-${i}`,
        eventData: { stepName: 'bench-step', input: [i] },
      });
      ctx.serialAppends = i + 1;
    },
  },
  {
    name: `events.create x${CONCURRENCY} contended one run`,
    ops: APPENDS_CONCURRENT,
    mode: 'block',
    async prepare(ctx) {
      ctx.contendedRun = await ctx.createRun();
      await ctx.world.events.create(ctx.contendedRun.runId, { eventType: 'run_started' });
    },
    op: (ctx, i) =>
      ctx.world.events.create(ctx.contendedRun.runId, {
        eventType: 'step_created',
        correlationId: `step-contended-${i}`,
        eventData: { stepName: 'bench-step', input: [i] },
      }),
  },
  {
    // list takes a single params object on both specs. The explicit limit
    // covers the full ~400-event log on both (4.x defaults to a 100-event page).
    name: 'events.list 400-event log',
    ops: LIST_READS,
    mode: 'interleaved',
    op: async (ctx) => {
      const page = await ctx.world.events.list({
        runId: ctx.serialRun.runId,
        pagination: { limit: 500 },
      });
      // Asserts against what the append phase actually wrote, so the check
      // still holds on the reduced-scale warmup round.
      if (page.data.length < ctx.serialAppends) {
        throw new Error(
          `events.list returned ${page.data.length} events, expected >= ${ctx.serialAppends}`,
        );
      }
    },
  },
];

// BENCH_PHASES filters phases by substring, so a suspect subset can be run at
// a high round count without paying for phases already resolved.
const phaseFilter = process.env.BENCH_PHASES?.split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PHASES = phaseFilter
  ? ALL_PHASES.filter((p) => phaseFilter.some((f) => p.name.includes(f)))
  : ALL_PHASES;
if (PHASES.length === 0) {
  throw new Error(
    `BENCH_PHASES matched no phase. Available: ${ALL_PHASES.map((p) => p.name).join(' | ')}`,
  );
}
// The list phase reads the log the serial append phase writes, so it cannot be
// selected without it.
const needsAppends = PHASES.some((p) => p.name.includes('events.list'));
if (needsAppends && !PHASES.some((p) => p.name === 'events.create serial one run')) {
  throw new Error('events.list requires "events.create serial one run" in BENCH_PHASES');
}

let sideCounter = 0;
function makeSide(createWorld, tag) {
  const world = createWorld(adapter(`bench:${tag}:${Date.now()}:${sideCounter++}:`));
  const ctx = { world };
  ctx.createRun = async () => {
    const result = await world.events.create(null, {
      eventType: 'run_created',
      eventData: { deploymentId: 'bench-deploy', workflowName: 'bench-workflow', input: [1, 2, 3] },
    });
    return result.run;
  };
  return ctx;
}

function summarize(latencies, wallMs) {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    ops: sorted.length,
    opsPerSec: Math.round((sorted.length / wallMs) * 1000),
    p50Ms: Number(percentile(sorted, 50).toFixed(2)),
    p95Ms: Number(percentile(sorted, 95).toFixed(2)),
  };
}

// One round drives both sides through every phase, in phase order, so the
// event log the list phase reads is the one the append phase just wrote.
async function runRound(createA, createB, aLeads, scale = 1) {
  const ctxA = makeSide(createA, 'a');
  const ctxB = makeSide(createB, 'b');
  const perPhase = {};
  try {
    for (const phase of PHASES) {
      await phase.prepare?.(ctxA);
      await phase.prepare?.(ctxB);

      const phaseOps = Math.max(5, Math.round(phase.ops * scale));
      const latA = [];
      const latB = [];
      let wallA = 0;
      let wallB = 0;

      if (phase.mode === 'interleaved') {
        for (let i = 0; i < phaseOps; i++) {
          const order = aLeads
            ? [
                [ctxA, latA],
                [ctxB, latB],
              ]
            : [
                [ctxB, latB],
                [ctxA, latA],
              ];
          for (const [ctx, lat] of order) {
            const t = performance.now();
            await phase.op(ctx, i);
            lat.push(performance.now() - t);
          }
        }
        // Serial phases: the side's own latency sum is its wall time, which
        // excludes the interleaved partner's work.
        wallA = latA.reduce((a, b) => a + b, 0);
        wallB = latB.reduce((a, b) => a + b, 0);
      } else {
        const order = aLeads ? ['a', 'b'] : ['b', 'a'];
        for (const which of order) {
          const ctx = which === 'a' ? ctxA : ctxB;
          const lat = which === 'a' ? latA : latB;
          const start = performance.now();
          await pooled(phaseOps, CONCURRENCY, async (i) => {
            const t = performance.now();
            await phase.op(ctx, i);
            lat[i] = performance.now() - t;
          });
          const wall = performance.now() - start;
          if (which === 'a') wallA = wall;
          else wallB = wall;
        }
      }

      perPhase[phase.name] = {
        a: summarize(latA, wallA),
        b: summarize(latB, wallB),
      };
    }
  } finally {
    await ctxA.world.close?.();
    await ctxB.world.close?.();
  }
  return perPhase;
}

function summarizePass(rounds) {
  const byPhase = {};
  for (const phase of PHASES) {
    const deltas = rounds.map((round) => {
      const { a, b } = round[phase.name];
      return ((b.opsPerSec - a.opsPerSec) / a.opsPerSec) * 100;
    });
    // Resolution limit: the widest excursion after discarding the single worst
    // round. One scheduler hiccup should not blow the floor out to where
    // nothing is resolvable, so the raw worst is reported separately instead.
    const magnitudes = deltas.map(Math.abs).sort((a, b) => a - b);
    const trimmed = magnitudes.length > 2 ? magnitudes.slice(0, -1) : magnitudes;
    byPhase[phase.name] = {
      deltas: deltas.map((d) => Number(d.toFixed(1))),
      medianDeltaPct: Number(median(deltas).toFixed(1)),
      spreadPct: Number(Math.max(...trimmed).toFixed(1)),
      worstPct: Number(Math.max(...magnitudes).toFixed(1)),
      aOpsPerSec: Math.round(median(rounds.map((x) => x[phase.name].a.opsPerSec))),
      bOpsPerSec: Math.round(median(rounds.map((x) => x[phase.name].b.opsPerSec))),
      aP95Ms: Number(median(rounds.map((x) => x[phase.name].a.p95Ms)).toFixed(2)),
      bP95Ms: Number(median(rounds.map((x) => x[phase.name].b.p95Ms)).toFixed(2)),
    };
  }
  return byPhase;
}

const baselineFactory = await loadFactory(baselineDist);
const candidateFactory = await loadFactory(candidateDist);

// A discarded reduced-scale round first. Without it the first measured round
// pays JIT and connection warmup, which lands entirely on whichever side leads
// and inflates the noise floor past the point of being useful.
await runRound(baselineFactory, candidateFactory, true, 0.15);

// The A/A pass puts the same dist on both sides, so every non-zero delta it
// produces is pure noise, and that spread is what the A/B result has to beat
// to mean anything. The two passes are interleaved round by round rather than
// run back to back, so a shift in machine load moves the floor and the result
// together instead of biasing one against the other.
const aaRounds = [];
const abRounds = [];
for (let r = 0; r < ROUNDS; r++) {
  const aLeads = r % 2 === 0;
  const aa = () => runRound(baselineFactory, baselineFactory, aLeads);
  const ab = () => runRound(baselineFactory, candidateFactory, aLeads);
  if (aLeads) {
    aaRounds.push(await aa());
    abRounds.push(await ab());
  } else {
    abRounds.push(await ab());
    aaRounds.push(await aa());
  }
}
const aa = summarizePass(aaRounds);
const ab = summarizePass(abRounds);

const pad = (v, n) => String(v).padEnd(n);
console.log(`world:     ${worldName}`);
console.log(`baseline:  ${path.resolve(baselineDist)}`);
console.log(`candidate: ${path.resolve(candidateDist)}`);
console.log(`node:      ${process.version}   rounds/pass: ${ROUNDS}\n`);

const signed = (d) => `${d > 0 ? '+' : ''}${d}`;
const roundsCol = PHASES.reduce(
  (w, phase) => Math.max(w, aa[phase.name].deltas.map(signed).join(' ').length + 2),
  'per-round delta%'.length + 2,
);
console.log('A/A noise floor (same dist both sides, any delta here is noise)');
console.log(`  ${pad('phase', 38)}${pad('per-round delta%', roundsCol)}${pad('floor%', 9)}worst%`);
for (const phase of PHASES) {
  const row = aa[phase.name];
  console.log(
    `  ${pad(phase.name, 38)}${pad(row.deltas.map(signed).join(' '), roundsCol)}${pad(row.spreadPct, 9)}${row.worstPct}`,
  );
}

console.log('\nA/B result (median across rounds; delta is candidate vs baseline)');
console.log(
  `  ${pad('phase', 38)}${pad('base ops/s', 12)}${pad('cand ops/s', 12)}${pad('delta%', 9)}${pad('floor%', 8)}${pad('base p95', 10)}${pad('cand p95', 10)}verdict`,
);
const table = [];
for (const phase of PHASES) {
  const row = ab[phase.name];
  const floor = aa[phase.name].spreadPct;
  const magnitude = Math.abs(row.medianDeltaPct);
  const direction = row.medianDeltaPct > 0 ? 'faster' : 'slower';
  // Inside the floor the harness cannot tell the builds apart at all. Within
  // twice the floor it is a real but marginal signal that flips between runs,
  // so say so rather than report a coin toss as a finding.
  const significant = magnitude > floor * 2;
  const verdict =
    magnitude <= floor
      ? 'not significant'
      : !significant
        ? `borderline (${direction}, at resolution limit)`
        : `${direction} (significant)`;
  console.log(
    `  ${pad(phase.name, 38)}${pad(row.aOpsPerSec, 12)}${pad(row.bOpsPerSec, 12)}${pad(signed(row.medianDeltaPct), 9)}${pad(`±${floor}`, 8)}${pad(row.aP95Ms, 10)}${pad(row.bP95Ms, 10)}${verdict}`,
  );
  table.push({
    phase: phase.name,
    baselineOpsPerSec: row.aOpsPerSec,
    candidateOpsPerSec: row.bOpsPerSec,
    medianDeltaPct: row.medianDeltaPct,
    perRoundDeltasPct: row.deltas,
    noiseFloorPct: floor,
    significant,
    verdict,
  });
}

console.log(
  '\nA delta at or under the floor is unresolvable by this harness, not a win or a regression.',
);
console.log(
  'Raise BENCH_ROUNDS to tighten the floor. Never compare two runs of this file across processes.',
);
console.log(
  `\n${JSON.stringify({ world: worldName, baseline: path.resolve(baselineDist), candidate: path.resolve(candidateDist), node: process.version, rounds: ROUNDS, results: table }, null, 2)}`,
);
process.exit(0);
