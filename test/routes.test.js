'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createGraph, addPairPools, findCycles, findBestCycle, cycleRouteLabel } = require('../src/routes');

const T = (symbol, decimals) => ({ symbol, address: `0x${symbol.toLowerCase().padEnd(40, '0')}`, decimals });

const WETH = T('WETH', 18);
const USDC = T('USDC', 6);
const CBBTC = T('CBBTC', 8);

const PAIR_WETH_USDC = { base: WETH, quote: USDC };
const PAIR_USDC_CBBTC = { base: USDC, quote: CBBTC };
const PAIR_WETH_CBBTC = { base: WETH, quote: CBBTC };

function v2Pool(name, dexId, reserveX, reserveY, liquidityUsd) {
  return { name, dexId, version: 2, feeBps: 30, router: `0x${dexId.padEnd(40, 'r')}`, reserveX, reserveY, liquidityUsd, pair: `0x${dexId.padEnd(40, 'p')}` };
}

/** A triangle whose spot rates multiply to exactly 1, so fees can never be covered. */
function alignedGraph() {
  const graph = createGraph();
  addPairPools(graph, PAIR_WETH_USDC, [v2Pool('Uni V2', 'uni', 1000n * 10n ** 18n, 3_000_000n * 10n ** 6n, 6_000_000)]);
  addPairPools(graph, PAIR_USDC_CBBTC, [v2Pool('Sushi', 'sushi', 300_000_000n * 10n ** 6n, 3000n * 10n ** 8n, 6_000_000)]);
  addPairPools(graph, PAIR_WETH_CBBTC, [v2Pool('Quick', 'quick', 100_000n * 10n ** 18n, 3000n * 10n ** 8n, 6_000_000)]);
  return graph;
}

/**
 * The same three pools with cbBTC mispriced: 1 cbBTC costs 90,000 USDC but is worth 32 WETH
 * while WETH is 3,000 USDC, so WETH -> USDC -> CBBTC -> WETH multiplies out to 1.0667 before fees.
 */
function dislocatedGraph() {
  const graph = createGraph();
  addPairPools(graph, PAIR_WETH_USDC, [v2Pool('Uni V2', 'uni', 1000n * 10n ** 18n, 3_000_000n * 10n ** 6n, 6_000_000)]);
  addPairPools(graph, PAIR_USDC_CBBTC, [v2Pool('Sushi', 'sushi', 90_000_000n * 10n ** 6n, 1000n * 10n ** 8n, 6_000_000)]);
  addPairPools(graph, PAIR_WETH_CBBTC, [v2Pool('Quick', 'quick', 32_000n * 10n ** 18n, 1000n * 10n ** 8n, 6_000_000)]);
  return graph;
}

test('addPairPools orients both directions and skips pools that cannot be swapped', () => {
  const graph = createGraph();
  addPairPools(graph, PAIR_WETH_USDC, [
    v2Pool('Good', 'good', 1000n * 10n ** 18n, 3_000_000n * 10n ** 6n, 1),
    v2Pool('Empty', 'empty', 0n, 0n, 99),
    { name: 'V3 no quoter', dexId: 'v3', version: 3, feeBps: 5, router: '0x1', liquidityUsd: 99 },
  ]);
  const forward = graph.edges.get('WETH').filter((e) => e.dexId === 'good');
  const reverse = graph.edges.get('USDC').filter((e) => e.dexId === 'good');
  assert.equal(forward.length, 1);
  assert.equal(reverse.length, 1);
  assert.equal(forward[0].reserveIn, 1000n * 10n ** 18n);
  assert.equal(reverse[0].reserveIn, 3_000_000n * 10n ** 6n);
  assert.equal(forward[0].tokenInAddress, WETH.address);
  assert.equal(reverse[0].tokenOutAddress, WETH.address);
  // The empty V2 pool and the quoter-less V3 pool contribute nothing.
  assert.deepEqual(graph.edges.get('WETH').map((e) => e.dexId), ['good']);
});

test('findCycles returns simple closed paths of the requested length and caps the count', () => {
  const graph = dislocatedGraph();
  const triangles = findCycles(graph, 'WETH', { minHops: 3, maxHops: 3 });
  assert.ok(triangles.length >= 2, `expected at least two triangles, got ${triangles.length}`);
  for (const path of triangles) {
    assert.equal(path[0], 'WETH');
    assert.equal(path[path.length - 1], 'WETH');
    assert.equal(path.length, 4, 'a 3-hop cycle is four symbols with the start repeated at the end');
    assert.equal(new Set(path.slice(0, -1)).size, path.length - 1, 'no token may be visited twice');
  }
  assert.deepEqual(findCycles(graph, 'WETH', { minHops: 4, maxHops: 4 }).every((p) => p.length === 5), true);
  assert.equal(findCycles(graph, 'WETH', { minHops: 3, maxHops: 3, maxCycles: 1 }).length, 1);
  // An isolated token cannot form a cycle.
  const lonely = createGraph();
  addPairPools(lonely, PAIR_WETH_USDC, [v2Pool('Good', 'good', 1000n, 3_000_000n, 1)]);
  assert.deepEqual(findCycles(lonely, 'WETH', { minHops: 3, maxHops: 4 }), []);
});

