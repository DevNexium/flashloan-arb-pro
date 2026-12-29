'use strict';

/**
 * Unit tests for the desktop UI backend (app/backend.js).
 *
 * These run in plain Node (no Electron window, no network):
 *   - listNetworks / formatting helpers
 *   - read-only scan + dry-run view models with a stubbed src/real module
 *   - Sepolia testnet functions against a fake JSON-RPC provider and a fake MetaMask bridge
 *
 * The real RPC + wallet bridge paths are exercised by `npm run smoke` (live scan) and by the user at runtime.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ethers } = require('ethers');
const backend = require('../app/backend');
const testnetState = require('../app/testnet');
const { getNetwork, findToken, enabledVenues, resolveRpc } = require('../src/config');
const { fmtAmount } = require('../src/format');
const { loadArtifact } = require('../scripts/compile');

const SEPOLIA = getNetwork('sepolia');
const ACCOUNT = '0x7a3F9c2B1d4E5F60718293A4B5c6d7e8F9012345';
const OTHER_ACCOUNT = '0x1111111111111111111111111111111111111111';
const CONTRACT = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const GAS_PRICE = 1_000_000_000n; // 1 gwei
const TX = (n) => `0x${String(n).padStart(64, '0')}`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flashloan-arb-app-test-'));
}

function assertPlainJson(value, label = 'value') {
  const text = JSON.stringify(value);
  assert.equal(typeof text, 'string', `${label} must be JSON-serialisable`);
  assert.notEqual(text, undefined, `${label} must be JSON-serialisable`);
}

// ---------------------------------------------------------------------------------------------
// Networks + formatting
// ---------------------------------------------------------------------------------------------

test('listNetworks exposes every configured network (incl. Sepolia) with pairs, tokens and DEX fees', () => {
  const networks = backend.listNetworks();
  assert.deepEqual(
    networks.map((n) => n.id),
    ['ethereum', 'bsc', 'polygon', 'arbitrum', 'base', 'sepolia']
  );
  for (const net of networks) {
    assert.ok(net.label.length > 0);
    assert.ok(Number.isInteger(net.chainId));
    assert.match(net.rpc, /^https:\/\//);
    assert.ok(net.pairs.length >= 1, `${net.id} needs pairs`);
    assert.ok(net.pairs.every((p) => /^[A-Z0-9]+\/[A-Z0-9]+$/.test(p)));
    assert.ok(net.tokens.length >= 2);
    assert.ok(net.dexes.length >= 2);
    assert.ok(net.dexes.every((d) => /^\d+\.\d{2}$/.test(d.feePct)));
    assert.equal(typeof net.testnet, 'boolean');
    assert.equal(net.testnet, net.id === 'sepolia');
  }
  const sepolia = networks.find((n) => n.id === 'sepolia');
  assert.equal(sepolia.chainId, 11155111);
  assert.equal(sepolia.testnet, true);
  assert.equal(sepolia.rpc, resolveRpc(SEPOLIA));
  assert.deepEqual(sepolia.pairs, ['WETH/USDC', 'WETH/USDT', 'USDC/USDT', 'USDC/DAI', 'USDT/LINK', 'DAI/AAVE']);
  assert.deepEqual(sepolia.tokens, ['WETH', 'USDC', 'USDT', 'DAI', 'WBTC', 'LINK', 'AAVE']);
  assertPlainJson(networks, 'networks');
});

test('fmtSignedDust marks sign, truncates and shows dust instead of zero', () => {
  assert.equal(backend.fmtSignedDust(0n, 18, 8), '0');
  assert.equal(backend.fmtSignedDust(1234567890123456789n, 18, 8), '1.23456789');
  assert.equal(backend.fmtSignedDust(-1500000000000000000n, 18, 8), '-1.5');
  assert.equal(backend.fmtSignedDust(1234n, 18, 8), '<0.00000001');
  assert.equal(backend.fmtSignedDust(-1234n, 18, 8), '>-0.00000001');
  assert.equal(backend.fmtSignedDust(999999999999999999n, 18, 8), '0.99999999');
});

// ---------------------------------------------------------------------------------------------
// Read-only scan + dry run with a stubbed src/real module (no network access needed)
// ---------------------------------------------------------------------------------------------

/** Loads a fresh copy of app/backend.js whose src/real dependency is replaced by `fakeReal`. */
function loadBackendWithFakeReal(fakeReal) {
  const realPath = require.resolve('../src/real');
  const backendPath = require.resolve('../app/backend');
  const savedReal = require.cache[realPath];
  const savedBackend = require.cache[backendPath];
  try {
    require.cache[realPath] = { id: realPath, filename: realPath, loaded: true, exports: fakeReal };
    delete require.cache[backendPath];
    return require('../app/backend');
  } finally {
    if (savedReal) require.cache[realPath] = savedReal;
    else delete require.cache[realPath];
    if (savedBackend) require.cache[backendPath] = savedBackend;
    else delete require.cache[backendPath];
  }
}

const E18 = 10n ** 18n;
const E6 = 10n ** 6n;

function fakeScanResults() {
  const goodPlan = {
    direction: 'X',
    amountIn: 10n * E18,
    out1: 30_600n * E6,
    out2: (10_018n * E18) / 1000n, // 10.018 WETH
    premium: 5n * 10n ** 15n, // 0.005 WETH
    grossProfit: 23n * 10n ** 15n,
    netProfit: 18n * 10n ** 15n, // 0.018 WETH
    firstDex: 'SushiSwap',
    firstDexId: 'sushiswap',
    secondDex: 'Uniswap V2',
    secondDexId: 'uniswap-v2',
  };
  const lossPlan = {
    direction: 'Y',
    amountIn: 3_000n * E6,
    out1: 1n * E18,
    out2: 2_999_500_000n, // 2999.5 USDC
    premium: 1_500_000n,
    grossProfit: 0n,
    netProfit: -500_000n, // -0.5 USDC
    firstDex: 'Uniswap V2',
    firstDexId: 'uniswap-v2',
    secondDex: 'SushiSwap',
    secondDexId: 'sushiswap',
  };
  return [
    {
      pair: 'WETH/USDC',
      base: 'WETH',
      quote: 'USDC',
      blockNumber: 21_000_000,
      direction: 'X',
      flashAsset: 'WETH',
      otherAsset: 'USDC',
      pools: [
        { dex: 'Uniswap V2', dexId: 'uniswap-v2', pair: '0xpair1', reserveX: 1000n * E18, reserveY: 3_000_000n * E6, price: 3000, feeBps: 30 },
        { dex: 'SushiSwap', dexId: 'sushiswap', pair: '0xpair2', reserveX: 900n * E18, reserveY: 2_745_000n * E6, price: 3050, feeBps: 30 },
      ],
      priceGapPct: 1.6666666666666667,
      flashLiquidity: 500n * E18,
      flashLiquiditySource: 'aToken liquidity',
      maxAmount: 100n * E18,
      premiumBps: 5,
      plan: goodPlan,
      gasPriceWei: 2_000_000_000n,
      gasCostWei: 900_000_000_000_000n,
      netAfterGasWei: 17_100_000_000_000_000n,
      executable: true,
      alternatives: [{ direction: 'Y', flashAsset: 'USDC', plan: null }],
      errors: [],
    },
    {
      pair: 'WETH/USDC',
      base: 'WETH',
      quote: 'USDC',
      blockNumber: 21_000_000,
      direction: 'Y',
      flashAsset: 'USDC',
      otherAsset: 'WETH',
      pools: [
        { dex: 'Uniswap V2', dexId: 'uniswap-v2', pair: '0xpair1', reserveX: 1000n * E18, reserveY: 3_000_000n * E6, price: 3000, feeBps: 30 },
        { dex: 'SushiSwap', dexId: 'sushiswap', pair: '0xpair2', reserveX: 900n * E18, reserveY: 2_745_000n * E6, price: 3050, feeBps: 30 },
      ],
      priceGapPct: 1.6666666666666667,
      flashLiquidity: 50_000_000n * E6,
      flashLiquiditySource: 'aToken liquidity',
      maxAmount: 3_000n * E6,
      premiumBps: 5,
      plan: lossPlan,
      gasPriceWei: 2_000_000_000n,
      gasCostWei: null,
      netAfterGasWei: null,
      executable: false,
      alternatives: [{ direction: 'X', flashAsset: 'WETH', plan: goodPlan }],
      errors: ['ShibaSwap: no pair'],
    },
  ];
}

