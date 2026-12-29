'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('route graph adapter leaves empty and failed scan data empty', async () => {
  const { routeGraphFromScan } = await import('../app/renderer/routes-data.mjs');
  assert.equal(routeGraphFromScan(null), null);
  assert.equal(routeGraphFromScan({ results: [] }), null);
  assert.equal(routeGraphFromScan({ results: [{ failed: true, pools: [], failureReason: 'timeout' }] }), null);
});

test('route graph adapter maps actual pools and never invents liquidity', async () => {
  const { routeGraphFromScan } = await import('../app/renderer/routes-data.mjs');
  const graph = routeGraphFromScan({ results: [
    { pair: 'WETH/USDC', base: 'WETH', quote: 'USDC', flashAsset: 'WETH', flashProviderLabel: 'Aave V3', flashLiquidityHuman: '2.5', statusLabel: 'No edge', plan: null, pools: [
      { dex: 'Uniswap V2', version: 2, feePct: '0.30', priceFormatted: '2,001.2' },
      { dex: 'Uniswap V3', version: 3, feePct: '0.05', priceFormatted: '2,002.1', liquidityUsdRaw: '12345000000000' },
    ] },
  ] });
  assert.equal(graph.pair, 'WETH/USDC');
  assert.equal(graph.status, 'No edge');
  assert.equal(graph.nodes.length, 5);
  assert.equal(graph.edges.length, 5);
  assert.equal(graph.nodes.find((node) => node.label === 'Uniswap V2').liquidity, undefined);
  assert.equal(graph.nodes.find((node) => node.label === 'Uniswap V3').liquidity, 123450);
  assert.equal(graph.nodes.find((node) => node.label === 'Uniswap V2').sub, 'V2 · 0.30%');
  assert.equal(graph.nodes.find((node) => node.label === 'Uniswap V3').sub, 'V3 · 0.05%');
  assert.equal(graph.edges[0].kind, 'flash');
  assert.match(graph.summary, /no executable route plan/);
});

test('route graph adapter marks the selected route path only when the scan supplies a plan', async () => {
  const { routeGraphFromScan } = await import('../app/renderer/routes-data.mjs');
  const graph = routeGraphFromScan({ results: [{
    pair: 'WETH/USDC', base: 'WETH', quote: 'USDC', flashAsset: 'WETH', pools: [
      { dex: 'A', dexId: 'a', version: 2 }, { dex: 'B', dexId: 'b', version: 3 },
    ],
    plan: { firstDex: 'A', secondDex: 'B', firstDexId: 'a', secondDexId: 'b' },
  }] });
  assert.deepEqual(graph.routePath, ['flash', 'base', 'pool-0', 'quote', 'pool-1', 'base', 'flash']);
  assert.match(graph.summary, /route A → B/);
});
