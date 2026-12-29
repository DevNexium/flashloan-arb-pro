'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  SNIPER_DEFAULTS,
  plainAmount,
  safeMessage,
  describeOpportunity,
  SniperEngine,
} = require('../src/sniper');
const { getNetwork } = require('../src/config');

const BASE = getNetwork('base');
const BSC = getNetwork('bsc');
const WAD = 10n ** 18n;

/** Builds a `real.scan` pair row shaped like src/real.js (WETH flash loan on WETH/USDC). */
function pairRow({
  pair = 'WETH/USDC',
  flashAsset = 'WETH',
  otherAsset = 'USDC',
  amountIn = 10n * WAD,
  netProfit = WAD, // 1 WETH before gas
  gasCostAsset = WAD / 5n, // 0.2 WETH gas
  netAfterGasWei = netProfit - gasCostAsset,
  gasNetted = true,
  blockNumber = 123456,
  failed = false,
  withPlan = true,
} = {}) {
  const plan = withPlan
    ? {
        direction: 'X',
        amountIn: amountIn.toString(),
        out1: '0',
        out2: '0',
        premium: (amountIn / 2000n).toString(),
        grossProfit: (netProfit + amountIn / 2000n).toString(),
        netProfit: netProfit.toString(),
        firstDex: 'Uniswap V2',
        firstDexId: 'uniswap-v2',
        firstVersion: 2,
        firstFeeBps: 30,
        secondDex: 'SushiSwap',
        secondDexId: 'sushiswap',
        secondVersion: 2,
        secondFeeBps: 30,
        hops: 2,
        cycle: false,
        path: null,
        routeLabel: 'Uniswap V2 \u2192 SushiSwap',
        outs: ['0', '0'],
        legs: [],
      }
    : null;
  return {
    pair,
    base: pair.split('/')[0],
    quote: pair.split('/')[1],
    blockNumber,
    direction: 'X',
    flashAsset,
    otherAsset,
    pools: [{ dex: 'Uniswap V2' }, { dex: 'SushiSwap' }],
    priceGapPct: 0.42,
    flashProvider: 'aave',
    flashProviderLabel: 'Aave V3',
    plan,
    gasPriceWei: 1_000_000_000n,
    gasNetted,
    gasCostWei: gasCostAsset * 10n,
    gasCostAsset: gasNetted ? gasCostAsset : null,
    gasCostAssetSource: gasNetted ? 'aave-oracle' : null,
    netAfterGasWei: netAfterGasWei === undefined ? null : netAfterGasWei,
    profitableBeforeGas: Boolean(plan && netProfit > 0n),
    profitableAfterGas: Boolean(plan && gasNetted && netAfterGasWei !== null && netAfterGasWei > 0n),
    executable: Boolean(plan && gasNetted && netAfterGasWei !== null && netAfterGasWei > 0n),
    failed,
    ...(failed ? { failureReason: 'RPC timeout' } : {}),
  };
}

function cycleRow({
  path = ['WETH', 'USDC', 'WETH'],
  flashAsset = 'WETH',
  amountIn = 10n * WAD,
  netProfit = 2n * WAD,
  netAfterGasWei = WAD,
  blockNumber = 123456,
} = {}) {
  const base = pairRow({ flashAsset, amountIn, netProfit, netAfterGasWei, blockNumber });
  return {
    ...base,
    cycle: true,
    pair: path.join(' \u2192 '),
    base: path[0],
    quote: path[1],
    path,
    hops: path.length - 1,
    flashAsset,
    otherAsset: path[1],
    priceGapPct: null,
    pools: [{ dex: 'Uniswap V2' }, { dex: 'Uniswap V3' }, { dex: 'SushiSwap' }],
    plan: {
      ...base.plan,
      cycle: true,
      path,
      hops: path.length - 1,
      routeLabel: 'Uniswap V2 \u2192 Uniswap V3 \u2192 SushiSwap',
    },
  };
}