test('scanReal enriches both directions: profitable after gas, loss after gas, non-native gas note', async () => {
  const calls = [];
  const stub = loadBackendWithFakeReal({
    scan: async (opts) => {
      calls.push(opts);
      return fakeScanResults();
    },
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });

  const scan = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'], maxAmountHuman: '100' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].silent, true);
  assert.deepEqual(calls[0].pairs, ['WETH/USDC']);
  assert.equal(calls[0].maxAmountHuman, '100');
  assert.equal(calls[0].assetSymbol, undefined);

  assert.equal(scan.ok, true);
  assert.equal(scan.network.id, 'ethereum');
  assert.equal(scan.network.testnet, false);
  assert.equal(scan.block, 21_000_000);
  assert.equal(scan.premiumBps, 5);
  assert.equal(scan.premiumPct, 0.05);
  assert.equal(scan.gasPriceGwei, 2);
  assert.equal(scan.gasPriceText, '2.00 gwei');
  assert.deepEqual(scan.summary, { pairs: 2, withPlan: 2, profitable: 1, profitBeforeGas: 0, unprofitable: 1 });

  const [profitable, loss] = scan.results;

  // Direction X (borrow WETH = wrapped native): gas is netted in WETH.
  assert.equal(profitable.status, 'profitable');
  assert.equal(profitable.statusLabel, 'Profitable after gas');
  assert.equal(profitable.executable, true);
  assert.equal(profitable.profitableBeforeGas, true);
  assert.equal(profitable.profitableAfterGas, true);
  assert.equal(profitable.flashAsset, 'WETH');
  assert.equal(profitable.otherAsset, 'USDC');
  assert.equal(profitable.priceGapText, '1.667%');
  assert.equal(profitable.flashLiquidityHuman, '500');
  assert.equal(profitable.maxAmountHuman, '100');
  assert.equal(profitable.pools.length, 2);
  assert.equal(profitable.pools[0].reserveXHuman, '1,000');
  assert.equal(profitable.pools[0].reserveYHuman, '3,000,000');
  assert.equal(profitable.plan.firstDex, 'SushiSwap');
  assert.equal(profitable.plan.secondDex, 'Uniswap V2');
  assert.equal(profitable.plan.amountInHuman, '10');
  assert.equal(profitable.plan.out1Human, '30,600');
  assert.equal(profitable.plan.out2Human, '10.018');
  assert.equal(profitable.plan.premiumHuman, '0.005');
  assert.equal(profitable.plan.netProfitHuman, '0.018');
  assert.equal(profitable.plan.netProfitRaw, '18000000000000000');
  assert.equal(profitable.gasNetted, true);
  assert.equal(profitable.gasCostNativeHuman, '0.0009');
  assert.equal(profitable.netAfterGasHuman, '0.0171');
  assert.equal(profitable.netAfterGasRaw, '17100000000000000');
  assert.equal(profitable.netAfterGasPositive, true);
  assert.equal(profitable.nativeSymbol, 'ETH');
  assert.deepEqual(profitable.alternatives, [
    {
      direction: 'Y',
      flashAsset: 'USDC',
      flashProvider: 'aave',
      flashProviderLabel: 'Aave V3',
      hasPlan: false,
      route: null,
      netProfitHuman: null,
    },
  ]);

  // Direction Y (borrow USDC): net profit is negative before gas, so the row is labelled a loss (gas netting n/a).
  assert.equal(loss.status, 'loss-before-gas');
  assert.equal(loss.statusLabel, 'Loss before gas');
  assert.equal(loss.executable, false);
  assert.equal(loss.profitableBeforeGas, false);
  assert.equal(loss.profitableAfterGas, false);
  assert.equal(loss.flashAsset, 'USDC');
  assert.equal(loss.plan.netProfitHuman, '-0.5');
  assert.equal(loss.plan.netProfitRaw, '-500000');
  assert.equal(loss.gasNetted, false);
  assert.equal(loss.gasCostNativeHuman, null);
  assert.equal(loss.netAfterGasHuman, null);
  assert.equal(loss.netAfterGasRaw, null);
  assert.equal(loss.netAfterGasPositive, null);
  assert.equal(loss.flashLiquidityHuman, '50,000,000');
  assert.equal(loss.maxAmountHuman, '3,000');
  assert.deepEqual(loss.errors, ['ShibaSwap: no pair']);
  assert.equal(loss.alternatives[0].hasPlan, true);
  assert.equal(loss.alternatives[0].route, 'SushiSwap \u2192 Uniswap V2');
  assert.equal(loss.alternatives[0].netProfitHuman, '0.018');

  assertPlainJson(scan, 'scan view');

  // Invalid input is rejected before any RPC work happens.
  await assert.rejects(() => stub.scanReal({ networkName: 'ethereum', pairs: ['NOPE/XXX'] }));
  await assert.rejects(() => stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'], assetSymbol: 'DOGE' }));
  assert.equal(calls.length, 1);
});

test('scanReal keeps RPC failures distinct from a completed no-edge scan', async () => {
  const stub = loadBackendWithFakeReal({
    scan: async () => [
      { pair: 'WETH/USDC', base: 'WETH', quote: 'USDC', failed: true, failureReason: 'RPC timed out', errors: ['RPC timed out'], elapsedMs: 1200, rpcCalls: 3 },
      { ...fakeScanResults()[0], failed: false, rpcCalls: 18, elapsedMs: 840 },
    ], run: async () => { throw new Error('not used'); },
  });
  const result = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'] });
  assert.equal(result.summary.incomplete, true);
  assert.equal(result.summary.failed, 1);
  assert.equal(result.results[0].status, 'failed');
  assert.equal(result.results[0].failureReason, 'RPC timed out');
  assert.equal(result.results[0].rpcCalls, 3);
  assert.equal(result.results[1].status, 'profitable');
  assert.equal(result.results[1].rpcCalls, 18);
});

test('scanReal never labels a non-wrapped-native positive result as profitable after gas', async () => {
  const [, usdcLossRow] = fakeScanResults();
  const positiveUsdcPlan = {
    ...usdcLossRow.plan,
    out2: 3_005_000_000n, // 3005 USDC
    grossProfit: 6_500_000n,
    netProfit: 5_000_000n, // +5 USDC before gas
  };
  const row = {
    ...usdcLossRow,
    plan: positiveUsdcPlan,
    gasCostWei: null,
    netAfterGasWei: null,
    // Even if an upstream source still marks this executable, the view must not claim
    // "Profitable after gas" when the borrowed token is USDC and gas was not netted.
    executable: true,
  };
  const stub = loadBackendWithFakeReal({
    scan: async () => [row],
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });

  const scan = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'] });
  const [result] = scan.results;
  assert.equal(result.flashAsset, 'USDC');
  assert.equal(result.status, 'profit-before-gas');
  assert.equal(result.statusLabel, 'Profit before gas');
  assert.doesNotMatch(result.statusLabel, /after gas/i);
  assert.equal(result.gasNetted, false);
  assert.equal(result.profitableBeforeGas, true);
  assert.equal(result.profitableAfterGas, false);
  assert.equal(result.executable, false);
  assert.equal(result.plan.netProfitHuman, '5');
  assert.equal(result.plan.netProfitRaw, '5000000');
  assert.equal(result.gasCostNativeHuman, null);
  assert.equal(result.netAfterGasHuman, null);
  assert.equal(result.netAfterGasRaw, null);
  assert.equal(result.netAfterGasPositive, null);
  assert.equal(result.nativeSymbol, 'ETH');
  assert.deepEqual(scan.summary, { pairs: 1, withPlan: 1, profitable: 0, profitBeforeGas: 1, unprofitable: 0 });
  assertPlainJson(scan, 'scan view');
});

test('scanReal trusts real.scan gasNetted when non-native gas was converted via a live DEX quote', async () => {
  const [, usdcRow] = fakeScanResults();
  const row = {
    ...usdcRow,
    plan: {
      ...usdcRow.plan,
      out2: 3_005_000_000n, // 3005 USDC
      grossProfit: 6_500_000n,
      netProfit: 5_000_000n, // +5 USDC after flash fee, before gas
      premium: 1_500_000n,
    },
    // Step 5 fields from real.scan: eth_estimateGas + DEX conversion into the borrowed USDC.
    gasNetted: true,
    gasUnits: '312345',
    gasEstimateSource: 'estimate',
    gasEstimateError: null,
    gasPriceWei: '41400000000',
    gasCostWei: '12931053000000000', // 0.012931053 ETH
    gasCostAsset: '4012345', // 4.012345 USDC
    gasCostAssetSource: 'dex-quote',
    gasCostAssetError: null,
    netAfterGasWei: '987655', // +0.987655 USDC after gas
    profitableBeforeGas: true,
    profitableAfterGas: true,
    feeMode: 'eip1559',
    executable: true,
  };
  const stub = loadBackendWithFakeReal({
    scan: async () => [row],
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });

  const scan = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'], assetSymbol: 'USDC' });
  const [result] = scan.results;
  assert.equal(result.flashAsset, 'USDC');
  assert.equal(result.status, 'profitable');
  assert.equal(result.statusLabel, 'Profitable after gas');
  assert.equal(result.gasNetted, true);
  assert.equal(result.gasCostNativeHuman, '0.01293105');
  assert.equal(result.gasCostAssetHuman, '4.012345');
  assert.equal(result.gasCostAssetSource, 'dex-quote');
  assert.equal(result.gasCostAssetError, null);
  assert.equal(result.netAfterGasHuman, '0.987655');
  assert.equal(result.netAfterGasRaw, '987655');
  assert.equal(result.netAfterGasPositive, true);
  assert.equal(result.profitableBeforeGas, true);
  assert.equal(result.profitableAfterGas, true);
  assert.equal(result.executable, true);
  assert.equal(result.gasUnits, '312345');
  assert.equal(result.gasEstimateSource, 'estimate');
  assert.equal(result.gasEstimateError, null);
  assert.equal(result.feeMode, 'eip1559');
  assert.deepEqual(scan.summary, { pairs: 1, withPlan: 1, profitable: 1, profitBeforeGas: 0, unprofitable: 0 });
  assertPlainJson(scan, 'non-native netted scan view');
});

test('scanReal reserves JSON-safe new gas fields when the upstream scan did not provide them', async () => {
  const [, usdcLossRow] = fakeScanResults();
  const stub = loadBackendWithFakeReal({
    scan: async () => [usdcLossRow],
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });
  const scan = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'] });
  const [result] = scan.results;
  assert.equal(result.gasUnits, null);
  assert.equal(result.gasEstimateSource, null);
  assert.equal(result.gasCostAssetHuman, null);
  assert.equal(result.gasCostAssetSource, null);
  assert.equal(result.gasCostAssetError, null);
  assert.equal(result.feeMode, null);
  assertPlainJson(scan, 'legacy fixture scan view');
});

test('scanReal only labels wrapped-native results as profitable after gas when netAfterGas is positive', async () => {
  const [goodRow] = fakeScanResults();
  // Wrapped-native plan that is positive before gas but negative after gas.
  const lossAfterGasRow = {
    ...goodRow,
    plan: {
      ...goodRow.plan,
      grossProfit: 5_500_000_000_000_000n,
      netProfit: 500_000_000_000_000n, // +0.0005 WETH before gas
    },
    gasCostWei: 900_000_000_000_000n, // 0.0009 WETH
    netAfterGasWei: -400_000_000_000_000n, // -0.0004 WETH after gas
  };
  const stub = loadBackendWithFakeReal({
    scan: async () => [goodRow, lossAfterGasRow],
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });

  const scan = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'] });
  const [profitable, lossAfter] = scan.results;

  assert.equal(profitable.flashAsset, 'WETH');
  assert.equal(profitable.status, 'profitable');
  assert.equal(profitable.statusLabel, 'Profitable after gas');
  assert.equal(profitable.gasNetted, true);
  assert.equal(profitable.profitableBeforeGas, true);
  assert.equal(profitable.profitableAfterGas, true);
  assert.equal(profitable.executable, true);
  assert.equal(profitable.netAfterGasPositive, true);

  assert.equal(lossAfter.flashAsset, 'WETH');
  assert.equal(lossAfter.status, 'loss-after-gas');
  assert.equal(lossAfter.statusLabel, 'Loss after gas');
  assert.equal(lossAfter.gasNetted, true);
  assert.equal(lossAfter.profitableBeforeGas, true);
  assert.equal(lossAfter.profitableAfterGas, false);
  assert.equal(lossAfter.executable, false);
  assert.equal(lossAfter.netAfterGasHuman, '-0.0004');
  assert.equal(lossAfter.netAfterGasPositive, false);

  assert.deepEqual(scan.summary, { pairs: 2, withPlan: 2, profitable: 1, profitBeforeGas: 0, unprofitable: 1 });
  assertPlainJson(scan, 'scan view');
});

test('scanReal exposes the chosen flash-loan provider and fee, including Balancer V2 rows', async () => {
  const [aaveRow] = fakeScanResults();
  const balancerRow = {
    ...aaveRow,
    flashProvider: 'balancer',
    flashProviderLabel: 'Balancer V2',
    flashFeePercentage: '30000000000000', // 0.003% in 1e18 fixed point
    flashFeePct: 0.003,
    balancerFeePercentage: '30000000000000',
    balancerFeeError: null,
    flashLiquiditySource: 'Balancer Vault balance',
    alternatives: [
      {
        direction: 'Y',
        flashAsset: 'USDC',
        flashProvider: 'aave',
        flashProviderLabel: 'Aave V3',
        plan: null,
      },
      {
        direction: 'X',
        flashAsset: 'WETH',
        flashProvider: 'aave',
        flashProviderLabel: 'Aave V3',
        plan: aaveRow.plan,
      },
    ],
  };
  const stub = loadBackendWithFakeReal({
    scan: async () => [balancerRow],
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });

  const scan = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'] });
  assert.equal(scan.balancerFeePercentage, '30000000000000');
  assert.equal(scan.balancerFeeError, null);
  assert.equal(scan.premiumBps, 5);
  const [row] = scan.results;
  assert.equal(row.flashProvider, 'balancer');
  assert.equal(row.flashProviderLabel, 'Balancer V2');
  assert.equal(row.flashFeePercentage, '30000000000000');
  assert.equal(row.flashFeePct, 0.003);
  assert.equal(row.flashLiquiditySource, 'Balancer Vault balance');
  assert.deepEqual(row.alternatives, [
    {
      direction: 'Y',
      flashAsset: 'USDC',
      flashProvider: 'aave',
      flashProviderLabel: 'Aave V3',
      hasPlan: false,
      route: null,
      netProfitHuman: null,
    },
    {
      direction: 'X',
      flashAsset: 'WETH',
      flashProvider: 'aave',
      flashProviderLabel: 'Aave V3',
      hasPlan: true,
      route: 'SushiSwap \u2192 Uniswap V2',
      netProfitHuman: '0.018',
    },
  ]);
  assertPlainJson(scan, 'Balancer scan view');
});

test('scanReal rejects a borrow asset that is not part of the selected pairs', async () => {
  const calls = [];
  const stub = loadBackendWithFakeReal({
    scan: async (opts) => {
      calls.push(opts);
      return fakeScanResults();
    },
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });

  // WBTC exists on Ethereum but not in WETH/USDC. This is the bug that used to reach the CLI as
  // "--asset must be WETH or USDC for pair WETH/USDC"; it must now be caught with a clear message before any RPC.
  await assert.rejects(
    () => stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'], assetSymbol: 'WBTC' }),
    /Borrow asset WBTC is not in the selected pairs \(WETH\/USDC\)/
  );
  // Lower-case input is normalised before the check.
  await assert.rejects(
    () => stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'], assetSymbol: 'wbtc' }),
    /Borrow asset WBTC is not in the selected pairs/
  );
  assert.equal(calls.length, 0, 'no RPC work may happen for an invalid borrow asset');

  // On Sepolia, WBTC is not offered for WETH/USDC either (and WBTC is not even in that pair's tokens).
  await assert.rejects(
    () => stub.scanReal({ networkName: 'sepolia', pairs: ['WETH/USDC'], assetSymbol: 'DAI' }),
    /Borrow asset DAI is not in the selected pairs \(WETH\/USDC\)/
  );
  assert.equal(calls.length, 0);

  // Valid combinations pass the check and reach the scanner.
  await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC', 'WETH/WBTC'], assetSymbol: 'WBTC' });
  await stub.scanReal({ networkName: 'sepolia', pairs: ['WETH/USDC'], assetSymbol: 'USDC' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].assetSymbol, 'WBTC');
  assert.deepEqual(calls[0].pairs, ['WETH/USDC', 'WETH/WBTC']);
  assert.equal(calls[1].networkName, 'sepolia');
  assert.equal(calls[1].assetSymbol, 'USDC');
});

test('scanReal and listNetworks include V3 venues/pools without treating null V2 reserves as BigInt', async () => {
  const { NETWORKS, allDexes, enabledDexes, enabledV3Dexes } = require('../src/config');
  const networks = backend.listNetworks();
  const eth = networks.find((n) => n.id === 'ethereum');
  const ethConfig = getNetwork('ethereum');
  const v3Configs = enabledV3Dexes(ethConfig);
  const v3Tiers = v3Configs.flatMap((d) => d.feeTiers);
  const displayedV3 = eth.dexes.filter((d) => v3Configs.some((v) => v.id === d.id));
  assert.equal(displayedV3.length, v3Tiers.length);
  assert.ok(displayedV3.some((d) => d.id === 'uniswap-v3' && d.feePct === '0.05'));
  assert.ok(displayedV3.some((d) => d.id === 'uniswap-v3' && d.feePct === '0.30'));
  assert.ok(displayedV3.some((d) => d.id === 'pancakeswap-v3' && d.feePct === '0.25'));
  assert.ok(displayedV3.some((d) => d.id === 'pancakeswap-v3' && d.feePct === '1.00'));
  assert.ok(!eth.dexes.some((d) => d.id === 'shibaswap'), 'disabled DEXes are not advertised as tradable');
  assert.ok(allDexes(ethConfig).some((d) => d.id === 'uniswap-v3'));
  // Every network advertises exactly its enabled V2 venues plus one entry per enabled V3 fee tier.
  for (const cfg of Object.values(NETWORKS)) {
    const listed = networks.find((n) => n.id === cfg.id);
    const expectedDexes = enabledDexes(cfg).length + enabledV3Dexes(cfg).reduce((n, d) => n + d.feeTiers.length, 0);
    assert.equal(listed.dexes.length, expectedDexes, `${cfg.id}: advertised DEX entries must match enabled venues/tiers`);
  }
  // The pool/venue expansion reaches the desktop backend (and therefore the UI selects/chips)
  // through src/config.js without any app-side list to update.
  const byId = Object.fromEntries(networks.map((n) => [n.id, n]));
  for (const pair of ['WETH/LINK', 'WETH/UNI', 'WETH/CRV']) {
    assert.ok(byId.ethereum.pairs.includes(pair), `ethereum: desktop list is missing ${pair}`);
  }
  for (const token of ['LINK', 'UNI', 'CRV']) {
    assert.ok(byId.ethereum.tokens.includes(token), `ethereum: desktop list is missing ${token}`);
  }
  assert.ok(byId.ethereum.dexes.some((d) => d.id === 'pancakeswap-v3' && d.feePct === '0.25'));
  assert.ok(byId.bsc.pairs.includes('WBNB/CAKE'));
  assert.ok(byId.bsc.tokens.includes('CAKE'));
  assert.ok(byId.bsc.dexes.some((d) => d.id === 'sushiswap' && d.feePct === '0.30'));
  assert.ok(byId.bsc.dexes.some((d) => d.id === 'apeswap' && d.feePct === '0.20'));
  assert.ok(byId.bsc.dexes.some((d) => d.id === 'uniswap-v3' && d.feePct === '0.30'));
  assert.ok(!byId.bsc.dexes.some((d) => d.id === 'bakery'), 'disabled BSC venue must not be advertised');
  for (const pair of ['WETH/ARB', 'WETH/LINK']) {
    assert.ok(byId.arbitrum.pairs.includes(pair), `arbitrum: desktop list is missing ${pair}`);
  }
  for (const token of ['ARB', 'LINK']) {
    assert.ok(byId.arbitrum.tokens.includes(token), `arbitrum: desktop list is missing ${token}`);
  }
  assert.ok(byId.arbitrum.dexes.some((d) => d.id === 'pancakeswap-v3' && d.feePct === '0.25'));
  assert.ok(!byId.arbitrum.dexes.some((d) => d.id === 'camelot'), 'disabled Camelot must not be advertised');
  assert.ok(byId.polygon.dexes.some((d) => d.id === 'apeswap' && d.feePct === '0.20'));

  const v3Row = {
    pair: 'WETH/USDC',
    base: 'WETH',
    quote: 'USDC',
    direction: 'X',
    flashAsset: 'WETH',
    otherAsset: 'USDC',
    pools: [
      {
        dex: 'Uniswap V3 0.05%',
        dexId: 'uniswap-v3',
        version: 3,
        fee: 500,
        feeBps: 5,
        liquidity: 123456789n,
        pair: '0xpoolv3',
        reserveX: null,
        reserveY: null,
        price: 3000,
      },
      { dex: 'Uniswap V2', dexId: 'uniswap-v2', pair: '0xpairv2', reserveX: 1000n * E18, reserveY: 3_000_000n * E6, price: 3000, feeBps: 30 },
    ],
    priceGapPct: 0,
    flashLiquidity: 500n * E18,
    maxAmount: 100n * E18,
    premiumBps: 5,
    plan: {
      direction: 'X',
      amountIn: 10n * E18,
      out1: 30_600n * E6,
      out2: (10_018n * E18) / 1000n,
      premium: 5n * 10n ** 15n,
      grossProfit: 23n * 10n ** 15n,
      netProfit: 18n * 10n ** 15n,
      firstDex: 'Uniswap V3 0.05%',
      firstDexId: 'uniswap-v3',
      firstVersion: 3,
      secondDex: 'Uniswap V2',
      secondDexId: 'uniswap-v2',
      secondVersion: 2,
    },
    gasPriceWei: 2_000_000_000n,
    gasCostWei: 900_000_000_000_000n,
    netAfterGasWei: 17_100_000_000_000_000n,
    executable: true,
    alternatives: [],
    errors: [],
  };
  const stub = loadBackendWithFakeReal({
    scan: async () => [v3Row],
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });
  const scan = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'] });
  const pool = scan.results[0].pools[0];
  assert.equal(pool.version, 3);
  assert.equal(pool.fee, 500);
  assert.equal(pool.feePct, '0.05');
  assert.equal(pool.liquidity, '123456789');
  assert.equal(pool.reserveXHuman, null);
  assert.equal(pool.reserveYHuman, null);
  assert.equal(scan.results[0].pools[1].reserveXHuman, '1,000');
  assert.equal(scan.results[0].plan.firstDex, 'Uniswap V3 0.05%');
  assertPlainJson(scan, 'V3 scan view');
});

test('scanReal enriches a multi-hop cycle row without needing a configured pair', async () => {
  const E8 = 10n ** 8n;
  const cycleRow = {
    cycle: true,
    pair: 'WETH \u2192 USDC \u2192 WBTC \u2192 WETH',
    base: 'WETH',
    quote: 'USDC',
    blockNumber: 21_000_000,
    direction: 'X',
    flashAsset: 'WETH',
    otherAsset: 'USDC',
    path: ['WETH', 'USDC', 'WBTC', 'WETH'],
    hops: 3,
    pools: [
      { dex: 'Uniswap V2', dexId: 'uniswap-v2', version: 2, pair: '0xpa', hop: 'WETH \u2192 USDC', tokenX: 'WETH', tokenY: 'USDC', reserveX: 1000n * E18, reserveY: 3_000_000n * E6, liquidityUsd: 6_000_000, price: 3000, feeBps: 30 },
      { dex: 'SushiSwap', dexId: 'sushiswap', version: 2, pair: '0xpb', hop: 'USDC \u2192 WBTC', tokenX: 'USDC', tokenY: 'WBTC', reserveX: 90_000_000n * E6, reserveY: 1000n * E8, liquidityUsd: 6_000_000, price: 1.1111111111111111e-5, feeBps: 30 },
      { dex: 'PancakeSwap V2', dexId: 'pancakeswap-v2', version: 2, pair: '0xpc', hop: 'WBTC \u2192 WETH', tokenX: 'WETH', tokenY: 'WBTC', reserveX: 32_000n * E18, reserveY: 1000n * E8, liquidityUsd: 6_000_000, price: 0.03125, feeBps: 25 },
    ],
    priceGapPct: null,
    flashProvider: 'aave',
    flashProviderLabel: 'Aave V3',
    flashLiquidity: 50_000n * E18,
    flashLiquiditySource: 'aToken liquidity',
    flashFeePercentage: '50000000000000',
    flashFeePct: 0.05,
    maxAmount: 500n * E18,
    premiumBps: 5,
    balancerFeePercentage: null,
    balancerFeeError: null,
    minLiquidityUsd: 10_000,
    liquidityFiltered: [],
    liquidityFilterWarning: null,
    plan: {
      direction: 'WETH',
      amountIn: 10n * E18,
      out1: 30_000n * E6,
      out2: (10_018n * E18) / 1000n,
      premium: 5n * 10n ** 15n,
      grossProfit: 18n * 10n ** 15n,
      netProfit: 13n * 10n ** 15n,
      firstDex: 'Uniswap V2',
      firstDexId: 'uniswap-v2',
      firstVersion: 2,
      firstFeeBps: 30,
      secondDex: 'PancakeSwap V2',
      secondDexId: 'pancakeswap-v2',
      secondVersion: 2,
      secondFeeBps: 25,
      hops: 3,
      cycle: true,
      path: ['WETH', 'USDC', 'WBTC', 'WETH'],
      routeLabel: 'Uniswap V2 \u2192 SushiSwap \u2192 PancakeSwap V2',
      outs: [30_000n * E6, 33_333_333n, (10_018n * E18) / 1000n],
      legs: [
        { dex: 'Uniswap V2', dexId: 'uniswap-v2', version: 2, feeBps: 30, tokenIn: 'WETH', tokenOut: 'USDC' },
        { dex: 'SushiSwap', dexId: 'sushiswap', version: 2, feeBps: 30, tokenIn: 'USDC', tokenOut: 'WBTC' },
        { dex: 'PancakeSwap V2', dexId: 'pancakeswap-v2', version: 2, feeBps: 25, tokenIn: 'WBTC', tokenOut: 'WETH' },
      ],
    },
    gasPriceWei: 2_000_000_000n,
    feeMode: 'legacy',
    baseFeePerGas: 1_000_000_000n,
    maxFeePerGas: null,
    maxPriorityFeePerGas: null,
    gasUnits: 450_000n,
    gasEstimateSource: 'fallback',
    gasEstimateError: null,
    gasNetted: true,
    gasCostWei: 900_000_000_000_000n,
    gasCostAsset: 900_000_000_000_000n,
    gasCostAssetSource: 'wrapped-native',
    gasCostAssetError: null,
    netAfterGasWei: 12_100_000_000_000_000n,
    profitableBeforeGas: true,
    profitableAfterGas: true,
    executable: true,
    incomplete: false,
    alternatives: [],
    errors: [],
  };

  const stub = loadBackendWithFakeReal({
    scan: async () => [cycleRow],
    run: async () => {
      throw new Error('run() must not be called by scanReal');
    },
  });
  const scan = await stub.scanReal({ networkName: 'ethereum', pairs: ['WETH/USDC'] });
  const cycle = scan.results[0];

  assert.equal(cycle.cycle, true);
  assert.equal(cycle.pair, 'WETH \u2192 USDC \u2192 WBTC \u2192 WETH');
  assert.deepEqual(cycle.path, ['WETH', 'USDC', 'WBTC', 'WETH']);
  assert.equal(cycle.hops, 3);
  // The path resolves the tokens instead of findPair() throwing on a path label.
  assert.equal(cycle.base, 'WETH');
  assert.equal(cycle.quote, 'USDC');
  assert.equal(cycle.flashAsset, 'WETH');
  assert.equal(cycle.status, 'profitable');
  assert.equal(cycle.executable, true);
  assert.equal(cycle.priceGapText, 'n/a');

  assert.equal(cycle.plan.cycle, true);
  assert.equal(cycle.plan.hops, 3);
  assert.equal(cycle.plan.routeLabel, 'Uniswap V2 \u2192 SushiSwap \u2192 PancakeSwap V2');
  assert.equal(cycle.plan.out1Human, '30,000', 'first hop output is denominated in USDC');
  assert.equal(cycle.plan.out2Human, '10.018', 'last hop output returns to WETH');
  assert.equal(cycle.plan.netProfitHuman, '0.013');
  assert.equal(cycle.plan.legs.length, 3);
  assert.equal(cycle.plan.legs[1].tokenIn, 'USDC');
  assert.equal(cycle.plan.legs[1].tokenOut, 'WBTC');
  assert.equal(cycle.plan.legs[1].outHuman, '0.333333', 'intermediate output uses the hop token decimals');
  assert.equal(cycle.plan.legs[2].outHuman, '10.018');

  // Each hop's reserves are shown in its own pair's tokens, not the scan's base/quote.
  assert.deepEqual(cycle.pools.map((p) => `${p.reserveXHuman} ${p.tokenX} / ${p.reserveYHuman} ${p.tokenY}`), [
    '1,000 WETH / 3,000,000 USDC',
    '90,000,000 USDC / 1,000 WBTC',
    '32,000 WETH / 1,000 WBTC',
  ]);
  assert.deepEqual(cycle.pools.map((p) => p.hop), ['WETH \u2192 USDC', 'USDC \u2192 WBTC', 'WBTC \u2192 WETH']);

  assert.deepEqual(scan.summary, { pairs: 0, cycles: 1, withPlan: 1, profitable: 1, profitBeforeGas: 0, unprofitable: 0 });
  assertPlainJson(scan, 'cycle scan view');
});

test('dryRunReal models a route result, a no-opportunity result and a non-native loss', async () => {
  const calls = [];
  const stub = loadBackendWithFakeReal({
    scan: async () => {
      throw new Error('scan() must not be called by dryRunReal');
    },
    run: async (opts) => {
      calls.push(opts);
      if (opts.amountHuman === '0') {
        return {
          ok: true,
          executed: false,
          reason: 'no-opportunity',
          pair: 'WETH/USDC',
          directionsChecked: ['WETH', 'USDC'],
          message: 'no trade size is profitable after the flash premium and DEX fees',
        };
      }
      if (opts.assetSymbol === 'USDC') {
        return {
          ok: true,
          mode: 'real-dry-run',
          pair: 'WETH/USDC',
          flashAsset: 'USDC',
          direction: 'Y',
          route: { first: 'Uniswap V2', firstDexId: 'uniswap-v2', second: 'SushiSwap', secondDexId: 'sushiswap' },
          amount: (3_000n * E6).toString(),
          out1: (1n * E18).toString(),
          out2: '2999500000',
          premium: '1500000',
          expectedNetProfit: '-500000',
          minProfit: '0',
          gasCostWei: '900000000000000',
          netAfterGasWei: null,
          premiumBps: 5,
          blockNumber: 21_000_000,
          contractAddress: null,
          executed: false,
        };
      }
      return {
        ok: true,
        mode: 'real-dry-run',
        pair: 'WETH/USDC',
        flashAsset: 'WETH',
        direction: 'X',
        route: { first: 'SushiSwap', firstDexId: 'sushiswap', second: 'Uniswap V2', secondDexId: 'uniswap-v2' },
        amount: (10n * E18).toString(),
        out1: (30_600n * E6).toString(),
        out2: ((10_018n * E18) / 1000n).toString(),
        premium: (5n * 10n ** 15n).toString(),
        expectedNetProfit: (18n * 10n ** 15n).toString(),
        minProfit: '0',
        gasCostWei: '900000000000000',
        netAfterGasWei: '17100000000000000',
        premiumBps: 5,
        blockNumber: 21_000_000,
        contractAddress: '0x00000000000000000000000000000000000000c0',
        simulatedProfit: '17500000000000000',
        executed: false,
      };
    },
  });

  // 1) Profitable route on wrapped-native borrow: file route names are normalised to firstDex/secondDex.
  const route = await stub.dryRunReal({ networkName: 'ethereum', pair: 'WETH/USDC' });
  assert.equal(calls[0].execute, false, 'dry run must never request execution');
  assert.equal(calls[0].prepareOnly, undefined);
  assert.equal(calls[0].json, true);
  assert.equal(calls[0].silent, true);
  assert.equal(calls[0].pair, 'WETH/USDC');
  assert.equal(route.ok, true);
  assert.equal(route.reason, 'route');
  assert.equal(route.mode, 'real-dry-run');
  assert.equal(route.network.id, 'ethereum');
  assert.equal(route.network.testnet, false);
  assert.equal(route.pair, 'WETH/USDC');
  assert.equal(route.flashAsset, 'WETH');
  assert.equal(route.flashDecimals, 18);
  assert.equal(route.otherAsset, 'USDC');
  assert.equal(route.otherDecimals, 6);
  assert.deepEqual(route.route, {
    firstDex: 'SushiSwap',
    firstDexId: 'sushiswap',
    secondDex: 'Uniswap V2',
    secondDexId: 'uniswap-v2',
    label: 'SushiSwap \u2192 Uniswap V2',
  });
  assert.equal(route.amountHuman, '10');
  assert.equal(route.out1Human, '30,600');
  assert.equal(route.out2Human, '10.018');
  assert.equal(route.premiumHuman, '0.005');
  assert.equal(route.expectedNetProfitHuman, '0.018');
  assert.equal(route.expectedNetProfitRaw, '18000000000000000');
  assert.equal(route.gasNetted, true);
  assert.equal(route.gasCostNativeHuman, '0.0009');
  assert.equal(route.netAfterGasHuman, '0.0171');
  assert.equal(route.netAfterGasRaw, '17100000000000000');
  assert.equal(route.netAfterGasPositive, true);
  assert.equal(route.profitableBeforeGas, true);
  assert.equal(route.profitableAfterGas, true);
  assert.equal(route.nativeSymbol, 'ETH');
  assert.equal(route.roiPct, 0.18);
  assert.equal(route.premiumBps, 5);
  assert.equal(route.blockNumber, 21_000_000);
  assert.equal(route.contractAddress, '0x00000000000000000000000000000000000000c0');
  assert.equal(route.contractSimulation, true);
  assert.equal(route.simulatedProfitHuman, '0.0175');
  assert.equal(route.simulatedProfitRaw, '17500000000000000');
  assert.equal(route.simulationError, null);
  assert.equal(route.executed, false);
  assert.equal(route.minProfitHuman, '0');

  // 2) No opportunity: passes the CLI's explanation through.
  const none = await stub.dryRunReal({ networkName: 'ethereum', pair: 'WETH/USDC', amountHuman: '0' });
  assert.deepEqual(none, {
    ok: true,
    reason: 'no-opportunity',
    network: { id: 'ethereum', label: 'Ethereum', chainId: 1, nativeSymbol: 'ETH', explorerTx: 'https://etherscan.io/tx/', testnet: false, mode: 'live', tradeEnabled: true },
    pair: 'WETH/USDC',
    directionsChecked: ['WETH', 'USDC'],
    message: 'no trade size is profitable after the flash premium and DEX fees',
  });

  // 3) Negative route borrowing a non-native token: no gas netting, not profitable, no contract configured.
  const loss = await stub.dryRunReal({ networkName: 'ethereum', pair: 'WETH/USDC', assetSymbol: 'USDC' });
  assert.equal(loss.reason, 'route');
  assert.equal(loss.flashAsset, 'USDC');
  assert.equal(loss.otherAsset, 'WETH');
  assert.equal(loss.amountHuman, '3,000');
  assert.equal(loss.expectedNetProfitHuman, '-0.5');
  assert.equal(loss.expectedNetProfitRaw, '-500000');
  assert.equal(loss.gasNetted, false);
  assert.equal(loss.netAfterGasHuman, null);
  assert.equal(loss.netAfterGasPositive, null);
  assert.equal(loss.profitableBeforeGas, false);
  assert.equal(loss.profitableAfterGas, false);
  assert.equal(loss.contractSimulation, false);
  assert.equal(loss.simulationError, null);
  assert.equal(loss.contractAddress, null);
  assert.match(loss.note, /local AMM estimate only/);

  // 4) Inputs are normalised and validated before run() is called.
  calls.length = 0;
  await stub.dryRunReal({ networkName: 'ethereum', pair: ' weth/usdc ', amountHuman: ' 2.5 ', minProfitHuman: ' 0.001 ', contractAddress: '  ' });
  assert.equal(calls[0].pair, 'WETH/USDC');
  assert.equal(calls[0].amountHuman, '2.5');
  assert.equal(calls[0].minProfitHuman, '0.001');
  assert.equal(calls[0].contractAddress, undefined);
  await assert.rejects(() => stub.dryRunReal({ networkName: 'ethereum', pair: 'WETH/USDC', assetSymbol: 'DOGE' }), /Unknown token/);
  assert.equal(calls.length, 1);

  assertPlainJson(route, 'route view');
  assertPlainJson(loss, 'loss view');
});

test('dryRunReal passes a pinned multi-hop route through and resolves tokens from the path', async () => {
  const calls = [];
  const stub = loadBackendWithFakeReal({
    scan: async () => {
      throw new Error('scan() must not be called by dryRunReal');
    },
    run: async (opts) => {
      calls.push(opts);
      return {
        ok: true,
        mode: 'real-dry-run',
        pair: 'WETH \u2192 USDC \u2192 WBTC \u2192 WETH',
        cycle: true,
        path: ['WETH', 'USDC', 'WBTC', 'WETH'],
        hops: 3,
        flashAsset: 'WETH',
        direction: 'WETH',
        route: {
          first: 'Uniswap V2',
          firstDexId: 'uniswap-v2',
          second: 'PancakeSwap V2',
          secondDexId: 'pancakeswap-v2',
          label: 'Uniswap V2 \u2192 SushiSwap \u2192 PancakeSwap V2',
          hops: 3,
        },
        amount: (10n * E18).toString(),
        out1: (30_000n * E6).toString(),
        out2: ((10_018n * E18) / 1000n).toString(),
        premium: (5n * 10n ** 15n).toString(),
        expectedNetProfit: (13n * 10n ** 15n).toString(),
        minProfit: '0',
        gasCostWei: '900000000000000',
        netAfterGasWei: '12100000000000000',
        premiumBps: 5,
        blockNumber: 21_000_000,
        contractAddress: null,
        executed: false,
      };
    },
  });

  const res = await stub.dryRunReal({ networkName: 'ethereum', route: ' WETH,USDC,WBTC,WETH ' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, 'WETH,USDC,WBTC,WETH', 'the route is trimmed before it reaches run()');
  assert.equal(calls[0].pair, undefined, 'a pinned route must not also pin a pair');

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'route');
  assert.equal(res.pair, 'WETH \u2192 USDC \u2192 WBTC \u2192 WETH');
  assert.equal(res.cycle, true);
  assert.deepEqual(res.path, ['WETH', 'USDC', 'WBTC', 'WETH']);
  assert.equal(res.hops, 3);
  // Tokens come from the path, not from a pair lookup.
  assert.equal(res.flashAsset, 'WETH');
  assert.equal(res.otherAsset, 'USDC');
  assert.equal(res.out1Human, '30,000');
  assert.equal(res.out2Human, '10.018');
  assert.equal(res.route.label, 'Uniswap V2 \u2192 SushiSwap \u2192 PancakeSwap V2');
  assert.equal(res.route.firstDex, 'Uniswap V2');
  assert.equal(res.route.secondDex, 'PancakeSwap V2');
  assert.equal(res.expectedNetProfitHuman, '0.013');
  assert.equal(res.netAfterGasHuman, '0.0121');
  assert.equal(res.profitableAfterGas, true);
  assertPlainJson(res, 'cycle dry-run view');
});

test('dryRunReal only reports profitableAfterGas when gas was actually netted', async () => {
  const stub = loadBackendWithFakeReal({
    scan: async () => {
      throw new Error('scan() must not be called by dryRunReal');
    },
    run: async (opts) => {
      if (opts.assetSymbol === 'USDC') {
        return {
          ok: true,
          mode: 'real-dry-run',
          pair: 'WETH/USDC',
          flashAsset: 'USDC',
          direction: 'Y',
          route: { first: 'Uniswap V2', firstDexId: 'uniswap-v2', second: 'SushiSwap', secondDexId: 'sushiswap' },
          amount: (3_000n * E6).toString(),
          out1: (1n * E18).toString(),
          out2: '3005000000',
          premium: '1500000',
          expectedNetProfit: '5000000', // +5 USDC before gas
          minProfit: '0',
          gasCostWei: '900000000000000',
          netAfterGasWei: null,
          premiumBps: 5,
          blockNumber: 21_000_000,
          contractAddress: null,
          executed: false,
        };
      }
      return {
        ok: true,
        mode: 'real-dry-run',
        pair: 'WETH/USDC',
        flashAsset: 'WETH',
        direction: 'X',
        route: { first: 'SushiSwap', firstDexId: 'sushiswap', second: 'Uniswap V2', secondDexId: 'uniswap-v2' },
        amount: (10n * E18).toString(),
        out1: (30_600n * E6).toString(),
        out2: ((10_0005n * E18) / 10000n).toString(),
        premium: (5n * 10n ** 15n).toString(),
        expectedNetProfit: '500000000000000', // +0.0005 WETH before gas
        minProfit: '0',
        gasCostWei: '900000000000000',
        netAfterGasWei: '-400000000000000', // -0.0004 WETH after gas
        premiumBps: 5,
        blockNumber: 21_000_000,
        contractAddress: null,
        executed: false,
      };
    },
  });

  // Non-wrapped-native positive route: profit before gas, gas paid separately and not netted.
  const nonNative = await stub.dryRunReal({ networkName: 'ethereum', pair: 'WETH/USDC', assetSymbol: 'USDC' });
  assert.equal(nonNative.reason, 'route');
  assert.equal(nonNative.flashAsset, 'USDC');
  assert.equal(nonNative.expectedNetProfitHuman, '5');
  assert.equal(nonNative.expectedNetProfitRaw, '5000000');
  assert.equal(nonNative.gasNetted, false);
  assert.equal(nonNative.netAfterGasHuman, null);
  assert.equal(nonNative.netAfterGasRaw, null);
  assert.equal(nonNative.netAfterGasPositive, null);
  assert.equal(nonNative.profitableBeforeGas, true);
  assert.equal(nonNative.profitableAfterGas, false);
  assert.equal(nonNative.gasCostNativeHuman, '0.0009');
  assert.equal(nonNative.nativeSymbol, 'ETH');

  // Wrapped-native route that is positive before gas but does not cover gas is not "profitable after gas".
  const nativeLossAfter = await stub.dryRunReal({ networkName: 'ethereum', pair: 'WETH/USDC', assetSymbol: 'WETH' });
  assert.equal(nativeLossAfter.reason, 'route');
  assert.equal(nativeLossAfter.flashAsset, 'WETH');
  assert.equal(nativeLossAfter.expectedNetProfitHuman, '0.0005');
  assert.equal(nativeLossAfter.gasNetted, true);
  assert.equal(nativeLossAfter.netAfterGasHuman, '-0.0004');
  assert.equal(nativeLossAfter.netAfterGasPositive, false);
  assert.equal(nativeLossAfter.profitableBeforeGas, true);
  assert.equal(nativeLossAfter.profitableAfterGas, false);

  assertPlainJson(nonNative, 'non-native dry-run view');
  assertPlainJson(nativeLossAfter, 'wrapped-native loss dry-run view');
});

test('dryRunReal trusts real.run gasNetted for non-native assets and exposes converted gas fields', async () => {
  const stub = loadBackendWithFakeReal({
    scan: async () => {
      throw new Error('scan() must not be called by dryRunReal');
    },
    run: async () => ({
      ok: true,
      mode: 'real-dry-run',
      pair: 'WETH/USDC',
      flashAsset: 'USDC',
      flashProvider: 'balancer',
      flashProviderLabel: 'Balancer V2',
      flashFeePercentage: '0',
      flashFeePct: 0,
      direction: 'Y',
      route: { first: 'Uniswap V3 0.05%', firstDexId: 'uniswap-v3-500', second: 'SushiSwap', secondDexId: 'sushiswap' },
      amount: (3_000n * E6).toString(),
      out1: (1n * E18).toString(),
      out2: '3005000000',
      premium: '0',
      expectedNetProfit: '5000000', // +5 USDC after flash fee
      minProfit: '0',
      gasNetted: true,
      gasUnits: '312345',
      gasEstimateSource: 'estimate',
      gasEstimateError: null,
      gasCostWei: '12931053000000000',
      gasCostAsset: '4012345',
      gasCostAssetSource: 'dex-quote',
      gasCostAssetError: null,
      netAfterGasWei: '987655',
      netAfterGasHuman: null,
      profitableBeforeGas: true,
      profitableAfterGas: true,
      feeMode: 'eip1559',
      premiumBps: 5,
      blockNumber: 21_000_000,
      contractAddress: null,
      executed: false,
    }),
  });

  const result = await stub.dryRunReal({ networkName: 'ethereum', pair: 'WETH/USDC', assetSymbol: 'USDC' });
  assert.equal(result.reason, 'route');
  assert.equal(result.flashAsset, 'USDC');
  assert.equal(result.gasNetted, true);
  assert.equal(result.gasCostNativeHuman, '0.01293105');
  assert.equal(result.gasCostAssetHuman, '4.012345');
  assert.equal(result.gasCostAssetSource, 'dex-quote');
  assert.equal(result.gasCostAssetError, null);
  assert.equal(result.gasUnits, '312345');
  assert.equal(result.gasEstimateSource, 'estimate');
  assert.equal(result.gasEstimateError, null);
  assert.equal(result.feeMode, 'eip1559');
  assert.equal(result.netAfterGasHuman, '0.987655');
  assert.equal(result.netAfterGasRaw, '987655');
  assert.equal(result.netAfterGasPositive, true);
  assert.equal(result.profitableBeforeGas, true);
  assert.equal(result.profitableAfterGas, true);
  assertPlainJson(result, 'non-native netted dry-run view');
});

// ---------------------------------------------------------------------------------------------
// Swap watch manager (startWatch / stopWatch / watchStatus) with an injected watcher module
// ---------------------------------------------------------------------------------------------

function fakeWatcherModule({ pools = 2, failDiscovery = false } = {}) {
  const instances = [];
  class FakeSwapWatcher {
    constructor(opts) {
      this.opts = opts;
      this.handlers = {};
      this.running = false;
      this.startedAt = null;
      this.stopped = null;
      this.started = false;
      instances.push(this);
    }
    on(event, fn) {
      (this.handlers[event] ||= []).push(fn);
      return this;
    }
    emit(event, payload) {
      for (const fn of this.handlers[event] || []) fn(payload);
    }
    async start() {
      this.started = true;
      this.running = true;
      this.startedAt = '2026-01-01T00:00:00.000Z';
    }
    async stop(reason) {
      this.running = false;
      this.stopped = reason;
      this.emit('stopped', { reason });
    }
    status() {
      return { running: this.running, pools: this.opts.pools.length, swaps: 0, failures: 0, startedAt: this.startedAt, stopReason: this.stopped };
    }
  }
  return {
    instances,
    watcherModule: {
      SwapWatcher: FakeSwapWatcher,
      async discoverPools() {
        if (failDiscovery) throw new Error('discovery exploded');
        return {
          pools: Array.from({ length: pools }, (_, i) => ({ address: `0xp${i}`, version: 2 })),
          errors: pools === 0 ? [{ pair: 'WETH/USDC', venue: 'uniswap-v2', error: 'no pair' }] : [],
        };
      },
    },
  };
}

test('startWatch discovers pools, starts one watcher and streams events to the callbacks', async () => {
  const { instances, watcherModule } = fakeWatcherModule();
  const events = [];
  const res = await backend.startWatch({
    networkName: 'ethereum',
    pairs: ['WETH/USDC'],
    provider: { fake: true },
    watcherModule,
    onSwap: (swap) => events.push(['swap', swap]),
    onStatus: (status) => events.push(['status', status]),
    onError: (info) => events.push(['failure', info]),
  });

  assert.equal(res.ok, true);
  assert.equal(res.network, 'ethereum');
  assert.deepEqual(res.pairs, ['WETH/USDC']);
  assert.equal(res.pools, 2);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].started, true);
  assert.equal(instances[0].opts.provider.fake, true, 'the injected provider reaches the watcher');

  // Events emitted by the watcher are forwarded to the callbacks.
  instances[0].emit('swap', { kind: 'swap', pair: 'WETH/USDC' });
  instances[0].emit('status', { pools: 2 });
  instances[0].emit('failure', { failures: 1, message: 'rpc down' });
  assert.deepEqual(events, [
    ['swap', { kind: 'swap', pair: 'WETH/USDC' }],
    ['status', { pools: 2 }],
    ['failure', { failures: 1, message: 'rpc down' }],
  ]);

  const status = backend.watchStatus();
  assert.ok(status);
  assert.equal(status.network, 'ethereum');
  assert.equal(status.pools, 2);
  assert.equal(status.status.running, true);
  assertPlainJson(status, 'watch status');

  const stop = await backend.stopWatch();
  assert.equal(stop.ok, true);
  assert.equal(instances[0].stopped, 'user');
  assert.equal(backend.watchStatus(), null, 'no watcher after stop');
  // Stopping twice is a no-op.
  assert.deepEqual(await backend.stopWatch(), { ok: true, running: false });
});