test('findBestCycle finds no plan when the aligned rates cannot beat flash plus DEX fees', async () => {
  const found = await findBestCycle({
    graph: alignedGraph(),
    borrowSymbol: 'WETH',
    premiumBps: 5,
    maxAmount: 100n * 10n ** 18n,
  });
  assert.equal(found.plan, null);
  assert.ok(found.cycles > 0, 'the cycles exist; they are simply not profitable');
  assert.equal(found.evaluated, 0, 'the spot gate must reject them before the optimiser runs');
});

test('findBestCycle sizes a profitable triangle and reports the full route', async () => {
  const found = await findBestCycle({
    graph: dislocatedGraph(),
    borrowSymbol: 'WETH',
    premiumBps: 5,
    maxAmount: 100n * 10n ** 18n,
  });
  const plan = found.plan;
  assert.ok(plan, 'the dislocated triangle must produce a plan');
  assert.equal(plan.cycle, true);
  assert.equal(plan.hops, 3);
  assert.equal(plan.path.length, 4);
  assert.equal(plan.path[0], 'WETH');
  assert.equal(plan.path[3], 'WETH');
  assert.equal(plan.legs.length, 3);
  assert.equal(plan.leg1, plan.legs[0]);
  assert.equal(plan.leg2, plan.legs[2]);
  assert.equal(plan.borrowSymbol, 'WETH');
  assert.ok(plan.netProfit > 0n, 'the plan must be profitable before gas');
  assert.ok(plan.out2 > plan.amountIn, 'the final hop must return more than was borrowed');
  assert.equal(plan.out1, plan.outs[0], 'legacy out1 mirrors the first hop');
  assert.equal(plan.out2, plan.outs[2], 'legacy out2 mirrors the last hop');
  // The size is capped by the borrowed-asset hop only: 4x the WETH/USDC input reserve.
  assert.ok(plan.amountIn <= 1000n * 10n ** 18n * 4n, 'cap must come from the first leg reserve');
  assert.ok(plan.amountIn <= 100n * 10n ** 18n, 'cap must also respect the flash-loan capacity');
  // Chain continuity: each leg's output token is the next leg's input token.
  for (let i = 0; i + 1 < plan.legs.length; i += 1) {
    assert.equal(plan.legs[i].tokenOut, plan.legs[i + 1].tokenIn);
  }
  assert.equal(cycleRouteLabel(plan.legs), 'Uni V2 -> Sushi -> Quick');
});

test('findBestCycle honours an explicit route and rejects one that is not closed', async () => {
  const graph = dislocatedGraph();
  const forced = await findBestCycle({
    graph,
    borrowSymbol: 'WETH',
    premiumBps: 5,
    maxAmount: 100n * 10n ** 18n,
    path: ['WETH', 'USDC', 'CBBTC', 'WETH'],
  });
  assert.ok(forced.plan, 'the profitable triangle must be found when it is the only candidate');
  assert.deepEqual(forced.plan.path, ['WETH', 'USDC', 'CBBTC', 'WETH']);
  assert.equal(forced.cycles, 1, 'a forced path searches exactly one cycle');

  // Forcing the reversed (unprofitable) triangle must not fall back to another route.
  const reversed = await findBestCycle({
    graph,
    borrowSymbol: 'WETH',
    premiumBps: 5,
    maxAmount: 100n * 10n ** 18n,
    path: ['WETH', 'CBBTC', 'USDC', 'WETH'],
  });
  assert.equal(reversed.plan, null, 'a forced route is never silently replaced');

  await assert.rejects(
    () =>
      findBestCycle({
        graph,
        borrowSymbol: 'WETH',
        premiumBps: 5,
        maxAmount: 100n * 10n ** 18n,
        path: ['USDC', 'WETH', 'USDC'],
      }),
    /must start and end on the borrowed asset WETH/
  );
  await assert.rejects(() => findBestCycle({ borrowSymbol: 'WETH', maxAmount: 1n }), /needs a token graph/);
  await assert.rejects(() => findBestCycle({ graph, maxAmount: 1n }), /needs a borrowSymbol/);
});

test('findBestCycle returns an empty result for a zero capacity or an unknown borrow token', async () => {
  const noCapacity = await findBestCycle({ graph: dislocatedGraph(), borrowSymbol: 'WETH', premiumBps: 5, maxAmount: 0n });
  assert.equal(noCapacity.plan, null);
  assert.equal(noCapacity.evaluated, 0);

  const unknown = await findBestCycle({ graph: dislocatedGraph(), borrowSymbol: 'DOGE', premiumBps: 5, maxAmount: 10n ** 18n });
  assert.equal(unknown.plan, null);
  assert.equal(unknown.cycles, 0);
});