function assertPlainJson(value, label) {
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(value)), `${label} must be JSON-safe`);
  const walk = (v, where) => {
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) return;
    if (Array.isArray(v)) return v.forEach((item, i) => walk(item, `${where}[${i}]`));
    assert.equal(typeof v, 'object', `${where} must be a plain value`);
    for (const [k, item] of Object.entries(v)) walk(item, `${where}.${k}`);
  };
  walk(value, label);
}

// ---------------------------------------------------------------------------------------------
// describeOpportunity / helpers

test('plainAmount strips trailing zeros without thousands separators', () => {
  assert.equal(plainAmount('12500000000000000000', 18), '12.5');
  assert.equal(plainAmount('1000000000000000000', 18), '1');
  assert.equal(plainAmount('1234500', 6), '1.2345');
  assert.equal(plainAmount('0', 18), '0');
});

test('safeMessage masks RPC URLs so API keys never reach status or logs', () => {
  const msg = safeMessage(new Error('could not coalesce error (url=https://base-mainnet.g.alchemy.com/v2/SUPER_SECRET_KEY, code=429)'));
  assert.doesNotMatch(msg, /SUPER_SECRET_KEY/);
  assert.match(msg, /https:\/\/base-mainnet\.g\.alchemy\.com\/\*\*\*/);
});

test('describeOpportunity rejects failed, plan-less, un-netted and non-positive rows', () => {
  assert.equal(describeOpportunity(BASE, pairRow({ failed: true })), null);
  assert.equal(describeOpportunity(BASE, pairRow({ withPlan: false })), null);
  assert.equal(describeOpportunity(BASE, pairRow({ gasNetted: false, netAfterGasWei: null })), null);
  assert.equal(describeOpportunity(BASE, pairRow({ netProfit: WAD / 5n, netAfterGasWei: 0n })), null);
  assert.equal(describeOpportunity(BASE, pairRow({ netProfit: WAD / 5n, netAfterGasWei: -1n })), null);
  assert.equal(describeOpportunity(BASE, null), null);
  // A row that claims profitableAfterGas=false is never emitted even if the raw number looks positive.
  assert.equal(describeOpportunity(BASE, { ...pairRow(), profitableAfterGas: false }), null);
});

test('describeOpportunity returns a JSON-safe positive-after-gas pair opportunity with a stage ticket', () => {
  const row = pairRow({
    amountIn: 12_500_000_000_000_000_000n, // 12.5 WETH
    netProfit: 1_000_000_000_000_000_000n, // 1 WETH before gas
    gasCostAsset: 250_000_000_000_000_000n, // 0.25 WETH gas
  });
  const opp = describeOpportunity(BASE, row, { atMs: Date.UTC(2026, 11, 28, 12, 0, 0) });
  assert.ok(opp);
  assertPlainJson(opp, 'opportunity');
  assert.equal(opp.network, 'base');
  assert.equal(opp.chainId, BASE.chainId);
  assert.equal(opp.pair, 'WETH/USDC');
  assert.equal(opp.cycle, false);
  assert.equal(opp.flashAsset, 'WETH');
  assert.equal(opp.amountInRaw, '12500000000000000000');
  assert.equal(opp.amountInHuman, '12.5');
  assert.equal(opp.netProfitHuman, '1');
  assert.equal(opp.gasCostNativeHuman, '2.5');
  assert.equal(opp.gasCostAssetHuman, '0.25');
  assert.equal(opp.netAfterGasRaw, '750000000000000000');
  assert.equal(opp.netAfterGasHuman, '0.75');
  assert.equal(opp.netAfterGasBps, 600); // 0.75 / 12.5 = 6% = 600 bps
  assert.equal(opp.netAfterGasBpsText, '600.00 bps');
  assert.equal(opp.blockNumber, 123456);
  assert.equal(opp.poolsCount, 2);
  assert.equal(opp.routeLabel, 'Uniswap V2 \u2192 SushiSwap');
  assert.equal(opp.at, '2026-12-28T12:00:00.000Z');
  assert.equal(opp.readOnly, true);
  // Staging uses the pre-gas net profit as a positive floor: half of 1 WETH, subtractable by the ticket.
  assert.deepEqual(opp.stage, {
    network: 'base',
    pair: 'WETH/USDC',
    assetSymbol: 'WETH',
    amountHuman: '12.5',
    minProfitHuman: '0.5',
    minProfitRaw: '500000000000000000',
  });
  // The internal dedupe key groups the same edge direction/venues on the same network.
  assert.match(opp.dedupeKey, /^base\|pair:WETH\/USDC\|X\|WETH\|uniswap-v2\|sushiswap$/);
});