test('startWatch replaces a previous watcher instead of running two', async () => {
  const { instances, watcherModule } = fakeWatcherModule();
  await backend.startWatch({ networkName: 'ethereum', pairs: ['WETH/USDC'], provider: {}, watcherModule });
  await backend.startWatch({ networkName: 'ethereum', pairs: ['WETH/USDC'], provider: {}, watcherModule });
  assert.equal(instances.length, 2);
  assert.equal(instances[0].stopped, 'user', 'the first watcher was stopped by the second start');
  assert.equal(instances[1].running, true);
  await backend.stopWatch();
});

test('startWatch rejects bad pairs before touching the provider and reports empty discovery', async () => {
  const { watcherModule } = fakeWatcherModule();
  let providerTouched = false;
  const provider = new Proxy({}, { get: () => (providerTouched = true) });

  await assert.rejects(
    () => backend.startWatch({ networkName: 'ethereum', pairs: ['WETH/NOPE'], provider, watcherModule }),
    /Unknown|Invalid|NOPE/
  );
  assert.equal(providerTouched, false, 'pair validation happens before any RPC access');
  assert.equal(backend.watchStatus(), null);

  const empty = fakeWatcherModule({ pools: 0 });
  await assert.rejects(
    () => backend.startWatch({ networkName: 'ethereum', pairs: ['WETH/USDC'], provider, watcherModule: empty.watcherModule }),
    /No watchable pools/
  );
  assert.equal(backend.watchStatus(), null, 'a failed start leaves no watcher behind');
});

