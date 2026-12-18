'use strict';

// Reproducible CPU-side benchmark for the exact V2 route optimizer used by real scans.
// It deliberately avoids an RPC and therefore does not represent full Electron or network latency.
const { findBestPlan } = require('../src/amm');

const sizes = (process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n >= 2));
const poolCounts = sizes.length ? sizes : [8, 16, 24, 40];
const runs = Number(process.env.BENCH_RUNS || 5);
const maxAmount = 1_000_000n;

function makePools(count) {
  return Array.from({ length: count }, (_, i) => ({
    name: `pool-${i}`,
    feeBps: 30,
    reserveX: 10_000_000n + BigInt(i * 12_345),
    reserveY: 9_000_000n + BigInt(i * 23_456),
  }));
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

for (const count of poolCounts) {
  const pools = makePools(count);
  findBestPlan({ pools, direction: 'X', premiumBps: 5, maxAmount }); // warm-up
  const elapsed = [];
  const cpu = [];
  const heapDelta = [];
  let evaluated = 0;
  let opportunities = 0;
  for (let i = 0; i < runs; i += 1) {
    const heapBefore = process.memoryUsage().heapUsed;
    const cpuBefore = process.cpuUsage();
    const start = process.hrtime.bigint();
    const result = findBestPlan({ pools, direction: 'X', premiumBps: 5, maxAmount });
    elapsed.push(Number(process.hrtime.bigint() - start) / 1e6);
    const used = process.cpuUsage(cpuBefore);
    cpu.push((used.user + used.system) / 1000);
    heapDelta.push(process.memoryUsage().heapUsed - heapBefore);
    evaluated = result.evaluated;
    opportunities = Number(Boolean(result.plan));
  }
  console.log(JSON.stringify({
    poolCount: count,
    routeEvaluations: evaluated,
    opportunities: `${opportunities}/${runs}`,
    runs,
    medianDurationMs: Number(median(elapsed).toFixed(2)),
    medianCpuMs: Number(median(cpu).toFixed(2)),
    medianHeapDeltaBytes: median(heapDelta),
    rssBytes: process.memoryUsage().rss,
    rpcRequests: 0,
    scope: 'V2 optimizer only; synthetic pools; excludes Electron, RPC, rendering and full scan I/O',
  }));
}