test('describeOpportunity never stages a cycle row (Trade ticket only has configured pairs) but keeps the path', () => {
  const opp = describeOpportunity(BASE, cycleRow({ path: ['WETH', 'USDC', 'CBBTC', 'WETH'], netAfterGasWei: WAD }));
  assert.ok(opp);
  assertPlainJson(opp, 'cycle opportunity');
  assert.equal(opp.cycle, true);
  assert.deepEqual(opp.path, ['WETH', 'USDC', 'CBBTC', 'WETH']);
  assert.equal(opp.hops, 3);
  assert.equal(opp.stage, null);
  assert.equal(opp.poolsCount, 3);
  assert.equal(opp.pair, 'WETH \u2192 USDC \u2192 CBBTC \u2192 WETH');
  assert.match(opp.dedupeKey, /^base\|cycle:WETH>USDC>CBBTC>WETH\|/);
});

test('describeOpportunity computes bps on non-18-decimal borrowed assets (Base USDC, 6 decimals)', () => {
  // Borrow 10,000 USDC (6 decimals), net after gas 25 USDC => 25 bps.
  const row = pairRow({
    pair: 'WETH/USDC',
    flashAsset: 'USDC',
    otherAsset: 'WETH',
    amountIn: 10_000_000000n,
    netProfit: 30_000000n,
    gasCostAsset: 5_000000n,
  });
  const opp = describeOpportunity(BASE, row);
  assert.ok(opp);
  assert.equal(opp.network, 'base');
  assert.equal(opp.flashAsset, 'USDC');
  assert.equal(opp.netAfterGasHuman, '25');
  assert.equal(opp.amountInHuman, '10,000');
  assert.equal(opp.netAfterGasBps, 25);
  assert.equal(opp.stage.amountHuman, '10000');
  assert.equal(opp.stage.minProfitHuman, '15'); // half of the 30 USDC pre-gas net profit
  assert.equal(opp.stage.minProfitRaw, '15000000');
  assert.equal(opp.gasCostAssetHuman, '5');

  // BSC tokens are all 18 decimals (WBNB and USDT alike): net 0.8 WBNB on a 10 WBNB loan = 800 bps.
  const bscOpp = describeOpportunity(
    BSC,
    pairRow({ pair: 'WBNB/USDT', flashAsset: 'WBNB', otherAsset: 'USDT', amountIn: 10n * WAD, netProfit: WAD, gasCostAsset: WAD / 5n })
  );
  assert.ok(bscOpp);
  assert.equal(bscOpp.network, 'bsc');
  assert.equal(bscOpp.netAfterGasHuman, '0.8');
  assert.equal(bscOpp.netAfterGasBps, 800);
  assert.equal(bscOpp.stage.pair, 'WBNB/USDT');
});

test('describeOpportunity reports the configured pair label even when the scan row wrote it reversed', () => {
  const row = pairRow({ pair: 'USDC/WETH', base: 'USDC', quote: 'WETH' });
  const opp = describeOpportunity(BASE, row);
  assert.ok(opp);
  assert.equal(opp.pair, 'WETH/USDC');
  assert.equal(opp.stage.pair, 'WETH/USDC');
  assert.match(opp.dedupeKey, /^base\|pair:WETH\/USDC\|/);
});