// ---------------------------------------------------------------------------------------------
// Opportunity sniper manager (startSniper / stopSniper / sniperStatus)
// ---------------------------------------------------------------------------------------------

/** Race a promise against a short timer, always clearing the timer so the test process can exit. */
function waitFor(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Minimal SniperEngine stand-in so the backend wiring can be tested without timers or RPC. */
function fakeSniperModule() {
  const instances = [];
  class FakeSniperEngine {
    constructor(opts) {
      this.opts = opts;
      this.handlers = {};
      this.running = false;
      this.started = false;
      this.stopReason = null;
      instances.push(this);
    }
    on(event, fn) {
      (this.handlers[event] ||= []).push(fn);
      return this;
    }
    emit(event, payload) {
      for (const fn of this.handlers[event] || []) fn(payload);
    }
    async start() {
      this.started = true;
      this.running = true;
    }
    async stop(reason = 'requested') {
      if (this.running) {
        this.running = false;
        this.stopReason = reason;
      }
      this.emit('stopped', { reason: this.stopReason || reason });
    }
    status() {
      return {
        running: this.running,
        network: this.opts.networkName,
        pairs: this.opts.pairs && this.opts.pairs.length ? this.opts.pairs : ['WETH/USDC'],
        readOnly: true,
        stopReason: this.stopReason,
      };
    }
  }
  return { instances, sniperModule: { SniperEngine: FakeSniperEngine } };
}

/** A `real.scan` pair row shaped like src/real.js (see test/sniper.test.js for the engine tests). */
function sniperScanRow({ pair, flashAsset, netAfterGasWei, blockNumber = 500 }) {
  const part = flashAsset === 'WETH' ? 18 : 6;
  const amountIn = 10n * 10n ** BigInt(part);
  const netProfit = 10n ** BigInt(part);
  return {
    pair,
    base: pair.split('/')[0],
    quote: pair.split('/')[1],
    blockNumber,
    direction: 'X',
    flashAsset,
    pools: [{ dex: 'Uniswap V2' }, { dex: 'SushiSwap' }],
    priceGapPct: 0.4,
    flashProvider: 'aave',
    flashProviderLabel: 'Aave V3',
    plan: {
      amountIn: amountIn.toString(),
      premium: '1',
      grossProfit: (netProfit + 1n).toString(),
      netProfit: netProfit.toString(),
      firstDex: 'Uniswap V2',
      firstDexId: 'uniswap-v2',
      secondDex: 'SushiSwap',
      secondDexId: 'sushiswap',
      routeLabel: 'Uniswap V2 \u2192 SushiSwap',
    },
    gasNetted: true,
    gasCostWei: 1000n,
    gasCostAsset: '1',
    netAfterGasWei: netAfterGasWei === undefined ? netProfit / 2n : netAfterGasWei,
    profitableBeforeGas: true,
    profitableAfterGas: true,
    failed: false,
  };
}

test('startSniper forwards engine events, keeps one status snapshot and stopSniper clears it', async () => {
  const { instances, sniperModule } = fakeSniperModule();
  const events = [];
  const res = await backend.startSniper({
    networkName: 'bsc',
    pairs: ['WBNB/USDT'],
    assetSymbol: 'WBNB',
    intervalMs: 5000,
    minNetBps: 10,
    rpcUrl: '  https://bsc.example/rpc  ',
    sniperModule,
    onOpportunity: (opp) => events.push(['opportunity', opp]),
    onStatus: (status) => events.push(['status', status]),
    onError: (info) => events.push(['failure', info]),
    onStop: (info) => events.push(['stopped', info]),
  });

  assert.equal(res.ok, true);
  assert.equal(res.running, true);
  assert.equal(res.network, 'bsc');
  assert.deepEqual(res.pairs, ['WBNB/USDT']);
  assert.equal(res.readOnly, true);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].started, true);
  assert.equal(instances[0].opts.networkName, 'bsc');
  assert.equal(instances[0].opts.assetSymbol, 'WBNB');
  assert.equal(instances[0].opts.minNetBps, 10);
  assert.equal(instances[0].opts.rpcUrl, 'https://bsc.example/rpc', 'surrounding whitespace is trimmed before reaching the engine');

  instances[0].emit('opportunity', { id: '1-1', pair: 'WBNB/USDT', netAfterGasHuman: '0.5' });
  instances[0].emit('status', { cycles: 1, running: true });
  instances[0].emit('failure', { failures: 1, message: 'rpc timeout', cycle: 2 });
  assert.deepEqual(events, [
    ['opportunity', { id: '1-1', pair: 'WBNB/USDT', netAfterGasHuman: '0.5' }],
    ['status', { cycles: 1, running: true }],
    ['failure', { failures: 1, message: 'rpc timeout', cycle: 2 }],
  ]);

  const status = backend.sniperStatus();
  assert.ok(status);
  assert.equal(status.network, 'bsc');
  assert.equal(status.running, true);
  assertPlainJson(status, 'sniper status');

  const stop = await backend.stopSniper();
  assert.equal(stop.ok, true);
  assert.equal(stop.running, false);
  assert.equal(stop.status.running, false);
  assert.equal(instances[0].stopReason, 'user');
  assert.deepEqual(events[events.length - 1], ['stopped', { reason: 'user' }]);
  assert.equal(backend.sniperStatus(), null, 'no sniper after an explicit stop');
  // Stopping twice is a no-op.
  assert.deepEqual(await backend.stopSniper(), { ok: true, running: false, status: null });
});

test('startSniper runs the real engine, reports only positive-after-gas rows and passes scan options', async () => {
  const scanCalls = [];
  const opportunities = [];
  const statuses = [];
  const stops = [];
  let onOpportunity;
  const seen = new Promise((resolve) => {
    onOpportunity = (opp) => {
      opportunities.push(opp);
      resolve();
    };
  });
  const rows = [
    sniperScanRow({ pair: 'WETH/USDC', flashAsset: 'WETH', netAfterGasWei: 10n ** 17n }), // +0.1 WETH after gas
    sniperScanRow({ pair: 'WETH/CBBTC', flashAsset: 'WETH', netAfterGasWei: -5n }), // loses after gas
    { ...sniperScanRow({ pair: 'USDC/CBBTC', flashAsset: 'USDC' }), gasNetted: false, netAfterGasWei: null },
    { ...sniperScanRow({ pair: 'WETH/CBETH', flashAsset: 'WETH' }), failed: true, failureReason: 'RPC timeout' },
  ];
  const res = await backend.startSniper({
    networkName: 'base',
    pairs: ['WETH/USDC', 'WETH/CBBTC'],
    maxAmountHuman: '5',
    minLiquidityUsd: 25000,
    intervalMs: 600000,
    scan: async (opts) => {
      scanCalls.push(opts);
      return rows;
    },
    onOpportunity,
    onStatus: (st) => statuses.push(st),
    onStop: (info) => stops.push(info),
  });

  assert.equal(res.ok, true);
  assert.equal(res.network, 'base');
  assert.equal(res.readOnly, true);
  await waitFor(seen, 3000, 'sniper opportunity event did not arrive');
  assert.equal(scanCalls.length, 1);
  assert.deepEqual(scanCalls[0].pairs, ['WETH/USDC', 'WETH/CBBTC']);
  assert.equal(scanCalls[0].networkName, 'base');
  assert.equal(scanCalls[0].maxAmountHuman, '5');
  assert.equal(scanCalls[0].minLiquidityUsd, 25000);
  assert.equal(scanCalls[0].silent, true);
  assert.equal(typeof scanCalls[0].shouldCancel, 'function');

  assert.equal(opportunities.length, 1, 'losing, non-netted and failed rows never become opportunities');
  const opp = opportunities[0];
  assert.equal(opp.pair, 'WETH/USDC');
  assert.equal(opp.netAfterGasHuman, '0.1');
  assert.equal(opp.readOnly, true);
  assert.deepEqual(opp.stage, {
    network: 'base',
    pair: 'WETH/USDC',
    assetSymbol: 'WETH',
    amountHuman: '10',
    minProfitHuman: '0.5',
    minProfitRaw: (5n * 10n ** 17n).toString(),
  });
  assertPlainJson(opp, 'sniper opportunity');

  // The status snapshot after the first cycle is queryable through the backend singleton.
  const snapshot = backend.sniperStatus();
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.cycles, 1);
  assert.equal(snapshot.opportunities, 1);
  assert.equal(snapshot.feed.length, 1);
  assert.equal(snapshot.lastSummary.profitableRows, 1);
  assert.ok(statuses.length >= 1);

  const stop = await backend.stopSniper();
  assert.equal(stop.ok, true);
  assert.equal(stop.status.stopReason, 'user');
  assert.equal(backend.sniperStatus(), null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(stops, [{ reason: 'user' }]);
});

test('startSniper replaces a previous loop but a validation error leaves the running loop alive', async () => {
  const { instances, sniperModule } = fakeSniperModule();
  await backend.startSniper({ networkName: 'ethereum', pairs: ['WETH/USDC'], sniperModule });
  await backend.startSniper({ networkName: 'arbitrum', pairs: ['WETH/USDC'], sniperModule });
  assert.equal(instances.length, 2);
  assert.equal(instances[0].stopReason, 'user', 'the first loop was stopped by the second start');
  assert.equal(instances[1].running, true);
  assert.equal(backend.sniperStatus().network, 'arbitrum');

  // A bad pair is rejected by the real SniperEngine constructor before the previous loop is stopped.
  await assert.rejects(
    () => backend.startSniper({ networkName: 'base', pairs: ['WETH/NOPE'], sniperModule: require('../src/sniper') }),
    /Unknown|Invalid|NOPE/
  );
  assert.equal(instances.length, 2, 'no engine was constructed for the rejected start');
  assert.equal(instances[1].running, true, 'the healthy loop keeps running after a rejected start');
  assert.equal(backend.sniperStatus().network, 'arbitrum');
  await backend.stopSniper();
});

test('sniperStatus keeps the final circuit-breaker snapshot queryable and masks RPC URLs', async () => {
  const failures = [];
  let stoppedInfo = null;
  const stopped = new Promise((resolve) => {
    Promise.resolve(
      backend.startSniper({
        networkName: 'base',
        pairs: ['WETH/USDC'],
        maxConsecutiveFailures: 2,
        intervalMs: 2000,
        scan: async () => {
          throw new Error('could not reach https://mainnet.base.org/v1/SECRET-API-KEY?token=abc');
        },
        onError: (info) => failures.push(info),
        onStop: (info) => {
          stoppedInfo = info;
          resolve();
        },
      })
    ).catch((err) => {
      stoppedInfo = { reason: `start failed: ${err.message}` };
      resolve();
    });
  });
  await waitFor(stopped, 8000, 'circuit breaker did not trip in time');

  assert.deepEqual(stoppedInfo, { reason: 'circuit-breaker' });
  assert.equal(failures.length, 2);
  assert.equal(failures[0].failures, 1);
  assert.equal(failures[1].failures, 2);
  assert.ok(!failures[1].message.includes('SECRET-API-KEY'), 'RPC URLs (and their keys) are masked in failure text');

  const snapshot = backend.sniperStatus();
  assert.ok(snapshot, 'the final snapshot stays queryable after the circuit breaker stops the loop');
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.stopReason, 'circuit-breaker');
  assert.equal(snapshot.cycles, 2);
  assert.equal(snapshot.scansOk, 0);
  assert.equal(snapshot.scansFailed, 2);
  assert.ok(!String(snapshot.lastError).includes('SECRET-API-KEY'));
  assertPlainJson(snapshot, 'circuit-breaker sniper snapshot');

  const stop = await backend.stopSniper();
  assert.equal(stop.status.stopReason, 'circuit-breaker');
  assert.equal(backend.sniperStatus(), null);
});

// ---------------------------------------------------------------------------------------------
// Read-only liquidation scan wrapper (scanLiquidations) with an injected scanner module
// ---------------------------------------------------------------------------------------------

function fakeLiquidationsModule({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    liquidationsModule: {
      async scanLiquidations(opts) {
        calls.push(opts);
        if (fail) throw new Error('scanner exploded');
        opts.onProgress?.({ stage: 'connect' });
        opts.onProgress?.({ stage: 'estimate' });
        return {
          network: opts.networkName,
          candidates: 1,
          positions: [],
          errors: [],
          caveats: ['read-only'],
          discovery: null,
        };
      },
    },
  };
}

test('scanLiquidations forwards options to the injected scanner and streams progress', async () => {
  const { calls, liquidationsModule } = fakeLiquidationsModule();
  const progress = [];
  const provider = { fake: true };
  const result = await backend.scanLiquidations({
    networkName: 'base',
    provider,
    liquidationsModule,
    user: '0x' + '11'.repeat(20),
    windowBlocks: 500,
    minHealthFactor: '1.2',
    maxCandidates: 42,
    onProgress: (p) => progress.push(p.stage),
  });

  assert.equal(result.network, 'base');
  assert.equal(calls.length, 1);
  const opts = calls[0];
  assert.equal(opts.networkName, 'base');
  assert.equal(opts.provider, provider, 'the injected provider reaches the scanner');
  assert.equal(opts.user, '0x' + '11'.repeat(20));
  assert.equal(opts.windowBlocks, 500);
  assert.equal(opts.minHealthFactor, '1.2');
  assert.equal(opts.maxCandidates, 42);
  assert.deepEqual(progress, ['connect', 'estimate']);
  assertPlainJson(result, 'liquidation scan result');
});

test('scanLiquidations defaults to the configured network and propagates scanner errors', async () => {
  const ok = fakeLiquidationsModule();
  const res = await backend.scanLiquidations({ provider: {}, liquidationsModule: ok.liquidationsModule });
  assert.equal(res.network, 'base', 'no network name falls back to the configured default (Base)');

  const bad = fakeLiquidationsModule({ fail: true });
  await assert.rejects(
    () => backend.scanLiquidations({ networkName: 'base', provider: {}, liquidationsModule: bad.liquidationsModule }),
    /scanner exploded/
  );
});

test('scanLiquidations rejects unknown networks before any provider work', async () => {
  let touched = false;
  const provider = new Proxy({}, { get: () => (touched = true) });
  await assert.rejects(
    () => backend.scanLiquidations({ networkName: 'nope', provider }),
    /Unknown|Invalid|nope/
  );
  assert.equal(touched, false, 'network resolution happens before any RPC access');
});

// ---------------------------------------------------------------------------------------------
// Sepolia testnet helpers: fake JSON-RPC provider + fake MetaMask bridge
// ---------------------------------------------------------------------------------------------

const IFACE = new ethers.Interface([
  'function getPool() view returns (address)',
  'function owner() view returns (address)',
  'function POOL() view returns (address)',
  'function ADDRESSES_PROVIDER() view returns (address)',
  'function isRouterAllowed(address) view returns (bool)',
  'function balanceOf(address) view returns (uint256)',
]);

/**
 * Minimal stand-in for an ethers provider covering exactly what app/backend.js reads:
 * eth_call for the contract / provider / ERC20 views, getCode, getBalance, getBlock, getFeeData,
 * estimateGas, waitForTransaction and getTransactionReceipt. Nothing touches the network.
 * Defaults to Sepolia; pass `network: 'base'` (or any network id) for another configured network.
 */
function makeFakeProvider(opts = {}) {
  const receipts = opts.receipts || {};
  const tokenBalances = opts.tokenBalances || {};
  const contractAddress = opts.contractAddress || CONTRACT;
  const net = opts.network ? getNetwork(opts.network) : SEPOLIA;
  const routerAddresses = enabledVenues(net).map((d) => d.router.toLowerCase());
  const disallowed = new Set((opts.disallowedRouters || []).map((r) => String(r).toLowerCase()));
  const calls = [];
  return {
    calls,
    async call(tx) {
      calls.push(tx);
      const data = String(tx.data || '');
      const selector = data.slice(0, 10);
      const to = String(tx.to || '').toLowerCase();

      if (selector === IFACE.getFunction('getPool()').selector && to === net.aave.addressesProvider.toLowerCase()) {
        return IFACE.encodeFunctionResult('getPool()', [opts.poolFromProvider || net.aave.pool]);
      }
      if (selector === IFACE.getFunction('balanceOf(address)').selector) {
        const symbol = Object.keys(net.tokens).find((s) => net.tokens[s].address.toLowerCase() === to);
        if (symbol) return IFACE.encodeFunctionResult('balanceOf(address)', [BigInt(tokenBalances[symbol] ?? 0n)]);
      }
      if (to === contractAddress.toLowerCase() && opts.contractCode !== false) {
        if (selector === IFACE.getFunction('owner()').selector) {
          if (opts.ownerError) throw new Error(opts.ownerError);
          return IFACE.encodeFunctionResult('owner()', [opts.owner || ACCOUNT]);
        }
        if (selector === IFACE.getFunction('POOL()').selector) {
          if (opts.poolError) throw new Error(opts.poolError);
          return IFACE.encodeFunctionResult('POOL()', [opts.pool || net.aave.pool]);
        }
        if (selector === IFACE.getFunction('ADDRESSES_PROVIDER()').selector) {
          return IFACE.encodeFunctionResult('ADDRESSES_PROVIDER()', [opts.addressesProvider || net.aave.addressesProvider]);
        }
        if (selector === IFACE.getFunction('isRouterAllowed(address)').selector) {
          if (opts.routerCheckError) throw new Error(opts.routerCheckError);
          const [router] = IFACE.decodeFunctionData('isRouterAllowed(address)', data);
          const allowed = typeof opts.isRouterAllowed === 'function'
            ? Boolean(opts.isRouterAllowed(String(router)))
            : !disallowed.has(String(router).toLowerCase());
          return IFACE.encodeFunctionResult('isRouterAllowed(address)', [allowed]);
        }
      }
      throw new Error(`fake provider: unexpected eth_call to ${tx.to} (${selector})`);
    },
    async getCode(address) {
      if (opts.getCodeError) throw new Error(opts.getCodeError);
      const target = String(address).toLowerCase();
      if (target === contractAddress.toLowerCase() && opts.contractCode !== false) return '0x6080604052';
      if (!opts.noRouterCode && routerAddresses.includes(target)) return '0x6080604052';
      return '0x';
    },
    async getBalance() {
      return opts.ethBalance ?? 250_000_000_000_000_000n; // 0.25 ETH
    },
    async getBlock() {
      return { number: opts.blockNumber ?? 6_500_123, timestamp: 1_760_000_000 };
    },
    async getFeeData() {
      return { maxFeePerGas: opts.gasPrice ?? GAS_PRICE, gasPrice: opts.gasPrice ?? GAS_PRICE };
    },
    async estimateGas() {
      return opts.gasEstimate ?? 900_000n;
    },
    async waitForTransaction(hash) {
      const r = receipts[hash];
      if (r === undefined) return null;
      if (r instanceof Error) throw r;
      return r;
    },
    async getTransactionReceipt(hash) {
      return receipts[hash] ?? null;
    },
  };
}