// ---------------------------------------------------------------------------------------------
// SniperEngine

function makeEngine(scan, opts = {}) {
  return new SniperEngine({
    networkName: 'base',
    pairs: ['WETH/USDC'],
    scan,
    now: opts.now,
    dedupeWindowMs: 0,
    ...opts,
  });
}

test('SniperEngine rejects bad pairs, assets outside the pairs and malformed thresholds', () => {
  assert.throws(() => new SniperEngine({ networkName: 'base', pairs: ['WETH/NOPE'] }), /Unknown pair|not.*configured|Unknown/i);
  assert.throws(() => new SniperEngine({ networkName: 'base', pairs: ['WETH/USDC'], assetSymbol: 'CBBTC' }), /not part of the selected pairs/);
  assert.throws(() => new SniperEngine({ networkName: 'base', pairs: ['WETH/USDC'], minNetHuman: '-1' }), /minNetHuman/);
  assert.throws(() => new SniperEngine({ networkName: 'base', pairs: ['WETH/USDC'], maxAmountHuman: 'abc' }), /maxAmountHuman/);
  assert.throws(() => new SniperEngine({ networkName: 'base', pairs: ['WETH/USDC'], minLiquidityUsd: '-5' }), /minLiquidityUsd/);
  assert.throws(() => new SniperEngine({ networkName: 'base', pairs: ['WETH/USDC'], minNetBps: -2 }), /minNetBps/);
  // Pair labels are normalised to the canonical base/quote order.
  const engine = new SniperEngine({ networkName: 'base', pairs: 'USDC/WETH', scan: async () => [] });
  assert.deepEqual(engine.pairs, ['WETH/USDC']);
  assert.equal(engine.assetSymbol, null);
});

test('SniperEngine passes scan options, emits only positive-after-gas opportunities and reports a summary', async () => {
  let seen = null;
  const bscRow = pairRow({
    pair: 'WBNB/USDT',
    flashAsset: 'WBNB',
    otherAsset: 'USDT',
    amountIn: 10n * WAD,
    netProfit: WAD,
    gasCostAsset: WAD / 5n,
    blockNumber: 42,
  });
  const bscLoss = pairRow({
    pair: 'WBNB/USDC',
    flashAsset: 'WBNB',
    otherAsset: 'USDC',
    netProfit: WAD / 10n,
    netAfterGasWei: -WAD / 10n,
    blockNumber: 42,
  });
  const engine = makeEngine(async (opts) => {
    seen = opts;
    return [bscRow, bscLoss];
  }, {
    networkName: 'bsc',
    pairs: ['WBNB/USDT', 'WBNB/USDC'],
    assetSymbol: 'WBNB',
    maxAmountHuman: '50',
    minLiquidityUsd: 25000,
    intervalMs: 5000,
    scanTimeoutMs: 45000,
    dedupeWindowMs: 30000,
  });

  const got = [];
  const statuses = [];
  engine.on('opportunity', (o) => got.push(o));
  engine.on('status', (s) => statuses.push(s));

  const result = await engine.runOnce();
  assert.equal(result.ok, true);
  assert.equal(result.cycle, 1);
  assert.equal(result.opportunities.length, 1);
  assert.equal(got.length, 1);
  assert.equal(got[0].pair, 'WBNB/USDT');
  assert.equal(got[0].netAfterGasHuman, '0.8');
  assert.equal(got[0].id, '1-1');
  assert.equal(got[0].repeatCount, 1);
  assertPlainJson(got[0], 'emitted opportunity');

  // Scan call carried the configured options and a cancel probe.
  assert.equal(seen.networkName, 'bsc');
  assert.deepEqual(seen.pairs, ['WBNB/USDT', 'WBNB/USDC']);
  assert.equal(seen.assetSymbol, 'WBNB');
  assert.equal(seen.maxAmountHuman, '50');
  assert.equal(seen.minLiquidityUsd, 25000);
  assert.equal(seen.scanTimeoutMs, 45000);
  assert.equal(seen.silent, true);
  assert.equal(seen.shouldCancel(), false);

  // One status snapshot with the cycle summary.
  assert.equal(statuses.length, 1);
  const st = statuses[0];
  assertPlainJson(st, 'status');
  assert.equal(st.running, false);
  assert.equal(st.cycles, 1);
  assert.equal(st.scansOk, 1);
  assert.equal(st.opportunities, 1);
  assert.equal(st.lastBlock, 42);
  assert.equal(st.feed.length, 1);
  assert.deepEqual(st.lastSummary, {
    pairs: 2,
    failedPairs: 0,
    plans: 2,
    profitableRows: 1,
    eligible: 1,
    emitted: 1,
    skippedDedupe: 0,
    skippedThreshold: 0,
  });
});