function makeFakeBridge({ hash = TX(1), error = null } = {}) {
  const calls = [];
  return {
    calls,
    status: { account: ACCOUNT, chainId: 11155111, running: true, browserConnected: true, pending: false, provider: 'MetaMask' },
    getStatus() {
      return this.status;
    },
    async connect(opts) {
      calls.push({ method: 'connect', opts });
      if (error) throw error;
      return { account: ACCOUNT, chainId: opts.chainId };
    },
    async sendTransaction(tx) {
      calls.push({ method: 'sendTransaction', tx });
      if (error) throw error;
      return hash;
    },
  };
}

function successReceipt(overrides = {}) {
  return { status: 1, gasUsed: 210_000n, gasPrice: GAS_PRICE, blockNumber: 6_500_100, logs: [], ...overrides };
}

const ARTIFACT = loadArtifact({ quiet: true });

/** Encodes a real ArbExecuted log so backend._parseArbEvent has to decode actual event data. */
function arbExecutedLog({ asset, amount, premium, profit }) {
  const iface = new ethers.Interface(ARTIFACT.abi);
  const encoded = iface.encodeEventLog(iface.getEvent('ArbExecuted'), [asset, amount, premium, profit]);
  return { address: CONTRACT, topics: encoded.topics, data: encoded.data };
}

function seedState(dir, { contractAddress = null, history = [], networkId = 'sepolia' } = {}) {
  testnetState.saveState(dir, { contractAddress, history }, networkId);
}

const ONE_ETH = 1_000_000_000_000_000_000n;

// ---------------------------------------------------------------------------------------------
// Sepolia testnet: connect + view
// ---------------------------------------------------------------------------------------------

test('connectTestnet asks the bridge for Sepolia and maps wallet errors', async () => {
  const bridge = makeFakeBridge();
  const res = await backend.connectTestnet({ bridge });
  assert.deepEqual(res, { ok: true, account: ACCOUNT, chainId: 11155111 });
  assert.equal(bridge.calls.length, 1);
  assert.deepEqual(bridge.calls[0].opts, {
    chainId: 11155111,
    chainName: 'Sepolia',
    nativeSymbol: 'ETH',
    rpcUrl: resolveRpc(SEPOLIA),
    explorerUrl: 'https://sepolia.etherscan.io/',
  });

  await assert.rejects(() => backend.connectTestnet({}), /Wallet bridge is not available/);

  const rejected = makeFakeBridge({ error: Object.assign(new Error('User rejected the request.'), { code: 4001 }) });
  await assert.rejects(() => backend.connectTestnet({ bridge: rejected }), /^Error: Request rejected in MetaMask\. Nothing was sent\.$/);

  const noAccount = makeFakeBridge({ error: Object.assign(new Error('MetaMask did not return an account.'), { code: 'NO_ACCOUNT' }) });
  await assert.rejects(() => backend.connectTestnet({ bridge: noAccount }), /MetaMask did not return an account/);

  // _walletError message mapping
  assert.equal(backend._walletErrorMessage({ code: 4001 }), 'Request rejected in MetaMask. Nothing was sent.');
  assert.equal(backend._walletErrorMessage(new Error('user denied transaction signature')), 'Request rejected in MetaMask. Nothing was sent.');
  assert.equal(backend._walletErrorMessage({ code: 'NOT_CONNECTED' }), 'Connect MetaMask first.');
  assert.equal(
    backend._walletErrorMessage(new Error('No matching key. The requested account has not been authorized.')),
    'MetaMask is not authorised for this account yet. Click "Connect MetaMask" and approve the request.'
  );
  assert.equal(backend._walletErrorMessage(new Error('something else')), 'something else');
});