test('SniperEngine dedupes the same edge inside the window, re-emits after it and tracks the repeat count', async () => {
  let clock = 1_000_000;
  const engine = makeEngine(async () => [pairRow()], { dedupeWindowMs: 30_000, now: () => clock });
  const got = [];
  engine.on('opportunity', (o) => got.push(o));

  await engine.runOnce();
  assert.equal(got.length, 1);
  assert.equal(got[0].repeatCount, 1);
  assert.equal(got[0].cycleNumber, 1);

  clock += 10_000; // inside the window: same edge is suppressed but its best value is remembered
  let res = await engine.runOnce();
  assert.equal(res.opportunities.length, 0);
  assert.equal(engine.lastSummary.skippedDedupe, 1);
  assert.equal(engine.lastSummary.emitted, 0);
  assert.equal(engine.status().feed.length, 1);

  clock += 25_000; // 35s since last emission: emit again
  res = await engine.runOnce();
  assert.equal(res.opportunities.length, 1);
  assert.equal(got.length, 2);
  assert.equal(got[1].repeatCount, 2);
  assert.equal(got[1].cycleNumber, 3);
  assert.equal(got[1].firstSeenAt, new Date(1_000_000).toISOString());
  assert.equal(got[1].id, '3-2');

  // A different edge (different flash asset) is not suppressed by the first edge's window.
  engine._scanFn = async () => [
    pairRow({ flashAsset: 'USDC', otherAsset: 'WETH', amountIn: 3000_000000n, netProfit: 50_000000n, gasCostAsset: 10_000000n }),
  ];
  clock += 1_000;
  res = await engine.runOnce();
  assert.equal(res.opportunities.length, 1);
  assert.equal(res.opportunities[0].flashAsset, 'USDC');
  assert.equal(engine.status().feed.length, 3, 'feed is newest first and keeps every emitted record');
  assert.equal(engine.status().feed[0].flashAsset, 'USDC');
});

test('SniperEngine applies minNetBps and minNetHuman thresholds', async () => {
  const rows = [
    pairRow({ amountIn: 10n * WAD, netProfit: WAD, gasCostAsset: WAD / 5n }), // 800 bps
  ];
  const engine = makeEngine(async () => rows, { minNetBps: 1000 }); // requires 10%
  let got = 0;
  engine.on('opportunity', () => { got += 1; });
  let res = await engine.runOnce();
  assert.equal(got, 0);
  assert.equal(res.ok, true);
  assert.equal(engine.lastSummary.profitableRows, 1);
  assert.equal(engine.lastSummary.eligible, 0);
  assert.equal(engine.lastSummary.skippedThreshold, 1);

  // 500 bps passes; a 0.9 WETH floor (net is 0.8) fails; a 0.5 WETH floor passes.
  const floor = makeEngine(async () => rows, { minNetBps: 500, minNetHuman: '0.9' });
  got = 0;
  floor.on('opportunity', () => { got += 1; });
  await floor.runOnce();
  assert.equal(got, 0);
  assert.equal(floor.lastSummary.skippedThreshold, 1);

  const pass = makeEngine(async () => rows, { minNetBps: 500, minNetHuman: '0.5' });
  got = 0;
  pass.on('opportunity', () => { got += 1; });
  await pass.runOnce();
  assert.equal(got, 1);
  assert.equal(pass.lastSummary.skippedThreshold, 0);
});