test('getTestnetView works offline: no account, no RPC, empty history, no fake P&L', async () => {
  const dir = tempDir();
  try {
    const view = await backend.getTestnetView({ stateDir: dir, wallet: {}, provider: null });
    assert.equal(view.ok, true);
    assert.equal(view.mode, 'testnet');
    assert.equal(view.network.id, 'sepolia');
    assert.equal(view.network.label, 'Sepolia Testnet');
    assert.equal(view.network.chainId, 11155111);
    assert.equal(view.network.testnet, true);
    assert.equal(view.network.nativeSymbol, 'ETH');
    assert.equal(view.network.wrappedSymbol, 'WETH');
    assert.equal(view.network.rpc, resolveRpc(SEPOLIA));
    assert.equal(view.network.explorerTx, 'https://sepolia.etherscan.io/tx/');
    assert.equal(view.network.explorerAddress, 'https://sepolia.etherscan.io/address/');
    assert.equal(view.network.aave.pool, SEPOLIA.aave.pool);
    assert.equal(view.network.aave.faucet, SEPOLIA.aave.faucet);
    assert.equal(view.network.faucets.length, 3);
    assert.ok(view.network.faucets.every((f) => /^https:\/\//.test(f.url)));
    assert.deepEqual(view.network.pairs, ['WETH/USDC', 'WETH/USDT', 'USDC/USDT', 'USDC/DAI', 'USDT/LINK', 'DAI/AAVE']);
    assert.equal(view.network.tokens.length, 7);
    assert.equal(view.network.tokens.find((t) => t.symbol === 'WETH').wrappedNative, true);

    assert.equal(view.rpcError, null);
    assert.equal(view.blockNumber, null);
    assert.equal(view.gasPriceText, null);
    assert.deepEqual(view.wallet, {
      connected: false,
      account: null,
      chainId: null,
      chainOk: null,
      bridge: { running: false, browserConnected: false, pending: false, provider: null },
    });

    assert.equal(view.contract.address, null);
    assert.equal(view.contract.deployed, false);
    assert.equal(view.contract.explorerUrl, null);

    // Native + every configured token; balances are null (UI shows an em dash, never 0 or NaN).
    assert.equal(view.balances.length, 1 + Object.keys(SEPOLIA.tokens).length);
    assert.deepEqual(view.balances[0], {
      symbol: 'ETH',
      name: 'Sepolia Ether',
      address: null,
      decimals: 18,
      isNative: true,
      wrappedNative: false,
      mintable: false,
      faucetAmount: null,
      raw: null,
      human: null,
    });
    for (const b of view.balances.slice(1)) {
      assert.equal(b.isNative, false);
      assert.equal(b.raw, null);
      assert.equal(b.human, null);
      assert.equal(b.address, SEPOLIA.tokens[b.symbol].address);
    }
    const weth = view.balances.find((b) => b.symbol === 'WETH');
    assert.equal(weth.wrappedNative, true);
    assert.equal(weth.mintable, false);
    const usdc = view.balances.find((b) => b.symbol === 'USDC');
    assert.equal(usdc.mintable, true);
    assert.equal(usdc.faucetAmount, '1000');
    assert.equal(view.balances.find((b) => b.symbol === 'WBTC').faucetAmount, '0.5');

    // No confirmed arbitrage yet: primary P&L is null (never a fake 0.00), gas spent is zero.
    assert.equal(view.pnl.primary, null);
    assert.equal(view.pnl.tradeCount, 0);
    assert.equal(view.pnl.pendingCount, 0);
    assert.deepEqual(view.pnl.byAsset, []);
    assert.equal(view.pnl.gasSpent.raw, '0');
    assert.equal(view.pnl.gasSpent.symbol, 'ETH');
    assert.deepEqual(view.history, []);
    assert.equal(view.stateFile, path.join(dir, 'testnet-sepolia.json'));
    assertPlainJson(view, 'offline testnet view');

    // An invalid account in the wallet status is ignored instead of being passed through.
    const junk = await backend.getTestnetView({ stateDir: dir, wallet: { account: 'not-an-address', chainId: '11155111' }, provider: null });
    assert.equal(junk.wallet.connected, false);
    assert.equal(junk.wallet.account, null);
    assert.equal(junk.wallet.chainOk, true);

    // Live networks use the same view model, report mode 'live' and keep a separate state file.
    const baseView = await backend.getTestnetView({ stateDir: dir, wallet: {}, provider: null, networkName: 'base' });
    assert.equal(baseView.ok, true);
    assert.equal(baseView.mode, 'live');
    assert.equal(baseView.network.id, 'base');
    assert.equal(baseView.network.label, 'Base');
    assert.equal(baseView.network.chainId, 8453);
    assert.equal(baseView.network.testnet, false);
    assert.equal(baseView.network.mode, 'live');
    assert.equal(baseView.network.tradeEnabled, true);
    assert.equal(baseView.network.explorerName, 'Basescan');
    assert.equal(baseView.network.explorerAddress, 'https://basescan.org/address/');
    assert.equal(baseView.network.explorerBlock, 'https://basescan.org/block/');
    assert.equal(baseView.network.nativeSymbol, 'ETH');
    assert.equal(baseView.network.wrappedSymbol, 'WETH');
    assert.equal(baseView.network.aave.pool, getNetwork('base').aave.pool);
    assert.equal(baseView.network.faucets.length, 0);
    assert.deepEqual(baseView.network.pairs, ['WETH/USDC', 'WETH/CBBTC', 'USDC/CBBTC', 'WETH/CBETH', 'USDC/EURC']);
    assert.equal(baseView.stateFile, path.join(dir, 'live-base.json'));
    assert.equal(baseView.contract.address, null);
    assert.deepEqual(baseView.history, [], 'Sepolia state must not leak into the Base view');
    assert.equal(baseView.balances.length, 1 + Object.keys(getNetwork('base').tokens).length);
    assert.equal(baseView.balances[0].symbol, 'ETH');
    assert.equal(baseView.balances[0].name, 'Base ETH');
    assert.ok(baseView.balances.every((b) => b.mintable === false), 'live tokens have no faucet');
    assert.equal(baseView.balances.find((b) => b.symbol === 'CBBTC').decimals, 8);
    assertPlainJson(baseView, 'offline live view');

    // The state written for Sepolia stays in testnet-sepolia.json only.
    seedState(dir, { contractAddress: CONTRACT });
    const sepoliaAfter = await backend.getTestnetView({ stateDir: dir, wallet: {}, provider: null });
    assert.equal(sepoliaAfter.contract.address, CONTRACT);
    const baseStillEmpty = await backend.getTestnetView({ stateDir: dir, wallet: {}, provider: null, networkName: 'base' });
    assert.equal(baseStillEmpty.contract.address, null);

    await assert.rejects(() => backend.getTestnetView({ stateDir: dir, provider: null, networkName: 'nope' }), /Unknown network/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Sepolia testnet: deploy contract
// ---------------------------------------------------------------------------------------------

test('deployTestnetContract sends a contract-creation tx, verifies the deployment and persists it', async () => {
  const dir = tempDir();
  try {
    const txHash = TX(1);
    const provider = makeFakeProvider({
      receipts: { [txHash]: successReceipt({ gasUsed: 210_000n, contractAddress: CONTRACT, blockNumber: 6_500_100 }) },
      ethBalance: 250_000_000_000_000_000n,
    });
    const bridge = makeFakeBridge({ hash: txHash });

    const res = await backend.deployTestnetContract({ bridge, account: ACCOUNT, stateDir: dir, provider });
    assert.equal(bridge.calls.length, 1);
    const tx = bridge.calls[0].tx;
    assert.equal(tx.from, ACCOUNT);
    assert.equal(tx.to, undefined, 'contract creation must not have a "to" field');
    assert.equal(tx.value, undefined);
    assert.match(tx.data, /^0x[0-9a-f]+$/);
    // Deployment data = artifact bytecode + ABI-encoded (PoolAddressesProvider, initialRouters[]).
    const bytecodeHex = ARTIFACT.bytecode.toLowerCase();
    const dataHex = tx.data.toLowerCase();
    assert.ok(dataHex.startsWith(bytecodeHex), 'deployment tx must start with the artifact bytecode');
    const encodedArgs = '0x' + dataHex.slice(bytecodeHex.length);
    const [ctorProvider, ctorRouters] = ethers.AbiCoder.defaultAbiCoder().decode(
      ['address', 'address[]'],
      encodedArgs
    );
    assert.equal(ctorProvider.toLowerCase(), SEPOLIA.aave.addressesProvider.toLowerCase());
    assert.deepEqual(
      ctorRouters.map((r) => r.toLowerCase()),
      enabledVenues(SEPOLIA).map((d) => d.router.toLowerCase()),
      'constructor whitelists every enabled V2/V3 router exactly once'
    );
    assert.ok(tx.gas > 900_000n, 'gas limit includes a safety buffer over the estimate');
    // The provider sanity check (getPool) was performed before asking for a signature.
    assert.ok(provider.calls.some((c) => String(c.to).toLowerCase() === SEPOLIA.aave.addressesProvider.toLowerCase()));

    const feeRaw = 210_000n * GAS_PRICE;
    assert.deepEqual(res, {
      ok: true,
      pending: false,
      mode: 'testnet',
      network: {
        id: 'sepolia',
        label: 'Sepolia Testnet',
        chainId: 11155111,
        nativeSymbol: 'ETH',
        explorerTx: 'https://sepolia.etherscan.io/tx/',
        testnet: true,
        mode: 'testnet',
        tradeEnabled: true,
      },
      txHash,
      explorerUrl: `${SEPOLIA.explorerTx}${txHash}`,
      status: 'success',
      error: null,
      contractAddress: CONTRACT,
      owner: ACCOUNT,
      pool: SEPOLIA.aave.pool,
      ownerMatches: true,
      poolMatches: true,
      feeHuman: fmtAmount(feeRaw, 18, { maxFrac: 8 }),
      nativeSymbol: 'ETH',
      blockNumber: 6_500_100,
    });
    assert.equal(res.feeHuman, '0.00021');
    assertPlainJson(res, 'deploy result');

    // Persisted: contract address + a confirmed deploy receipt in the history.
    const loaded = testnetState.loadState(dir);
    assert.equal(loaded.state.contractAddress, CONTRACT);
    assert.equal(loaded.state.history.length, 1);
    const entry = loaded.state.history[0];
    assert.equal(entry.type, 'deploy');
    assert.equal(entry.status, 'success');
    assert.equal(entry.txHash, txHash);
    assert.equal(entry.contractAddress, CONTRACT);
    assert.equal(entry.owner, ACCOUNT);
    assert.equal(entry.pool, SEPOLIA.aave.pool);
    assert.equal(entry.gasUsed, '210000');
    assert.equal(entry.feeRaw, feeRaw.toString());
    assert.equal(entry.blockNumber, 6_500_100);
    assert.match(entry.id, /^deploy-/);

    // Full view with the same provider: contract verified, owner/wallet match, real balances, no trades yet.
    const view = await backend.getTestnetView({
      stateDir: dir,
      provider: makeFakeProvider({
        receipts: { [txHash]: successReceipt({ gasUsed: 210_000n, contractAddress: CONTRACT, blockNumber: 6_500_100 }) },
        tokenBalances: { USDC: 1_000_000_000n, WETH: 50_000_000_000_000_000n },
      }),
      wallet: { account: ACCOUNT, chainId: 11155111, running: true, browserConnected: true },
    });
    assert.equal(view.wallet.connected, true);
    assert.equal(view.wallet.chainOk, true);
    assert.equal(view.blockNumber, 6_500_123);
    assert.equal(view.gasPriceText, '1.00 gwei');
    assert.equal(view.contract.address, CONTRACT);
    assert.equal(view.contract.deployed, true);
    assert.equal(view.contract.owner, ACCOUNT);
    assert.equal(view.contract.ownerMatches, true);
    assert.equal(view.contract.pool, SEPOLIA.aave.pool);
    assert.equal(view.contract.poolMatches, true);
    assert.equal(view.contract.addressesProvider, SEPOLIA.aave.addressesProvider);
    assert.equal(view.contract.providerMatches, true);
    assert.equal(view.contract.explorerUrl, `${SEPOLIA.explorerAddress}${CONTRACT}`);
    assert.equal(view.contract.error, null);

    const native = view.balances.find((b) => b.isNative);
    assert.equal(native.human, '0.25');
    assert.equal(native.raw, '250000000000000000');
    assert.equal(view.balances.find((b) => b.symbol === 'USDC').human, '1,000');
    assert.equal(view.balances.find((b) => b.symbol === 'WETH').human, '0.05');
    assert.equal(view.balances.find((b) => b.symbol === 'DAI').human, '0');

    // Gas spent is tracked for every confirmed transaction; still no arbitrage trade yet.
    assert.equal(view.pnl.tradeCount, 0);
    assert.equal(view.pnl.primary, null);
    assert.equal(view.pnl.gasSpent.raw, feeRaw.toString());
    assert.equal(view.pnl.gasSpent.human, '0.00021');
    assert.equal(view.history.length, 1);
    assert.equal(view.history[0].title, 'FlashLoanArbitrage deployed');
    assert.equal(view.history[0].statusLabel, 'Confirmed');
    assert.equal(view.history[0].explorerUrl, `${SEPOLIA.explorerTx}${txHash}`);
    assert.equal(view.history[0].feeHuman, '0.00021');
    assertPlainJson(view, 'deployed testnet view');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deployTestnetContract refuses before sending when the wallet or Aave provider is not right', async () => {
  const dir = tempDir();
  try {
    await assert.rejects(() => backend.deployTestnetContract({ bridge: makeFakeBridge(), account: null, stateDir: dir, provider: null }), /Connect MetaMask first/);

    // Aave PoolAddressesProvider.getPool() disagrees with the configured Pool: refuse to deploy.
    const wrongPool = makeFakeProvider({ poolFromProvider: OTHER_ACCOUNT });
    const bridgeA = makeFakeBridge();
    await assert.rejects(
      () => backend.deployTestnetContract({ bridge: bridgeA, account: ACCOUNT, stateDir: dir, provider: wrongPool }),
      /does not match the configured Sepolia Pool; refusing to deploy/
    );
    assert.equal(bridgeA.calls.length, 0);
    assert.deepEqual(testnetState.loadState(dir).state.history, []);

    // No ETH for gas.
    const noGas = makeFakeProvider({ ethBalance: 0n });
    const bridgeB = makeFakeBridge();
    await assert.rejects(
      () => backend.deployTestnetContract({ bridge: bridgeB, account: ACCOUNT, stateDir: dir, provider: noGas }),
      /has no ETH for deployment gas\. Use a Sepolia faucet first\./
    );
    assert.equal(bridgeB.calls.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deployTestnetContract records pending / rejected / reverted deployments honestly', async () => {
  const dir = tempDir();
  try {
    // 1) Pending: MetaMask returned a hash but there is no receipt yet.
    const txPending = TX(2);
    const pendingProvider = makeFakeProvider({ receipts: {} });
    const pending = await backend.deployTestnetContract({ bridge: makeFakeBridge({ hash: txPending }), account: ACCOUNT, stateDir: dir, provider: pendingProvider });
    assert.deepEqual(pending, { ok: true, pending: true, mode: 'testnet', txHash: txPending, explorerUrl: `${SEPOLIA.explorerTx}${txPending}`, status: 'pending' });
    let state = testnetState.loadState(dir).state;
    assert.equal(state.contractAddress, null, 'address is only saved after on-chain verification');
    assert.equal(state.history.length, 1);
    assert.equal(state.history[0].status, 'pending');
    assert.equal(state.history[0].txHash, txPending);

    // Once the receipt is mined, a refresh reconciles the pending entry and saves the verified address.
    const receipt = successReceipt({ contractAddress: CONTRACT, gasUsed: 150_000n, blockNumber: 6_500_200 });
    const view = await backend.getTestnetView({
      stateDir: dir,
      provider: makeFakeProvider({ receipts: { [txPending]: receipt } }),
      wallet: { account: ACCOUNT, chainId: 11155111 },
    });
    state = testnetState.loadState(dir).state;
    assert.equal(state.contractAddress, CONTRACT);
    assert.equal(state.history[0].status, 'success');
    assert.equal(state.history[0].feeRaw, (150_000n * GAS_PRICE).toString());
    // The same getTestnetView call must reload state after reconciling: verified address + history show up now.
    assert.equal(view.contract.address, CONTRACT);
    assert.equal(view.contract.deployed, true);
    assert.equal(view.contract.owner, ACCOUNT);
    assert.equal(view.contract.pool, SEPOLIA.aave.pool);
    assert.equal(view.history.length, 1);
    assert.equal(view.history[0].status, 'success');
    assert.equal(view.history[0].statusLabel, 'Confirmed');
    assert.equal(view.history[0].txHash, txPending);
    assert.equal(view.history[0].contractAddress, CONTRACT);
    assert.equal(view.pnl.gasSpent.raw, (150_000n * GAS_PRICE).toString());
    assert.equal(view.pnl.pendingCount, 0);

    // 2) Rejected in MetaMask: recorded as "Not sent" with no tx hash, the previous contract stays saved.
    const dir2 = tempDir();
    try {
      seedState(dir2, { contractAddress: CONTRACT });
      const rejecting = makeFakeBridge({ error: Object.assign(new Error('User rejected the request.'), { code: 4001 }) });
      await assert.rejects(
        () => backend.deployTestnetContract({ bridge: rejecting, account: ACCOUNT, stateDir: dir2, provider: makeFakeProvider() }),
        /^Error: Request rejected in MetaMask\. Nothing was sent\.$/
      );
      const after = testnetState.loadState(dir2).state;
      assert.equal(after.contractAddress, CONTRACT);
      assert.equal(after.history.length, 1);
      assert.equal(after.history[0].status, 'failed');
      assert.equal(after.history[0].txHash, undefined);
      assert.match(after.history[0].error, /Request rejected in MetaMask/);
      const v = await backend.getTestnetView({ stateDir: dir2, provider: null, wallet: {} });
      assert.equal(v.history[0].statusLabel, 'Not sent');
      assert.equal(v.history[0].feeHuman, null);
      assert.equal(v.pnl.gasSpent.raw, '0');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // 3) Deploy tx reverted on-chain: only gas is spent, no contract address is saved.
    const dir3 = tempDir();
    try {
      const txRevert = TX(3);
      const provider = makeFakeProvider({
        receipts: { [txRevert]: { status: 0, gasUsed: 120_000n, gasPrice: GAS_PRICE, blockNumber: 6_500_300, contractAddress: null, logs: [] } },
      });
      const res = await backend.deployTestnetContract({ bridge: makeFakeBridge({ hash: txRevert }), account: ACCOUNT, stateDir: dir3, provider });
      assert.equal(res.ok, true);
      assert.equal(res.pending, false);
      assert.equal(res.status, 'reverted');
      assert.equal(res.error, 'Deployment transaction reverted on-chain.');
      assert.equal(res.contractAddress, null);
      assert.equal(res.owner, null);
      assert.equal(res.feeHuman, fmtAmount(120_000n * GAS_PRICE, 18, { maxFrac: 8 }));
      const st = testnetState.loadState(dir3).state;
      assert.equal(st.contractAddress, null);
      assert.equal(st.history[0].status, 'reverted');
      assert.equal(st.history[0].error, 'Deployment transaction reverted on-chain.');
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }

    // 4) Receipt claims success but there is no code at the address: not verified, not saved.
    const dir4 = tempDir();
    try {
      const txNoCode = TX(4);
      const provider = makeFakeProvider({
        contractCode: false,
        receipts: { [txNoCode]: successReceipt({ contractAddress: CONTRACT, gasUsed: 100_000n }) },
      });
      const res = await backend.deployTestnetContract({ bridge: makeFakeBridge({ hash: txNoCode }), account: ACCOUNT, stateDir: dir4, provider });
      assert.equal(res.status, 'failed');
      assert.equal(res.error, 'No contract code found at the deployed address.');
      assert.equal(res.contractAddress, null);
      assert.equal(res.owner, null);
      assert.equal(res.pool, null);
      assert.equal(res.ownerMatches, null);
      assert.equal(res.poolMatches, null);
      const st = testnetState.loadState(dir4).state;
      assert.equal(st.contractAddress, null);
      assert.equal(st.history[0].status, 'failed');
      assert.equal(st.history[0].txHash, txNoCode);
      assert.equal(st.history[0].owner, undefined);
      assert.equal(st.history[0].pool, undefined);
      assert.equal(st.history[0].error, 'No contract code found at the deployed address.');
      const v4 = await backend.getTestnetView({ stateDir: dir4, provider: null, wallet: {} });
      assert.equal(v4.contract.address, null);
      assert.equal(v4.history[0].statusLabel, 'Verification failed');
      assert.equal(v4.history[0].title, 'Contract deployment not verified');
      assert.equal(v4.history[0].explorerUrl, `${SEPOLIA.explorerTx}${txNoCode}`);
    } finally {
      fs.rmSync(dir4, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Sepolia testnet: faucet + wrap
// ---------------------------------------------------------------------------------------------

test('mintTestnetToken encodes the Aave faucet mint and records the receipt; pending entries reconcile later', async () => {
  const dir = tempDir();
  try {
    await assert.rejects(() => backend.mintTestnetToken({ bridge: makeFakeBridge(), account: null, stateDir: dir, provider: null }), /Connect MetaMask first/);
    await assert.rejects(() => backend.mintTestnetToken({ bridge: makeFakeBridge(), account: ACCOUNT, stateDir: dir, provider: null, symbol: 'DOGE' }), /Unknown token/);
    await assert.rejects(
      () => backend.mintTestnetToken({ bridge: makeFakeBridge(), account: ACCOUNT, stateDir: dir, provider: null, symbol: 'WETH' }),
      /WETH is not mintable from the Aave faucet\. Wrap test ETH to get WETH instead\./
    );

    const txHash = TX(5);
    const provider = makeFakeProvider({ receipts: { [txHash]: successReceipt({ gasUsed: 55_000n, blockNumber: 6_500_400 }) } });
    const bridge = makeFakeBridge({ hash: txHash });
    const res = await backend.mintTestnetToken({ bridge, account: ACCOUNT, stateDir: dir, provider, symbol: 'USDC' });
    assert.equal(bridge.calls.length, 1);
    const tx = bridge.calls[0].tx;
    assert.equal(tx.from, ACCOUNT);
    assert.equal(tx.to, SEPOLIA.aave.faucet);
    const faucetIface = new ethers.Interface(['function mint(address token, address to, uint256 amount)']);
    const decoded = faucetIface.decodeFunctionData('mint', tx.data);
    assert.equal(decoded.token, SEPOLIA.tokens.USDC.address);
    assert.equal(decoded.to, ACCOUNT);
    assert.equal(decoded.amount, 1_000n * E6);
    assert.equal(tx.to, '0xC959483DBa39aa9E78757139af0e9a2EDEb3f42D');

    assert.deepEqual(res, {
      ok: true,
      pending: false,
      txHash,
      explorerUrl: `${SEPOLIA.explorerTx}${txHash}`,
      status: 'success',
      error: null,
      symbol: 'USDC',
      amountHuman: '1000',
      feeHuman: fmtAmount(55_000n * GAS_PRICE, 18, { maxFrac: 8 }),
      nativeSymbol: 'ETH',
    });
    let st = testnetState.loadState(dir).state;
    assert.equal(st.history.length, 1);
    assert.equal(st.history[0].type, 'faucet');
    assert.equal(st.history[0].status, 'success');
    assert.equal(st.history[0].symbol, 'USDC');
    assert.equal(st.history[0].amountHuman, '1000');
    assert.equal(st.history[0].amountRaw, '1000000000');
    assert.equal(st.history[0].txHash, txHash);
    assert.equal(st.pnl === undefined, true); // pnl isn't persisted, it is derived

    // WBTC faucet uses its own decimals (8) and amount (0.5).
    const txBtc = TX(6);
    const btcProvider = makeFakeProvider({ receipts: { [txBtc]: successReceipt({ gasUsed: 60_000n }) } });
    const btcBridge = makeFakeBridge({ hash: txBtc });
    const btc = await backend.mintTestnetToken({ bridge: btcBridge, account: ACCOUNT, stateDir: dir, provider: btcProvider, symbol: 'WBTC' });
    const btcDecoded = faucetIface.decodeFunctionData('mint', btcBridge.calls[0].tx.data);
    assert.equal(btcDecoded.token, SEPOLIA.tokens.WBTC.address);
    assert.equal(btcDecoded.amount, 50_000_000n);
    assert.equal(btc.amountHuman, '0.5');
    assert.equal(btc.symbol, 'WBTC');

    // Pending mint: recorded with its hash, no fee yet, and reconciled on the next view refresh.
    const dir2 = tempDir();
    try {
      const txPending = TX(7);
      const pendingBridge = makeFakeBridge({ hash: txPending });
      const pending = await backend.mintTestnetToken({ bridge: pendingBridge, account: ACCOUNT, stateDir: dir2, provider: makeFakeProvider({ receipts: {} }), symbol: 'DAI' });
      assert.deepEqual(pending, {
        ok: true,
        pending: true,
        txHash: txPending,
        explorerUrl: `${SEPOLIA.explorerTx}${txPending}`,
        status: 'pending',
        symbol: 'DAI',
        amountHuman: '1000',
      });
      let s = testnetState.loadState(dir2).state;
      assert.equal(s.history[0].status, 'pending');
      assert.equal(s.history[0].feeRaw, undefined);

      const before = await backend.getTestnetView({ stateDir: dir2, provider: null, wallet: {} });
      assert.equal(before.pnl.pendingCount, 0, 'pending faucet mints are not arbitrage trades');
      assert.equal(before.history[0].statusLabel, 'Pending');
      assert.equal(before.history[0].feeHuman, null);

      const receipt = successReceipt({ gasUsed: 70_000n, blockNumber: 6_500_500 });
      const view = await backend.getTestnetView({
        stateDir: dir2,
        provider: makeFakeProvider({ receipts: { [txPending]: receipt } }),
        wallet: { account: ACCOUNT, chainId: 11155111 },
      });
      s = testnetState.loadState(dir2).state;
      assert.equal(s.history[0].status, 'success');
      assert.equal(s.history[0].blockNumber, 6_500_500);
      assert.equal(view.pnl.gasSpent.raw, (70_000n * GAS_PRICE).toString());
      assert.equal(view.history[0].statusLabel, 'Confirmed');
      assert.equal(view.pnl.tradeCount, 0);
      assert.equal(view.pnl.primary, null);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // A rejected MetaMask prompt records a failed entry and rethrows the friendly message.
    const dir3 = tempDir();
    try {
      const rejecting = makeFakeBridge({ error: Object.assign(new Error('User rejected the request.'), { code: 4001 }) });
      await assert.rejects(
        () => backend.mintTestnetToken({ bridge: rejecting, account: ACCOUNT, stateDir: dir3, provider: makeFakeProvider(), symbol: 'USDC' }),
        /^Error: Request rejected in MetaMask\. Nothing was sent\.$/
      );
      const s = testnetState.loadState(dir3).state;
      assert.equal(s.history.length, 1);
      assert.equal(s.history[0].status, 'failed');
      assert.equal(s.history[0].txHash, undefined);
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('wrapTestnetEth validates the amount, checks the ETH balance and sends WETH.deposit() with value', async () => {
  const dir = tempDir();
  try {
    const bridge = makeFakeBridge({ hash: TX(8) });
    await assert.rejects(() => backend.wrapTestnetEth({ bridge, account: null, stateDir: dir, provider: makeFakeProvider(), amountHuman: '0.05' }), /Connect MetaMask first/);
    await assert.rejects(() => backend.wrapTestnetEth({ bridge, account: ACCOUNT, stateDir: dir, provider: makeFakeProvider(), amountHuman: '' }), /Invalid wrap amount|Wrap amount/);
    await assert.rejects(() => backend.wrapTestnetEth({ bridge, account: ACCOUNT, stateDir: dir, provider: makeFakeProvider(), amountHuman: 'abc' }), /Invalid wrap amount|Wrap amount/);
    await assert.rejects(() => backend.wrapTestnetEth({ bridge, account: ACCOUNT, stateDir: dir, provider: makeFakeProvider(), amountHuman: '0' }), /Wrap amount must be greater than 0/);
    await assert.rejects(() => backend.wrapTestnetEth({ bridge, account: ACCOUNT, stateDir: dir, provider: makeFakeProvider(), amountHuman: '1.01' }), /Wrap amount is capped at 1 ETH per transaction/);
    await assert.rejects(
      () => backend.wrapTestnetEth({ bridge, account: ACCOUNT, stateDir: dir, provider: makeFakeProvider({ ethBalance: 10_000_000_000_000_000n }), amountHuman: '0.05' }),
      /has only 0\.01 ETH; it cannot wrap 0\.05 ETH/
    );
    assert.equal(bridge.calls.length, 0, 'no transaction may be sent for invalid wrap requests');
    assert.equal(testnetState.loadState(dir).state.history.length, 0);

    // Success
    const provider = makeFakeProvider({
      ethBalance: ONE_ETH,
      receipts: { [TX(8)]: successReceipt({ gasUsed: 46_000n, blockNumber: 6_500_600 }) },
    });
    const res = await backend.wrapTestnetEth({ bridge, account: ACCOUNT, stateDir: dir, provider, amountHuman: '0.05' });
    assert.equal(bridge.calls.length, 1);
    const tx = bridge.calls[0].tx;
    assert.equal(tx.from, ACCOUNT);
    assert.equal(tx.to, SEPOLIA.tokens.WETH.address);
    assert.equal(tx.value, 50_000_000_000_000_000n);
    assert.equal(tx.data, new ethers.Interface(['function deposit() payable']).encodeFunctionData('deposit', []));
    assert.deepEqual(res, {
      ok: true,
      pending: false,
      txHash: TX(8),
      explorerUrl: `${SEPOLIA.explorerTx}${TX(8)}`,
      status: 'success',
      error: null,
      symbol: 'WETH',
      amountHuman: '0.05',
      feeHuman: fmtAmount(46_000n * GAS_PRICE, 18, { maxFrac: 8 }),
      nativeSymbol: 'ETH',
    });
    const st = testnetState.loadState(dir).state;
    assert.equal(st.history.length, 1);
    assert.equal(st.history[0].type, 'wrap');
    assert.equal(st.history[0].symbol, 'WETH');
    assert.equal(st.history[0].amountRaw, '50000000000000000');
    assert.equal(st.history[0].status, 'success');

    // Pending wrap
    const dir2 = tempDir();
    try {
      const txP = TX(9);
      const pending = await backend.wrapTestnetEth({
        bridge: makeFakeBridge({ hash: txP }),
        account: ACCOUNT,
        stateDir: dir2,
        provider: makeFakeProvider({ ethBalance: ONE_ETH, receipts: {} }),
        amountHuman: '1',
      });
      assert.deepEqual(pending, {
        ok: true,
        pending: true,
        txHash: txP,
        explorerUrl: `${SEPOLIA.explorerTx}${txP}`,
        status: 'pending',
        symbol: 'WETH',
        amountHuman: '1',
      });
      assert.equal(testnetState.loadState(dir2).state.history[0].status, 'pending');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Sepolia testnet: arbitrage execution
// ---------------------------------------------------------------------------------------------

const EXEC_AMOUNT = 26_000_000_000n; // 26,000 USDC (6 decimals)
const EXEC_PREMIUM = 13_000_000n; // 13 USDC
const EXEC_EXPECTED = 640_000_000n; // 640 USDC before gas
const EXEC_SIMULATED = 641_120_000n; // 641.12 USDC from the ArbExecuted event
const EXEC_DATA = '0xdeadbeef';

/** Shape of the object src/real.js run() returns with prepareOnly:true for a profitable Sepolia route. */
function prepareResult(overrides = {}) {
  return {
    ok: true,
    mode: 'real-prepare',
    network: 'sepolia',
    chainId: 11155111,
    pair: 'WETH/USDC',
    pairBase: 'WETH',
    pairQuote: 'USDC',
    flashAsset: 'USDC',
    direction: 'Y',
    route: { first: 'Uniswap V2', firstDexId: 'uniswap-v2', second: 'SushiSwap', secondDexId: 'sushiswap' },
    amount: EXEC_AMOUNT.toString(),
    out1: (8_420_000_000_000_000_000n).toString(),
    out2: (26_653_120_000n).toString(),
    premium: EXEC_PREMIUM.toString(),
    expectedNetProfit: EXEC_EXPECTED.toString(),
    minProfit: '10000000', // 10 USDC (a positive guard is required for execution)
    gasCostWei: '1200000000000000', // 0.0012 ETH
    netAfterGasWei: null,
    premiumBps: 5,
    blockNumber: 6_500_124,
    contractAddress: CONTRACT,
    simulatedProfit: EXEC_SIMULATED.toString(),
    executed: false,
    asset: 'USDC',
    assetAddress: SEPOLIA.tokens.USDC.address,
    assetDecimals: 6,
    otherAsset: 'WETH',
    otherAddress: SEPOLIA.tokens.WETH.address,
    otherDecimals: 18,
    isNativeAsset: false,
    owner: ACCOUNT,
    params: {
      routerBuy: '0x' + 'aa'.repeat(20),
      routerSell: '0x' + 'bb'.repeat(20),
      pathBuy: [SEPOLIA.tokens.USDC.address, SEPOLIA.tokens.WETH.address],
      pathSell: [SEPOLIA.tokens.WETH.address, SEPOLIA.tokens.USDC.address],
      minProfit: '10000000',
      deadline: '1760003600',
    },
    tx: { from: ACCOUNT, to: CONTRACT, data: EXEC_DATA, value: '0x0' },
    ...overrides,
  };
}

function execStub(runImpl) {
  return loadBackendWithFakeReal({
    scan: async () => {
      throw new Error('scan() must not be called by executeTestnetArbitrage');
    },
    run: runImpl,
  });
}

test('executeTestnetArbitrage simulates, signs via the bridge, decodes ArbExecuted and derives real P&L', async () => {
  const dir = tempDir();
  try {
    seedState(dir, { contractAddress: CONTRACT });
    const runCalls = [];
    const txHash = TX(10);
    const log = arbExecutedLog({
      asset: SEPOLIA.tokens.USDC.address,
      amount: EXEC_AMOUNT,
      premium: EXEC_PREMIUM,
      profit: EXEC_SIMULATED - 100n, // event says 641.119999 USDC
    });
    const receipt = successReceipt({ gasUsed: 210_000n, blockNumber: 6_500_124, contractAddress: null, logs: [log] });
    const provider = makeFakeProvider({ receipts: { [txHash]: receipt }, ethBalance: 250_000_000_000_000_000n });
    const bridge = makeFakeBridge({ hash: txHash });
    const stub = execStub(async (opts) => {
      runCalls.push(opts);
      return prepareResult();
    });

    const res = await stub.executeTestnetArbitrage({ bridge, account: ACCOUNT, stateDir: dir, pair: 'WETH/USDC', minProfitHuman: '10', provider });
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].networkName, 'sepolia');
    assert.equal(runCalls[0].pair, 'WETH/USDC');
    assert.equal(runCalls[0].contractAddress, CONTRACT);
    assert.equal(runCalls[0].execute, false);
    assert.equal(runCalls[0].prepareOnly, true);
    assert.equal(runCalls[0].json, true);
    assert.equal(runCalls[0].silent, true);
    assert.equal(runCalls[0].assetSymbol, undefined);
    assert.equal(runCalls[0].amountHuman, undefined);
    assert.equal(runCalls[0].minProfitHuman, '10');

    assert.equal(bridge.calls.length, 1);
    assert.deepEqual(bridge.calls[0].tx, { from: ACCOUNT, to: CONTRACT, data: EXEC_DATA });

    const feeRaw = 210_000n * GAS_PRICE;
    const eventProfit = (EXEC_SIMULATED - 100n).toString();
    assert.deepEqual(res, {
      ok: true,
      reason: 'route',
      mode: 'testnet',
      network: {
        id: 'sepolia',
        label: 'Sepolia Testnet',
        chainId: 11155111,
        nativeSymbol: 'ETH',
        explorerTx: 'https://sepolia.etherscan.io/tx/',
        testnet: true,
        mode: 'testnet',
        tradeEnabled: true,
      },
      executed: true,
      pending: false,
      status: 'success',
      error: null,
      txHash,
      explorerUrl: `${SEPOLIA.explorerTx}${txHash}`,
      blockNumber: 6_500_124,
      pair: 'WETH/USDC',
      asset: 'USDC',
      flashProvider: 'aave',
      flashProviderLabel: 'Aave V3',
      amountHuman: '26,000',
      profitRaw: eventProfit,
      profitHuman: '641.1199',
      profitPositive: true,
      expectedNetProfitHuman: '640',
      feeRaw: feeRaw.toString(),
      feeHuman: '0.00021',
      gasUsed: '210000',
      nativeSymbol: 'ETH',
      route: { first: 'Uniswap V2', second: 'SushiSwap' },
      simulatedProfitHuman: '641.12',
    });
    assertPlainJson(res, 'execute result');

    // The stored entry carries the decoded event profit (not the simulated number) and the receipt fee.
    const saved = testnetState.loadState(dir).state;
    assert.equal(saved.contractAddress, CONTRACT);
    assert.equal(saved.history.length, 1);
    const entry = saved.history[0];
    assert.equal(entry.type, 'execute');
    assert.equal(entry.status, 'success');
    assert.equal(entry.txHash, txHash);
    assert.equal(entry.profitRaw, eventProfit);
    assert.equal(entry.premiumRaw, EXEC_PREMIUM.toString());
    assert.equal(entry.eventAmountRaw, EXEC_AMOUNT.toString());
    assert.equal(entry.expectedNetProfitRaw, EXEC_EXPECTED.toString());
    assert.equal(entry.simulatedProfitRaw, EXEC_SIMULATED.toString());
    assert.equal(entry.feeRaw, feeRaw.toString());
    assert.equal(entry.minProfitRaw, '10000000');
    assert.equal(entry.gasUsed, '210000');
    assert.equal(entry.blockNumber, 6_500_124);
    assert.equal(entry.pair, 'WETH/USDC');
    assert.equal(entry.asset, 'USDC');
    assert.equal(entry.amountHuman, '26,000');
    assert.deepEqual(entry.route, { first: 'Uniswap V2', second: 'SushiSwap' });

    // The view derives P&L exclusively from the receipt: hero total, gas and cumulative chart series.
    const view = await stub.getTestnetView({
      stateDir: dir,
      provider,
      wallet: { account: ACCOUNT, chainId: 11155111, running: true, browserConnected: false },
    });
    assert.equal(view.pnl.tradeCount, 1);
    assert.equal(view.pnl.successCount, 1);
    assert.equal(view.pnl.winCount, 1);
    assert.equal(view.pnl.revertedCount, 0);
    assert.equal(view.pnl.pendingCount, 0);
    assert.equal(view.pnl.primary.symbol, 'USDC');
    assert.equal(view.pnl.primary.totalHuman, '641.1199');
    assert.equal(view.pnl.primary.raw, eventProfit);
    assert.equal(view.pnl.primary.positive, true);
    assert.equal(view.pnl.primary.series.length, 2);
    assert.equal(view.pnl.primary.series[0].cumulative, 0);
    assert.equal(view.pnl.primary.series[1].cumulativeHuman, '641.1199');
    assert.equal(view.pnl.primary.series[1].pair, 'WETH/USDC');
    assert.equal(view.pnl.gasSpent.raw, feeRaw.toString());
    assert.equal(view.pnl.gasSpent.human, '0.00021');
    assert.equal(view.pnl.gasSpent.symbol, 'ETH');
    assert.deepEqual(view.pnl.byAsset, [
      { symbol: 'USDC', decimals: 6, raw: eventProfit, human: '641.1199', positive: true, count: 1 },
    ]);

    const row = view.history[0];
    assert.equal(row.title, 'WETH/USDC flash-loan arbitrage');
    assert.match(row.subtitle, /Borrow 26,000 USDC via Uniswap V2 \u2192 SushiSwap \(borrow quote\)/);
    assert.equal(row.statusLabel, 'Confirmed');
    assert.equal(row.profitHuman, '641.1199');
    assert.equal(row.profitSymbol, 'USDC');
    assert.equal(row.feeHuman, '0.00021');
    assert.equal(row.explorerUrl, `${SEPOLIA.explorerTx}${txHash}`);
    assertPlainJson(view, 'pnl view');

    // A successful execution without an ArbExecuted event falls back to zero realised profit (never the estimate).
    const dir2 = tempDir();
    try {
      seedState(dir2, { contractAddress: CONTRACT });
      const txHash2 = TX(11);
      const stub2 = execStub(async () => prepareResult());
      const res2 = await stub2.executeTestnetArbitrage({
        bridge: makeFakeBridge({ hash: txHash2 }),
        account: ACCOUNT,
        stateDir: dir2,
        pair: 'WETH/USDC',
        minProfitHuman: '10',
        provider: makeFakeProvider({ receipts: { [txHash2]: successReceipt({ logs: [] }) } }),
      });
      assert.equal(res2.status, 'success');
      assert.equal(res2.profitRaw, '0');
      assert.equal(res2.profitPositive, false);
      assert.equal(testnetState.loadState(dir2).state.history[0].profitRaw, '0');
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executeTestnetArbitrage passes user inputs through to the route builder and respects the min-profit guard', async () => {
  const dir = tempDir();
  try {
    seedState(dir, { contractAddress: CONTRACT });
    const runCalls = [];
    const txHash = TX(12);
    const stub = execStub(async (opts) => {
      runCalls.push(opts);
      return prepareResult({ expectedNetProfit: '1200000000', simulatedProfit: '1200500000', minProfit: '500000000' });
    });
    const res = await stub.executeTestnetArbitrage({
      bridge: makeFakeBridge({ hash: txHash }),
      account: ACCOUNT,
      stateDir: dir,
      pair: ' weth/usdc ',
      assetSymbol: ' usdc ',
      amountHuman: ' 26000 ',
      maxAmountHuman: ' 50000 ',
      minProfitHuman: ' 500 ',
      provider: makeFakeProvider({ receipts: { [txHash]: successReceipt({ logs: [] }) } }),
    });
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].pair, 'WETH/USDC');
    assert.equal(runCalls[0].assetSymbol, 'usdc');
    assert.equal(runCalls[0].amountHuman, '26000');
    assert.equal(runCalls[0].maxAmountHuman, '50000');
    assert.equal(runCalls[0].minProfitHuman, '500');
    assert.equal(res.status, 'success');

    // Invalid pair / asset are rejected before anything else happens.
    await assert.rejects(
      () => stub.executeTestnetArbitrage({ bridge: makeFakeBridge(), account: ACCOUNT, stateDir: dir, pair: 'NOPE/XXX', provider: makeFakeProvider() }),
      /Unknown token "NOPE" on sepolia/
    );
    await assert.rejects(
      () => stub.executeTestnetArbitrage({ bridge: makeFakeBridge(), account: ACCOUNT, stateDir: dir, pair: 'WETH/USDC', assetSymbol: 'DOGE', provider: makeFakeProvider() }),
      /Unknown token/
    );
    assert.equal(runCalls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executeTestnetArbitrage preflight failures never send a transaction', async () => {
  const dir = tempDir();
  try {
    seedState(dir, { contractAddress: CONTRACT });
    const cases = [];

    // (a) no contract deployed (use a fresh dir)
    const dirEmpty = tempDir();
    try {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () => execStub(async () => prepareResult()).executeTestnetArbitrage({ bridge, account: ACCOUNT, stateDir: dirEmpty, pair: 'WETH/USDC', minProfitHuman: '10', provider: makeFakeProvider() }),
        /Deploy the FlashLoanArbitrage contract first\./
      );
      assert.equal(bridge.calls.length, 0);
    } finally {
      fs.rmSync(dirEmpty, { recursive: true, force: true });
    }

    // (b) contract code missing at the saved address
    {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () =>
          execStub(async () => prepareResult()).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider({ contractCode: false }),
          }),
        /No contract code at .* on Sepolia Testnet\. Deploy the contract again\./
      );
      cases.push(bridge.calls.length);
    }

    // (c) contract owned by another account
    {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () =>
          execStub(async () => prepareResult()).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider({ owner: OTHER_ACCOUNT }),
          }),
        /The deployed contract is owned by 0x111111\u2026111111, but MetaMask is connected as 0x7a3F9c\u2026012345\. executeArbitrage is owner-only/
      );
      cases.push(bridge.calls.length);
    }

    // (d) eth_call simulation reverted
    {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () =>
          execStub(async () => prepareResult({ simulationError: 'execution reverted: NotOwner' })).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider(),
          }),
        /On-chain simulation reverted \(execution reverted: NotOwner\)\. Nothing was sent\./
      );
      cases.push(bridge.calls.length);
    }

    // (e) simulation did not run at all (no simulatedProfit, no simulationError)
    {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () =>
          execStub(async () => {
            const r = prepareResult();
            delete r.simulatedProfit;
            return r;
          }).executeTestnetArbitrage({ bridge, account: ACCOUNT, stateDir: dir, pair: 'WETH/USDC', minProfitHuman: '10', provider: makeFakeProvider() }),
        /The contract simulation did not run; refusing to send\./
      );
      cases.push(bridge.calls.length);
    }

    // (f) simulated profit is zero or negative
    {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () =>
          execStub(async () => prepareResult({ simulatedProfit: '0' })).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider(),
          }),
        /The route is not profitable at the current block; nothing was sent\./
      );
      await assert.rejects(
        () =>
          execStub(async () => prepareResult({ expectedNetProfit: '-1' })).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider(),
          }),
        /The route is not profitable at the current block; nothing was sent\./
      );
      cases.push(bridge.calls.length);
    }

    // (g) net after gas is not positive (wrapped-native borrow case)
    {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () =>
          execStub(async () => prepareResult({ netAfterGasWei: '0' })).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider(),
          }),
        /The estimated profit does not cover gas at the current gas price; nothing was sent\./
      );
      cases.push(bridge.calls.length);
    }

    // (h) prepared transaction missing or targeting another contract
    {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () =>
          execStub(async () => prepareResult({ tx: null })).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider(),
          }),
        /Could not encode the executeArbitrage transaction\./
      );
      await assert.rejects(
        () =>
          execStub(async () => prepareResult({ tx: { from: ACCOUNT, to: OTHER_ACCOUNT, data: EXEC_DATA, value: '0x0' } })).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider(),
          }),
        /Prepared transaction targets the wrong contract\./
      );
      cases.push(bridge.calls.length);
    }

    // (i) wallet has no ETH for gas / less ETH than the estimated gas cost
    {
      const bridge = makeFakeBridge();
      await assert.rejects(
        () =>
          execStub(async () => prepareResult()).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider({ ethBalance: 0n }),
          }),
        /has no ETH for gas\. Use a Sepolia faucet first\./
      );
      await assert.rejects(
        () =>
          execStub(async () => prepareResult()).executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider({ ethBalance: 1_000_000_000_000_000n }), // 0.001 ETH < 0.0012 ETH estimate
          }),
        /has 0\.001 ETH, less than the estimated gas cost\. Use a Sepolia faucet first\./
      );
      cases.push(bridge.calls.length);
    }

    // None of the preflight failures sent anything or wrote a history entry.
    assert.ok(cases.length >= 8);
    assert.deepEqual(cases, Array(cases.length).fill(0));
    assert.equal(testnetState.loadState(dir).state.history.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executeTestnetArbitrage reports no-opportunity without touching the wallet or history', async () => {
  const dir = tempDir();
  try {
    seedState(dir, { contractAddress: CONTRACT });
    const bridge = makeFakeBridge();
    const stub = execStub(async () => ({
      ok: true,
      executed: false,
      reason: 'no-opportunity',
      pair: 'WETH/USDC',
      directionsChecked: ['WETH', 'USDC'],
      message: 'no trade size is profitable after the flash premium and DEX fees',
    }));
    const res = await stub.executeTestnetArbitrage({ bridge, account: ACCOUNT, stateDir: dir, pair: 'WETH/USDC', minProfitHuman: '10', provider: makeFakeProvider() });
    assert.deepEqual(res, {
      ok: true,
      reason: 'no-opportunity',
      mode: 'testnet',
      network: {
        id: 'sepolia',
        label: 'Sepolia Testnet',
        chainId: 11155111,
        nativeSymbol: 'ETH',
        explorerTx: 'https://sepolia.etherscan.io/tx/',
        testnet: true,
        mode: 'testnet',
        tradeEnabled: true,
      },
      pair: 'WETH/USDC',
      directionsChecked: ['WETH', 'USDC'],
      message: 'no trade size is profitable after the flash premium and DEX fees',
    });
    assert.equal(bridge.calls.length, 0);
    assert.equal(testnetState.loadState(dir).state.history.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executeTestnetArbitrage handles a rejected signature, a pending tx and an on-chain revert', async () => {
  const dir = tempDir();
  try {
    seedState(dir, { contractAddress: CONTRACT });

    // 1) Rejected in MetaMask: failed history entry, no tx hash, friendly error.
    const rejecting = makeFakeBridge({ error: Object.assign(new Error('User rejected the request.'), { code: 4001 }) });
    await assert.rejects(
      () => execStub(async () => prepareResult()).executeTestnetArbitrage({ bridge: rejecting, account: ACCOUNT, stateDir: dir, pair: 'WETH/USDC', minProfitHuman: '10', provider: makeFakeProvider() }),
      /^Error: Request rejected in MetaMask\. Nothing was sent\.$/
    );
    let st = testnetState.loadState(dir).state;
    assert.equal(st.history.length, 1);
    assert.equal(st.history[0].status, 'failed');
    assert.equal(st.history[0].txHash, undefined);
    assert.equal(st.history[0].txHash, undefined);
    let view = await backend.getTestnetView({ stateDir: dir, provider: null, wallet: {} });
    assert.equal(view.pnl.tradeCount, 0, 'a rejected request is not a trade');
    assert.equal(view.pnl.primary, null);
    assert.equal(view.history[0].statusLabel, 'Not sent');

    // 2) Pending: broadcast but no receipt yet; then a later refresh reconciles it to a confirmed trade.
    const dir2 = tempDir();
    try {
      seedState(dir2, { contractAddress: CONTRACT });
      const txPending = TX(13);
      const pendingBridge = makeFakeBridge({ hash: txPending });
      const stub = execStub(async () => prepareResult());
      const pending = await stub.executeTestnetArbitrage({
        bridge: pendingBridge,
        account: ACCOUNT,
        stateDir: dir2,
        pair: 'WETH/USDC',
        minProfitHuman: '10',
        provider: makeFakeProvider({ receipts: {} }),
      });
      assert.deepEqual(pending, {
        ok: true,
        pending: true,
        reason: 'route',
        mode: 'testnet',
        txHash: txPending,
        explorerUrl: `${SEPOLIA.explorerTx}${txPending}`,
        status: 'pending',
        pair: 'WETH/USDC',
        asset: 'USDC',
      });
      let s2 = testnetState.loadState(dir2).state;
      assert.equal(s2.history[0].status, 'pending');
      assert.equal(s2.history[0].profitRaw, undefined);

      const before = await stub.getTestnetView({ stateDir: dir2, provider: null, wallet: {} });
      assert.equal(before.pnl.pendingCount, 1);
      assert.equal(before.pnl.tradeCount, 0);
      assert.equal(before.pnl.primary, null, 'pending trades never contribute to realised P&L');
      assert.equal(before.history[0].statusLabel, 'Pending');

      const receipt = successReceipt({
        gasUsed: 200_000n,
        blockNumber: 6_500_700,
        logs: [arbExecutedLog({ asset: SEPOLIA.tokens.USDC.address, amount: EXEC_AMOUNT, premium: EXEC_PREMIUM, profit: EXEC_SIMULATED })],
      });
      const after = await stub.getTestnetView({
        stateDir: dir2,
        provider: makeFakeProvider({ receipts: { [txPending]: receipt } }),
        wallet: { account: ACCOUNT, chainId: 11155111 },
      });
      s2 = testnetState.loadState(dir2).state;
      assert.equal(s2.history[0].status, 'success');
      assert.equal(s2.history[0].profitRaw, EXEC_SIMULATED.toString());
      assert.equal(after.pnl.pendingCount, 0);
      assert.equal(after.pnl.tradeCount, 1);
      assert.equal(after.pnl.primary.totalHuman, '641.12');
      assert.equal(after.pnl.primary.series.length, 2);
      assert.equal(after.pnl.gasSpent.raw, (200_000n * GAS_PRICE).toString());
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // 3) Reverted on-chain: a trade with no profit, gas is still tracked.
    const dir3 = tempDir();
    try {
      seedState(dir3, { contractAddress: CONTRACT });
      const txRevert = TX(14);
      const stub = execStub(async () => prepareResult());
      const res = await stub.executeTestnetArbitrage({
        bridge: makeFakeBridge({ hash: txRevert }),
        account: ACCOUNT,
        stateDir: dir3,
        pair: 'WETH/USDC',
        minProfitHuman: '10',
        provider: makeFakeProvider({
          receipts: { [txRevert]: { status: 0, gasUsed: 180_000n, gasPrice: GAS_PRICE, blockNumber: 6_500_800, contractAddress: null, logs: [] } },
        }),
      });
      assert.equal(res.ok, true);
      assert.equal(res.reason, 'route');
      assert.equal(res.status, 'reverted');
      assert.equal(res.executed, false);
      assert.equal(res.profitRaw, '0');
      assert.equal(res.profitHuman, '0');
      assert.equal(res.profitPositive, false);
      assert.equal(res.error, 'Transaction reverted on-chain; only gas was spent.');
      assert.equal(res.feeHuman, fmtAmount(180_000n * GAS_PRICE, 18, { maxFrac: 8 }));
      const s3 = testnetState.loadState(dir3).state;
      assert.equal(s3.history[0].status, 'reverted');
      assert.equal(s3.history[0].error, 'Transaction reverted on-chain; only gas was spent.');
      const v3 = await stub.getTestnetView({ stateDir: dir3, provider: null, wallet: {} });
      assert.equal(v3.pnl.tradeCount, 1);
      assert.equal(v3.pnl.revertedCount, 1);
      assert.equal(v3.pnl.winCount, 0);
      assert.equal(v3.pnl.primary, null, 'a reverted trade has no realised profit');
      assert.equal(v3.pnl.gasSpent.raw, (180_000n * GAS_PRICE).toString());
      assert.equal(v3.history[0].statusLabel, 'Reverted');
      assert.match(v3.history[0].subtitle, /reverted on-chain, only gas was spent/);
    } finally {
      fs.rmSync(dir3, { recursive: true, force: true });
    }

    // 4) Legacy entry already marked success without a profitRaw cannot invent profit in the P&L.
    const v = view;
    assert.equal(v.pnl.tradeCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getTestnetView reports a saved address with no code as not verified and keeps cached history offline', async () => {
  const dir = tempDir();
  try {
    seedState(dir, {
      contractAddress: CONTRACT,
      history: [
        {
          id: 'old-arb',
          type: 'execute',
          status: 'success',
          at: '2026-01-01T10:00:00.000Z',
          account: ACCOUNT,
          contractAddress: CONTRACT,
          pair: 'WETH/USDC',
          asset: 'USDC',
          assetDecimals: 6,
          amountHuman: '1000',
          profitRaw: '2000000',
          feeRaw: (100_000n * GAS_PRICE).toString(),
          route: { first: 'Uniswap V2', second: 'SushiSwap' },
          txHash: TX(15),
        },
      ],
    });

    // No RPC: cached history still gives an honest P&L view, contract cannot be verified.
    const offline = await backend.getTestnetView({ stateDir: dir, provider: null, wallet: { account: ACCOUNT, chainId: 1 } });
    assert.equal(offline.contract.address, CONTRACT);
    assert.equal(offline.contract.deployed, false);
    assert.equal(offline.contract.explorerUrl, `${SEPOLIA.explorerAddress}${CONTRACT}`);
    assert.equal(offline.contract.error, null);
    assert.equal(offline.pnl.primary.totalHuman, '2');
    assert.equal(offline.history.length, 1);
    assert.equal(offline.wallet.chainOk, false);

    // With RPC but no code at the saved address: explicit error, not verified.
    const noCode = await backend.getTestnetView({
      stateDir: dir,
      provider: makeFakeProvider({ contractCode: false }),
      wallet: { account: ACCOUNT, chainId: 11155111 },
    });
    assert.equal(noCode.contract.address, CONTRACT);
    assert.equal(noCode.contract.deployed, false);
    assert.match(noCode.contract.error, /No contract code at the saved address\. Deploy the contract again\./);
    assert.equal(noCode.wallet.chainOk, true);

    // With RPC and code, but a different connected account: ownerMatches is false (UI blocks execution).
    const otherOwner = await backend.getTestnetView({
      stateDir: dir,
      provider: makeFakeProvider({ owner: OTHER_ACCOUNT }),
      wallet: { account: ACCOUNT, chainId: 11155111 },
    });
    assert.equal(otherOwner.contract.deployed, true);
    assert.equal(otherOwner.contract.owner, OTHER_ACCOUNT);
    assert.equal(otherOwner.contract.ownerMatches, false);
    assert.equal(otherOwner.contract.poolMatches, true);

    // Connected wallet with an RPC provider: eth_call errors on balances leave those balances null without throwing.
    const brokenCalls = makeFakeProvider();
    brokenCalls.call = async () => {
      throw new Error('execution reverted');
    };
    const partial = await backend.getTestnetView({
      stateDir: dir,
      provider: brokenCalls,
      wallet: { account: ACCOUNT, chainId: 11155111 },
    });
    assert.equal(partial.ok, true);
    const nativePartial = partial.balances.find((b) => b.isNative);
    assert.equal(nativePartial.human, '0.25');
    assert.equal(partial.balances.filter((b) => !b.isNative).every((b) => b.raw === null && b.human === null), true);
    assert.equal(partial.contract.deployed, false);
    assert.match(partial.contract.error, /Could not read the deployed contract: execution reverted/);
    assertPlainJson(partial, 'partial view');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Regression tests: deploy verification, concurrent state writes, execution guard + copied docs
// ---------------------------------------------------------------------------------------------

test('deployTestnetContract fails verification when owner() or POOL() reverts and never saves the address', async () => {
  for (const [name, extra, errorPattern] of [
    ['owner()', { ownerError: 'execution reverted' }, /could not be verified: execution reverted/],
    ['POOL()', { poolError: 'pool call reverted' }, /could not be verified: pool call reverted/],
  ]) {
    const dir = tempDir();
    try {
      const txHash = TX(name === 'owner()' ? 30 : 31);
      const receipt = successReceipt({ contractAddress: CONTRACT, gasUsed: 150_000n, blockNumber: 6_500_210 });
      const provider = makeFakeProvider({ receipts: { [txHash]: receipt }, ethBalance: ONE_ETH, ...extra });
      const res = await backend.deployTestnetContract({
        bridge: makeFakeBridge({ hash: txHash }),
        account: ACCOUNT,
        stateDir: dir,
        provider,
      });

      assert.equal(res.ok, true);
      assert.equal(res.pending, false);
      assert.equal(res.status, 'failed', `${name} rejection must not report a successful deploy`);
      assert.match(res.error, errorPattern);
      assert.equal(res.contractAddress, null);
      assert.equal(res.owner, null);
      assert.equal(res.pool, null);
      assert.equal(res.ownerMatches, null);
      assert.equal(res.poolMatches, null);

      const st = testnetState.loadState(dir).state;
      assert.equal(st.contractAddress, null, `${name} rejection must not save the contract address`);
      assert.equal(st.history.length, 1);
      const entry = st.history[0];
      assert.equal(entry.type, 'deploy');
      assert.equal(entry.status, 'failed');
      assert.equal(entry.txHash, txHash);
      assert.match(entry.error, errorPattern);
      assert.equal(entry.owner, undefined);
      assert.equal(entry.pool, undefined);

      const view = await backend.getTestnetView({ stateDir: dir, provider: null, wallet: {} });
      assert.equal(view.contract.address, null);
      assert.equal(view.history[0].status, 'failed');
      assert.equal(view.history[0].statusLabel, 'Verification failed');
      assert.equal(view.history[0].title, 'Contract deployment not verified');
      assert.equal(view.history[0].explorerUrl, `${SEPOLIA.explorerTx}${txHash}`);
      assert.match(view.history[0].subtitle, errorPattern);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('concurrent backend operations merge history by id and keep the verified contract address', async () => {
  const SECOND_CONTRACT = '0x2222222222222222222222222222222222222222';
  async function waitFor(check, label) {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  // 1) A slow deploy receipt finishing after a faucet mint must keep both entries and save the address.
  const dir = tempDir();
  try {
    const txDeploy = TX(21);
    const txMint = TX(22);
    const receiptDeploy = successReceipt({ contractAddress: CONTRACT, gasUsed: 150_000n, blockNumber: 6_500_300 });
    const baseProvider = makeFakeProvider({ receipts: { [txDeploy]: receiptDeploy }, ethBalance: ONE_ETH });
    let releaseReceipt;
    const receiptGate = new Promise((resolve) => {
      releaseReceipt = resolve;
    });
    const slowProvider = {
      ...baseProvider,
      async waitForTransaction(hash, ...args) {
        if (hash === txDeploy) return receiptGate;
        return baseProvider.waitForTransaction(hash, ...args);
      },
    };

    const deployP = backend.deployTestnetContract({
      bridge: makeFakeBridge({ hash: txDeploy }),
      account: ACCOUNT,
      stateDir: dir,
      provider: slowProvider,
    });

    await waitFor(() => {
      const h = testnetState.loadState(dir).state.history;
      return h.length === 1 && h[0].type === 'deploy' && h[0].txHash === txDeploy;
    }, 'pending deploy entry');
    let st = testnetState.loadState(dir).state;
    assert.equal(st.history[0].status, 'pending');
    assert.equal(st.contractAddress, null);

    // Another operation completes (and writes history) while the deploy is still awaiting its receipt.
    const mint = await backend.mintTestnetToken({
      bridge: makeFakeBridge({ hash: txMint }),
      account: ACCOUNT,
      stateDir: dir,
      provider: makeFakeProvider({ receipts: { [txMint]: successReceipt({ gasUsed: 55_000n, blockNumber: 6_500_301 }) } }),
      symbol: 'USDC',
    });
    assert.equal(mint.status, 'success');
    assert.equal(testnetState.loadState(dir).state.history.length, 2);

    releaseReceipt(receiptDeploy);
    const deployed = await deployP;
    assert.equal(deployed.status, 'success');
    assert.equal(deployed.contractAddress, CONTRACT);

    st = testnetState.loadState(dir).state;
    assert.equal(st.contractAddress, CONTRACT);
    assert.equal(st.history.length, 2, 'late deploy verification must not overwrite the concurrent mint entry');
    assert.deepEqual(st.history.map((h) => h.type), ['deploy', 'faucet']);
    const deployEntry = st.history.find((h) => h.type === 'deploy');
    assert.equal(deployEntry.status, 'success');
    assert.equal(deployEntry.owner, ACCOUNT);
    assert.equal(deployEntry.pool, SEPOLIA.aave.pool);
    const mintEntry = st.history.find((h) => h.type === 'faucet');
    assert.equal(mintEntry.status, 'success');
    assert.equal(mintEntry.txHash, txMint);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 2) A late failing deploy must merge its failed entry without clearing an existing saved address or new history.
  const dir2 = tempDir();
  try {
    seedState(dir2, { contractAddress: CONTRACT });
    const txDeploy2 = TX(23);
    const txWrap = TX(24);
    const receiptDeploy2 = successReceipt({ contractAddress: SECOND_CONTRACT, gasUsed: 150_000n, blockNumber: 6_500_310 });
    const baseProvider2 = makeFakeProvider({ receipts: { [txDeploy2]: receiptDeploy2 }, ethBalance: ONE_ETH });
    let releaseReceipt2;
    const receiptGate2 = new Promise((resolve) => {
      releaseReceipt2 = resolve;
    });
    const slowProvider2 = {
      ...baseProvider2,
      async waitForTransaction(hash, ...args) {
        if (hash === txDeploy2) return receiptGate2;
        return baseProvider2.waitForTransaction(hash, ...args);
      },
    };

    const failingDeployP = backend.deployTestnetContract({
      bridge: makeFakeBridge({ hash: txDeploy2 }),
      account: ACCOUNT,
      stateDir: dir2,
      provider: slowProvider2,
    });

    await waitFor(() => {
      const h = testnetState.loadState(dir2).state.history;
      return h.length === 1 && h[0].type === 'deploy' && h[0].txHash === txDeploy2;
    }, 'second pending deploy entry');

    const wrap = await backend.wrapTestnetEth({
      bridge: makeFakeBridge({ hash: txWrap }),
      account: ACCOUNT,
      stateDir: dir2,
      amountHuman: '0.05',
      provider: makeFakeProvider({
        ethBalance: ONE_ETH,
        receipts: { [txWrap]: successReceipt({ gasUsed: 46_000n, blockNumber: 6_500_311 }) },
      }),
    });
    assert.equal(wrap.status, 'success');
    assert.equal(testnetState.loadState(dir2).state.history.length, 2);

    releaseReceipt2(receiptDeploy2);
    const failedDeploy = await failingDeployP;
    assert.equal(failedDeploy.status, 'failed');
    assert.equal(failedDeploy.contractAddress, null);
    assert.equal(failedDeploy.error, 'No contract code found at the deployed address.');

    const st2 = testnetState.loadState(dir2).state;
    assert.equal(st2.contractAddress, CONTRACT, 'a failed deploy must not clear the previously verified address');
    assert.equal(st2.history.length, 2, 'the concurrent wrap entry must survive the failed deploy update');
    assert.equal(st2.history.find((h) => h.type === 'deploy').status, 'failed');
    assert.equal(st2.history.find((h) => h.type === 'wrap').status, 'success');
    assert.equal(st2.history.find((h) => h.type === 'deploy').txHash, txDeploy2);
    assert.equal(st2.history.find((h) => h.type === 'wrap').txHash, txWrap);
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('executeTestnetArbitrage requires a positive min profit before any wallet or RPC work', async () => {
  const dir = tempDir();
  try {
    seedState(dir, { contractAddress: CONTRACT });
    const stub = execStub(async () => prepareResult());

    // Missing, blank, zero, negative and malformed inputs are rejected before state/provider/wallet work.
    for (const [input, pattern] of [
      [undefined, /Enter a minimum profit greater than 0 before executing \(in the borrowed token\)\./],
      ['', /Enter a minimum profit greater than 0 before executing/],
      ['   ', /Enter a minimum profit greater than 0 before executing/],
      ['0', /Min profit must be a positive decimal number in the borrowed token\./],
      ['0.0', /Min profit must be a positive decimal number in the borrowed token\./],
      ['0.000000', /Min profit must be a positive decimal number in the borrowed token\./],
      ['-1', /Min profit must be a positive decimal number in the borrowed token\./],
      ['abc', /Min profit must be a positive decimal number in the borrowed token\./],
    ]) {
      const bridge = makeFakeBridge();
      const provider = makeFakeProvider();
      await assert.rejects(
        () =>
          stub.executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: input,
            provider,
          }),
        pattern
      );
      assert.equal(bridge.calls.length, 0, `min profit ${String(input)} must not reach the wallet`);
      assert.equal(provider.calls.length, 0, `min profit ${String(input)} must not reach the RPC provider`);
    }
    assert.equal(testnetState.loadState(dir).state.history.length, 0);

    // A prepared result whose on-chain guard is missing or not positive is rejected before sending.
    for (const bad of [
      { minProfit: '0' },
      { minProfit: '-1' },
      { minProfit: 'not-a-number' },
      { minProfit: undefined },
    ]) {
      const bridge = makeFakeBridge();
      const badStub = execStub(async () => {
        const r = prepareResult();
        if (bad.minProfit === undefined) delete r.minProfit;
        else r.minProfit = bad.minProfit;
        return r;
      });
      await assert.rejects(
        () =>
          badStub.executeTestnetArbitrage({
            bridge,
            account: ACCOUNT,
            stateDir: dir,
            pair: 'WETH/USDC',
            minProfitHuman: '10',
            provider: makeFakeProvider(),
          }),
        /The minimum-profit guard must be greater than 0 at the borrowed token decimals; nothing was sent\./
      );
      assert.equal(bridge.calls.length, 0, `prepared minProfit ${String(bad.minProfit)} must not be sent`);
    }
    assert.equal(testnetState.loadState(dir).state.history.length, 0);

    // A positive value is forwarded to the route builder unchanged and stored with the trade.
    const runCalls = [];
    const txHash = TX(25);
    const goodStub = execStub(async (opts) => {
      runCalls.push(opts);
      return prepareResult({ minProfit: '500000000' });
    });
    const res = await goodStub.executeTestnetArbitrage({
      bridge: makeFakeBridge({ hash: txHash }),
      account: ACCOUNT,
      stateDir: dir,
      pair: 'WETH/USDC',
      minProfitHuman: ' 500 ',
      provider: makeFakeProvider({ receipts: { [txHash]: successReceipt({ logs: [] }) } }),
    });
    assert.equal(res.status, 'success');
    assert.equal(runCalls.length, 1);
    assert.equal(runCalls[0].minProfitHuman, '500');
    assert.equal(testnetState.loadState(dir).state.history[0].minProfitRaw, '500000000');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UI and README copy documents the positive min-profit guard and owner-forwarded profit', () => {
  const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
  const html = read('app', 'renderer', 'index.html');
  const renderer = read('app', 'renderer', 'app.js');
  const readme = read('README.md');

  // The min-profit input is documented and required to be > 0.
  assert.match(html, /Min profit <span class="hint">\(required, &gt; 0\)<\/span>/);
  assert.match(html, /id="arb-min-profit"[^>]*title="Minimum profit guard in the borrowed token; must be greater than 0\."/);
  assert.match(readme, /required positive min profit/);
  assert.match(readme, /testnet ticket requires entering a positive minimum-profit floor greater than 0/);

  // Profit is forwarded to the owner wallet after repaying the flash loan + premium; only pre-existing balances are sweepable.
  assert.match(html, /forwards the profit\s+\(the borrowed token\) to the owner wallet after repaying the flash loan \+ premium/);
  assert.match(html, /pre-existing\s+contract balance is untouched and recoverable only by the owner via\s+<code>sweep<\/code>\/<code>sweepNative<\/code>/);
  assert.match(renderer, /contract forwarded the profit to the owner wallet in \$\{ex\.asset\}/);
  assert.match(renderer, /pre-existing contract balance stays in the contract and only the owner can recover it with sweep/);
  assert.match(readme, /contract forwards realised profit to the owner wallet in the borrowed token/);

  // No stale claim that execution profit itself stays in the contract.
  for (const [label, text] of [
    ['index.html', html],
    ['renderer/app.js', renderer],
    ['README.md', readme],
  ]) {
    assert.doesNotMatch(text, /\bprofit\b[^.]{0,80}\bstays in the contract\b/i, `${label} must not claim profit stays in the contract`);
  }
});

test('CLI entry point is UTF-8 without BOM and parses with Node', () => {
  const { spawnSync } = require('node:child_process');
  const cli = path.join(__dirname, '..', 'scripts', 'cli.js');
  const raw = fs.readFileSync(cli);
  assert.equal(raw.subarray(0, 3).toString('hex'), '23212f', 'shebang must be the first bytes (a UTF-8 BOM breaks Node)');
  const check = spawnSync(process.execPath, ['--check', cli], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr || 'node --check scripts/cli.js failed');
});

test('CLI real sniper is documented as read-only and rejects --execute and conflicting limits', () => {
  const { spawnSync } = require('node:child_process');
  const cli = path.join(__dirname, '..', 'scripts', 'cli.js');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 30000 });

  const help = run('real', 'sniper', '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /REAL SNIPER OPTIONS \(read-only detection loop - there is no --execute flag\)/);
  assert.match(help.stdout, /real sniper never signs, approves or sends anything and has no --execute flag/);
  assert.match(help.stdout, /--once\s+Run exactly one scan cycle and exit/);
  assert.match(help.stdout, /--seconds <n>\s+Stop automatically after this many seconds/);
  assert.match(help.stdout, /real sniper --network base --once/);

  const exec = run('real', 'sniper', '--network', 'base', '--execute', '--once');
  assert.equal(exec.status, 1, 'the sniper must not accept an execution flag');
  assert.match(exec.stderr, /Unknown option\(s\) for "real sniper": --execute/);

  const limits = run('real', 'sniper', '--once', '--cycles', '2');
  assert.equal(limits.status, 1);
  assert.match(limits.stderr, /Use only one of --seconds, --cycles or --once/);

  const badBps = run('real', 'sniper', '--min-net-bps', '-1', '--once');
  assert.equal(badBps.status, 1);
  assert.match(badBps.stderr, /--min-net-bps must be a non-negative number/);

  const badNet = run('real', 'sniper', '--min-net', 'abc', '--once');
  assert.equal(badNet.status, 1);
  assert.match(badNet.stderr, /--min-net must be a non-negative decimal amount/);

  const badInterval = run('real', 'sniper', '--interval', '10', '--once');
  assert.equal(badInterval.status, 1);
  assert.match(badInterval.stderr, /--interval must be an integer between 2000 and 600000/);
});

test('CLI real sniper --once --json prints one summary line and exits non-zero when the scan fails', () => {
  const { spawnSync } = require('node:child_process');
  const cli = path.join(__dirname, '..', 'scripts', 'cli.js');
  const res = spawnSync(
    process.execPath,
    [cli, 'real', 'sniper', '--network', 'bsc', '--pairs', 'USDT/WBNB', '--rpc', 'http://127.0.0.1:1', '--scan-timeout', '1000', '--once', '--json'],
    { encoding: 'utf8', timeout: 60000 }
  );
  assert.equal(res.status, 1, 'a cycle that could not scan any pair must exit non-zero');
  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1, `expected only the summary on stdout, got: ${res.stdout}`);
  const summary = JSON.parse(lines[0]);
  assert.equal(summary.type, 'sniper-summary');
  assert.equal(summary.network, 'bsc');
  assert.deepEqual(summary.pairs, ['WBNB/USDT'], 'pair labels are normalised to the configured BASE/QUOTE order');
  assert.equal(summary.cycles, 1);
  assert.equal(summary.scansOk, 0);
  assert.equal(summary.scansFailed, 1);
  assert.equal(summary.opportunities, 0);
  assert.equal(summary.stopReason, 'once');
  assert.equal(summary.readOnly, true);
  assert.match(summary.lastError, /RPC|connect|ECONNREFUSED/i);
  assert.match(res.stderr, /Sniper scan failure 1\/3/);
});