test('SniperEngine caps the feed and only returns maxFeed entries in status', async () => {
  let i = 0;
  const engine = makeEngine(async () => [pairRow({ amountIn: 10n * WAD + BigInt(i) * 10n ** 15n })], {
    dedupeWindowMs: 0,
    maxOpportunities: 3,
    maxFeed: 2,
  });
  engine.on('opportunity', () => { i += 1; });
  for (let n = 0; n < 5; n += 1) await engine.runOnce();
  const st = engine.status();
  assert.equal(st.opportunities, 5);
  assert.equal(st.feed.length, 2);
  assert.equal(engine.feed.length, 3);
  assert.equal(st.feed[0].id, '5-5');
  assert.equal(st.feed[1].id, '4-4');
});

test('SniperEngine treats thrown scans and all-failed rows as failed cycles and trips the circuit breaker', async () => {
  let calls = 0;
  const engine = new SniperEngine({
    networkName: 'base',
    pairs: ['WETH/USDC'],
    dedupeWindowMs: 0,
    maxConsecutiveFailures: 2,
    scan: async () => {
      calls += 1;
      if (calls === 1) throw new Error('request failed (url=https://rpc.example.com/v2/SECRET_KEY)');
      return [{ pair: 'WETH/USDC', failed: true, failureReason: 'Pair scan timed out after 100 ms.' }];
    },
  });
  const failures = [];
  const stopped = [];
  const statuses = [];
  engine.on('failure', (f) => failures.push(f));
  engine.on('stopped', (s) => stopped.push(s));
  engine.on('status', (s) => statuses.push(s));

  // Run like start() does (running=true) so the breaker can trip.
  engine.running = true;
  engine._stopEmitted = false;

  const first = await engine.runOnce();
  assert.equal(first.ok, false);
  assert.equal(engine.consecutiveFailures, 1);
  assert.equal(engine.lastError, 'request failed (url=https://rpc.example.com/***)');
  assert.equal(stopped.length, 0);
  assert.equal(engine.running, true);

  const second = await engine.runOnce();
  assert.equal(second.ok, false);
  assert.equal(engine.consecutiveFailures, 2);
  assert.equal(engine.lastError, 'Pair scan timed out after 100 ms.');
  assert.equal(failures.length, 2);
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].reason, 'circuit-breaker');
  assert.equal(engine.running, false);
  assert.equal(engine.stopReason, 'circuit-breaker');
  assert.equal(statuses.length, 2);
  assert.equal(statuses[1].stopReason, 'circuit-breaker');
  assert.equal(statuses[1].lastSummary.failedPairs, 1);
  // A healthy cycle after failures resets the streak.
  engine.running = true;
  engine._cancelled = false;
  engine._scanFn = async () => [pairRow()];
  const third = await engine.runOnce();
  assert.equal(third.ok, true);
  assert.equal(engine.consecutiveFailures, 0);
  assert.equal(engine.lastError, null);
});

test('SniperEngine counts an empty scan result as a failed cycle and emits no status on success path', async () => {
  const engine = makeEngine(async () => []);
  const failures = [];
  engine.on('failure', (f) => failures.push(f));
  const res = await engine.runOnce();
  assert.equal(res.ok, false);
  assert.equal(failures.length, 1);
  assert.equal(engine.lastError, 'Scan returned no rows.');
  assert.equal(engine.scansFailed, 1);
  assert.equal(engine.scansOk, 0);
});

test('SniperEngine start() runs immediately, stops promptly while sleeping and can restart', async () => {
  let calls = 0;
  const engine = new SniperEngine({
    networkName: 'base',
    pairs: ['WETH/USDC'],
    intervalMs: 60000,
    scan: async () => {
      calls += 1;
      return [pairRow()];
    },
  });
  const stopped = [];
  engine.on('stopped', (s) => stopped.push(s));
  const startedAt = Date.now();
  await engine.start();
  assert.equal(engine.running, true);
  assert.ok(engine.startedAt);
  // Wait for the first (immediate) scan cycle to finish and the loop to enter its sleep.
  const deadline = Date.now() + 2000;
  while ((engine.scansOk < 1 || engine._timer === null) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(engine.scansOk, 1);
  assert.equal(engine.running, true);
  assert.equal(engine._timer !== null, true, 'loop is sleeping between cycles');

  const res = await engine.stop('user');
  assert.equal(res.running, false);
  assert.equal(res.stopReason, 'user');
  assert.equal(engine.running, false);
  assert.equal(engine.stopReason, 'user');
  assert.equal(stopped.length, 1);
  assert.deepEqual(stopped[0], { reason: 'user' });
  assert.ok(Date.now() - startedAt < 1500, 'stop() must not wait for the 60s interval');
  assert.equal(calls, 1, 'no extra cycle ran after stop');

  // Starting again clears the previous stop state and runs another cycle.
  engine._scanFn = async () => {
    calls += 1;
    return [pairRow()];
  };
  await engine.start();
  const deadline2 = Date.now() + 2000;
  while (engine.scansOk < 2 && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 5));
  assert.equal(engine.scansOk, 2);
  await engine.stop('user');
  assert.equal(engine.running, false);
  assert.equal(calls, 2);
  // Repeated stop is a no-op that does not re-emit 'stopped'.
  await engine.stop('user');
  assert.equal(stopped.length, 2);
});

test('SniperEngine stop() during an in-flight scan discards its rows and does not count a failure', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let cancelProbe = null;
  const engine = new SniperEngine({
    networkName: 'base',
    pairs: ['WETH/USDC'],
    intervalMs: 60000,
    dedupeWindowMs: 0,
    scan: async (opts) => {
      cancelProbe = opts.shouldCancel;
      await gate;
      return [pairRow()];
    },
  });
  const got = [];
  const failures = [];
  const statuses = [];
  const stopped = [];
  engine.on('opportunity', (o) => got.push(o));
  engine.on('failure', (f) => failures.push(f));
  engine.on('status', (s) => statuses.push(s));
  engine.on('stopped', (s) => stopped.push(s));

  await engine.start();
  const waiting = engine.stop('user');
  assert.equal(cancelProbe(), true, 'the injected cancel probe flips as soon as stop() is requested');
  release();
  const status = await waiting;
  assert.equal(status.running, false);
  assert.equal(got.length, 0, 'rows from a cancelled scan are never emitted');
  assert.equal(failures.length, 0, 'a user stop is not a scan failure');
  assert.equal(statuses.length, 0);
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].reason, 'user');
  assert.equal(engine.cycles, 1);
});

test('SniperEngine status() and default options are JSON-safe and documented', async () => {
  const engine = new SniperEngine({ networkName: 'bsc', scan: async () => [] });
  const st = engine.status();
  assertPlainJson(st, 'initial status');
  assert.equal(st.running, false);
  assert.equal(st.network, 'bsc');
  assert.equal(st.chainId, BSC.chainId);
  assert.equal(st.intervalMs, SNIPER_DEFAULTS.intervalMs);
  assert.deepEqual(st.pairs, BSC.pairs.map(([a, b]) => `${a}/${b}`));
  assert.equal(st.assetSymbol, null);
  assert.equal(st.minNetBps, 0);
  assert.equal(st.minNetHuman, null);
  assert.deepEqual(st.feed, []);
  assert.equal(st.readOnly, true);
  assert.equal(engine.intervalMs, SNIPER_DEFAULTS.intervalMs);
});
