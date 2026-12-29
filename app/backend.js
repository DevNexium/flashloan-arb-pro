'use strict';

/**
 * Backend for the desktop UI (app/main.js). This module has no Electron dependency so it can be
 * unit-tested in plain Node. Every function returns plain JSON-safe data (no BigInt, no undefined).
 *
 *   Trade mode  - live on-chain reads (balances, contract, receipts) and REAL transactions signed by the
 *                 user's own MetaMask through the local wallet bridge. Enabled for Base (default),
 *                 Ethereum and Arbitrum mainnets, plus Sepolia testnet for practice. Mainnet deployment
 *                 and execution stay disabled for BSC and Polygon. Every trade is individually approved
 *                 in MetaMask; P&L is derived only from on-chain receipts / ArbExecuted events.
 *   Scan mode   - read-only: live DEX scan + eth_call dry run on any configured network. Never sends.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');
const { NETWORKS, getNetwork, findPair, findToken, allDexes, enabledVenues, resolveRpc, maskRpcUrl } = require('../src/config');
const { fmtAmount, fmtPrice, fmtGwei, parseAmount } = require('../src/format');
const { poolPrice } = require('../src/amm');
const { scan, run } = require('../src/real');
const chain = require('../src/chain');
const { loadArtifact } = require('../scripts/compile');
const testnet = require('./testnet');

const { TESTNET_ID, loadState, saveState, newId, fmtSigned, shortAddress, computePnl, formatHistory, ADDRESS_RE, TX_HASH_RE } = testnet;

function _big(value) {
  return typeof value === 'bigint' ? value : BigInt(value);
}

/** Formats a signed token amount; dust that would truncate to zero is shown as "<0.00000001" / ">-0.00000001". */
const fmtSignedDust = fmtSigned;

function _trimmed(value) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  return s === '' ? undefined : s;
}

/** One entry per tradable fee schedule (a V3 venue with several tiers appears once per tier). */
function _dexDisplayEntries(network) {
  const out = [];
  for (const d of allDexes(network)) {
    if (d.enabled === false) continue;
    if (d.version === 3 && Array.isArray(d.feeTiers)) {
      for (const fee of d.feeTiers) {
        out.push({ id: d.id, name: d.name, feePct: (fee / 10000).toFixed(2) });
      }
    } else {
      out.push({ id: d.id, name: d.name, feePct: (d.feeBps / 100).toFixed(2) });
    }
  }
  return out;
}

/** Routers passed to the FlashLoanArbitrage constructor and whitelisted by the deploying owner. */
function _deploymentRouters(network) {
  const routers = enabledVenues(network).map((d) => d.router);
  return [...new Set(routers.map((r) => String(r).toLowerCase()))].map(
    (r) => routers.find((x) => String(x).toLowerCase() === r)
  );
}

function listNetworks() {
  return Object.values(NETWORKS).map((n) => ({
    id: n.id,
    label: n.label,
    testnet: Boolean(n.testnet),
    mode: n.testnet ? 'testnet' : 'live',
    tradeEnabled: Boolean(n.testnet) || LIVE_NETWORKS.includes(n.id),
    chainId: n.chainId,
    nativeSymbol: n.nativeSymbol,
    wrappedNative: n.wrappedNative,
    rpc: maskRpcUrl(resolveRpc(n)),
    explorerTx: n.explorerTx,
    explorerAddress: n.explorerAddress || null,
    pairs: n.pairs.map(([a, b]) => `${a}/${b}`),
    tokens: Object.keys(n.tokens),
    dexes: _dexDisplayEntries(n),
  }));
}

function _netInfo(network) {
  return {
    id: network.id,
    label: network.label,
    chainId: network.chainId,
    nativeSymbol: network.nativeSymbol,
    explorerTx: network.explorerTx,
    testnet: Boolean(network.testnet),
    mode: network.testnet ? 'testnet' : 'live',
    tradeEnabled: Boolean(network.testnet) || LIVE_NETWORKS.includes(network.id),
  };
}

// ---------------------------------------------------------------------------------------------
// Read-only scan + dry run (works on every configured network; never signs or sends)
// ---------------------------------------------------------------------------------------------

function _enrichScanResult(network, r) {
  if (r.cycle) return _enrichCycleResult(network, r);
  const pair = findPair(network, r.pair);
  const base = pair.base;
  const quote = pair.quote;
  return _enrichResolved(network, r, {
    base,
    quote,
    asset: r.flashAsset === base.symbol ? base : quote,
    other: r.flashAsset === base.symbol ? quote : base,
    cycle: false,
  });
}

/**
 * Multi-hop cycle rows never name a single pair: `r.pair` is the path label, so the pair-based
 * lookup above would throw. Tokens come from the path and each hop's own pair instead.
 */
function _enrichCycleResult(network, r) {
  const path = Array.isArray(r.path) && r.path.length >= 3 ? r.path.slice() : String(r.pair || '').split(/\s*->\s*/);
  const asset = findToken(network, r.flashAsset);
  const resolve = (symbol, fallback) => {
    try {
      return findToken(network, symbol);
    } catch {
      return fallback;
    }
  };
  const other = resolve(path[1] || '', asset);
  return _enrichResolved(network, r, {
    base: resolve(path[0] || asset.symbol, asset),
    quote: other,
    asset,
    other,
    cycle: true,
    path,
  });
}

function _enrichResolved(network, r, ctx) {
  const { base, quote, asset, other, cycle, path } = ctx;

  if (r.failed) {
    return {
      pair: r.pair, base: base.symbol, quote: quote.symbol, plan: null, pools: [],
      status: 'failed', statusLabel: 'Scan incomplete', failed: true,
      failureReason: r.failureReason || (r.errors && r.errors[0]) || 'Pair scan failed',
      errors: r.errors || [], elapsedMs: Number(r.elapsedMs) || null, rpcCalls: Number(r.rpcCalls) || 0,
      profitableBeforeGas: false, profitableAfterGas: false, executable: false,
    };
  }

  let plan = null;
  if (r.plan) {
    const p = r.plan;
    const hopDecimals = (symbol) => {
      try {
        return findToken(network, symbol).decimals;
      } catch {
        return asset.decimals;
      }
    };
    const outs = Array.isArray(p.outs) && p.outs.length ? p.outs : [p.out1, p.out2];
    const hops = p.hops || (Array.isArray(p.legs) ? p.legs.length : 2);
    plan = {
      direction: p.direction,
      firstDex: p.firstDex,
      secondDex: p.secondDex,
      firstDexId: p.firstDexId,
      secondDexId: p.secondDexId,
      cycle: Boolean(cycle),
      hops,
      path: cycle ? (p.path || path || null) : null,
      routeLabel: p.routeLabel || `${p.firstDex} \u2192 ${p.secondDex}`,
      amountInHuman: fmtAmount(_big(p.amountIn), asset.decimals, { maxFrac: 6 }),
      out1Human: fmtAmount(_big(p.out1), cycle && (p.path || path) ? hopDecimals((p.path || path)[1]) : other.decimals, { maxFrac: 4 }),
      out2Human: fmtAmount(_big(p.out2), asset.decimals, { maxFrac: 8 }),
      premiumHuman: fmtSignedDust(p.premium, asset.decimals, 8),
      grossProfitHuman: fmtSignedDust(p.grossProfit, asset.decimals, 8),
      netProfitHuman: fmtSignedDust(p.netProfit, asset.decimals, 8),
      netProfitRaw: _big(p.netProfit).toString(),
      // Per-hop outputs for multi-hop routes; pair plans stay on the flat first/second fields.
      legs:
        cycle && Array.isArray(p.legs)
          ? p.legs.map((leg, i) => ({
              dex: leg.dex,
              dexId: leg.dexId,
              version: leg.version,
              feeBps: leg.feeBps,
              tokenIn: leg.tokenIn,
              tokenOut: leg.tokenOut,
              outHuman:
                outs[i] === undefined || outs[i] === null
                  ? null
                  : fmtAmount(_big(outs[i]), hopDecimals(leg.tokenOut), { maxFrac: 6 }),
            }))
          : null,
    };
  }

  const hasNetAfterGas = r.netAfterGasWei !== null && r.netAfterGasWei !== undefined;
  // Gas is netted in the borrowed asset when real.scan could convert the gas cost into it
  // (1:1 for wrapped native, otherwise through a live DEX quote). Rows produced before that
  // field existed (or hand-built fixtures) keep the old wrapped-native-only rule.
  const isNativeAsset = asset.address.toLowerCase() === network.wrappedNative.toLowerCase();
  const gasNetted =
    r.gasNetted !== undefined && r.gasNetted !== null ? Boolean(r.gasNetted) : isNativeAsset && hasNetAfterGas;
  const netAfterGas = gasNetted && hasNetAfterGas ? _big(r.netAfterGasWei) : null;
  const netAfterGasPositive = netAfterGas === null ? null : netAfterGas > 0n;
  const netProfitPositive = Boolean(plan && !plan.netProfitRaw.startsWith('-') && !/^0+$/.test(plan.netProfitRaw));
  const profitableBeforeGas = netProfitPositive;
  const profitableAfterGas = gasNetted && netAfterGasPositive === true;

  let status = r.failed ? 'failed' : 'no-opportunity';
  let statusLabel = 'No edge';
  if (r.failed) statusLabel = 'Scan incomplete';
  else if (plan) {
    if (!netProfitPositive) {
      status = 'loss-before-gas';
      statusLabel = 'Loss before gas';
    } else if (!gasNetted) {
      // Gas is paid in the native coin, so it is not included in a non-native token's profit.
      status = 'profit-before-gas';
      statusLabel = 'Profit before gas';
    } else if (profitableAfterGas) {
      status = 'profitable';
      statusLabel = 'Profitable after gas';
    } else {
      status = 'loss-after-gas';
      statusLabel = 'Loss after gas';
    }
  }
  if (r.incomplete) {
    status = plan ? status : 'incomplete';
    statusLabel = plan ? `${statusLabel} · partial scan` : 'Scan incomplete';
  }

  const alternatives = (r.alternatives || []).map((alt) => {
    const altAsset = alt.flashAsset === base.symbol ? base : quote;
    const ap = alt.plan;
    return {
      direction: alt.direction,
      flashAsset: alt.flashAsset,
      flashProvider: alt.flashProvider || 'aave',
      flashProviderLabel: alt.flashProviderLabel || 'Aave V3',
      hasPlan: Boolean(ap),
      route: ap ? ap.routeLabel || `${ap.firstDex} \u2192 ${ap.secondDex}` : null,
      netProfitHuman: ap ? fmtSignedDust(ap.netProfit, altAsset.decimals, 8) : null,
    };
  });

  return {
    pair: r.pair,
    base: base.symbol,
    quote: quote.symbol,
    cycle: Boolean(cycle),
    path: cycle ? (path || null) : null,
    hops: cycle ? Number(r.hops) || (path ? path.length - 1 : null) : 2,
    flashAsset: r.flashAsset,
    flashProvider: r.flashProvider || 'aave',
    flashProviderLabel: r.flashProviderLabel || 'Aave V3',
    flashFeePercentage: r.flashFeePercentage === undefined || r.flashFeePercentage === null ? null : String(r.flashFeePercentage),
    flashFeePct: r.flashFeePct === undefined ? null : Number(r.flashFeePct),
    otherAsset: other.symbol,
    direction: r.direction,
    pools: (r.pools || []).map((p) => {
      const isV3 = p.version === 3;
      const tokenDecimals = (symbol, fallback) => {
        try {
          return findToken(network, symbol).decimals;
        } catch {
          return fallback;
        }
      };
      // Cycle hops sit on their own pairs, so each row carries its own tokenX/tokenY.
      const xDecimals = tokenDecimals(p.tokenX, base.decimals);
      const yDecimals = tokenDecimals(p.tokenY, quote.decimals);
      return {
        dex: p.dex,
        dexId: p.dexId,
        version: p.version || 2,
        pairAddress: p.pair,
        hop: p.hop || null,
        tokenX: p.tokenX || base.symbol,
        tokenY: p.tokenY || quote.symbol,
        feeBps: p.feeBps,
        liquidityUsdRaw: p.liquidityUsd === undefined || p.liquidityUsd === null ? null : String(p.liquidityUsd),
        reserveXRaw: p.version === 3 || p.reserveX === undefined || p.reserveX === null ? null : String(p.reserveX),
        reserveYRaw: p.version === 3 || p.reserveY === undefined || p.reserveY === null ? null : String(p.reserveY),
        feePct: (p.feeBps / 100).toFixed(2),
        ...(isV3
          ? {
              fee: p.fee,
              liquidity: p.liquidity === undefined || p.liquidity === null ? null : String(p.liquidity),
              reserveXHuman: null,
              reserveYHuman: null,
            }
          : {
              reserveXHuman: fmtAmount(_big(p.reserveX), xDecimals, { maxFrac: 2 }),
              reserveYHuman: fmtAmount(_big(p.reserveY), yDecimals, { maxFrac: 2 }),
            }),
        price: p.price,
        priceFormatted: fmtPrice(p.price),
      };
    }),
    priceGapPct: r.priceGapPct === null || r.priceGapPct === undefined ? null : Number(r.priceGapPct),
    priceGapText: r.priceGapPct === null || r.priceGapPct === undefined ? 'n/a' : `${Number(r.priceGapPct).toFixed(3)}%`,
    flashLiquidityHuman: fmtAmount(_big(r.flashLiquidity), asset.decimals, { maxFrac: 2 }),
    flashLiquiditySource: r.flashLiquiditySource || null,
    maxAmountHuman: fmtAmount(_big(r.maxAmount), asset.decimals, { maxFrac: 6 }),
    plan,
    gasCostNativeHuman: gasNetted && r.gasCostWei !== null && r.gasCostWei !== undefined ? fmtAmount(_big(r.gasCostWei), 18, { maxFrac: 8 }) : null,
    netAfterGasHuman: netAfterGas === null ? null : fmtSignedDust(netAfterGas, asset.decimals, 8),
    netAfterGasRaw: netAfterGas === null ? null : netAfterGas.toString(),
    netAfterGasPositive,
    gasNetted,
    gasCostAssetHuman:
      gasNetted && r.gasCostAsset !== undefined && r.gasCostAsset !== null
        ? fmtAmount(_big(r.gasCostAsset), asset.decimals, { maxFrac: 8 })
        : null,
    gasCostAssetSource: r.gasCostAssetSource || null,
    gasCostAssetError: r.gasCostAssetError || null,
    gasEstimateSource: r.gasEstimateSource || null,
    gasEstimateError: r.gasEstimateError || null,
    gasUnits: r.gasUnits === undefined || r.gasUnits === null ? null : String(r.gasUnits),
    feeMode: r.feeMode || null,
    nativeSymbol: network.nativeSymbol,
    profitableBeforeGas,
    profitableAfterGas,
    executable: profitableAfterGas,
    status,
    statusLabel,
    errors: r.errors || [],
    failed: Boolean(r.failed),
    incomplete: Boolean(r.incomplete),
    failureReason: r.failureReason || null,
    elapsedMs: Number(r.elapsedMs) || null,
    rpcCalls: Number(r.rpcCalls) || 0,
    alternatives,
  };
}

/** Live read-only scan. Returns enriched rows for the UI. */
async function scanReal({ networkName, pairs, assetSymbol, maxAmountHuman, minLiquidityUsd, scanTimeoutMs, onProgress, shouldCancel, rpcUrl } = {}) {
  const network = getNetwork(networkName);
  const pairList = (Array.isArray(pairs) ? pairs : String(pairs || '').split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);
  // Validate early so the UI gets a clear message before touching the network.
  const pairObjs = pairList.map((spec) => findPair(network, spec));
  const requestedAsset = _trimmed(assetSymbol);
  if (requestedAsset !== undefined) {
    const token = findToken(network, requestedAsset);
    const allowed = new Set();
    for (const p of pairObjs) {
      allowed.add(p.base.symbol);
      allowed.add(p.quote.symbol);
    }
    if (allowed.size > 0 && !allowed.has(token.symbol)) {
      throw new Error(
        `Borrow asset ${token.symbol} is not in the selected pairs (${pairList.join(', ')}). Pick one of their tokens or leave it on "Both directions".`
      );
    }
  }
  const maxHuman = _trimmed(maxAmountHuman);
  const minLiquidity = _trimmed(minLiquidityUsd);

  const scanStartedAt = Date.now();
  const cpuBefore = process.cpuUsage();
  const memoryBefore = process.memoryUsage();
  const raw = await scan({
    networkName: network.id,
    pairs: pairList,
    assetSymbol: requestedAsset,
    maxAmountHuman: maxHuman,
    minLiquidityUsd: minLiquidity,
    scanTimeoutMs,
    onProgress,
    shouldCancel,
    rpcUrl,
    silent: true,
  });

  const first = raw.find((r) => !r.failed) || raw[0] || null;
  const gasPriceWei = first && first.gasPriceWei !== undefined ? _big(first.gasPriceWei) : 0n;
  const premiumBps = first && first.premiumBps !== undefined ? Number(first.premiumBps) : network.aave.premiumBps;
  const results = raw.map((r) => _enrichScanResult(network, r));
  const incomplete = results.length < pairObjs.length || results.some((r) => r.failed || r.incomplete);
  const cpuUsed = process.cpuUsage(cpuBefore);
  const memoryAfter = process.memoryUsage();

  return {
    ok: true,
    network: _netInfo(network),
    rpc: 'configured endpoint',
    block: first ? first.blockNumber : null,
    premiumBps,
    premiumPct: premiumBps / 100,
    balancerFeePercentage:
      first && first.balancerFeePercentage !== undefined && first.balancerFeePercentage !== null
        ? String(first.balancerFeePercentage)
        : null,
    balancerFeeError: (first && first.balancerFeeError) || null,
    gasPriceGwei: Number(gasPriceWei) / 1e9,
    gasPriceText: fmtGwei(gasPriceWei),
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - scanStartedAt,
    performance: {
      processCpuMs: (cpuUsed.user + cpuUsed.system) / 1000,
      rssMb: memoryAfter.rss / (1024 * 1024),
      heapUsedMb: memoryAfter.heapUsed / (1024 * 1024),
      heapDeltaMb: (memoryAfter.heapUsed - memoryBefore.heapUsed) / (1024 * 1024),
    },
    results,
    summary: {
      pairs: results.filter((r) => !r.cycle).length,
      // Multi-hop cycle rows are extra results, not pairs; only reported when the pass found one.
      ...(results.some((r) => r.cycle) ? { cycles: results.filter((r) => r.cycle).length } : {}),
      ...(incomplete ? { incomplete: true } : {}),
      ...(results.some((r) => r.failed) ? { failed: results.filter((r) => r.failed).length } : {}),
      withPlan: results.filter((r) => r.plan).length,
      // `profitable` means profitable after estimated gas (only possible when gas was netted).
      profitable: results.filter((r) => r.status === 'profitable').length,
      // Positive before gas only: gas could not be converted into the borrowed asset and is paid separately.
      profitBeforeGas: results.filter((r) => r.status === 'profit-before-gas').length,
      unprofitable: results.filter((r) => r.status === 'loss-before-gas' || r.status === 'loss-after-gas').length,
    },
  };
}

/** Read-only dry run for one pair (or one fixed multi-hop cycle): optimises the route and simulates the contract with eth_call if configured. */
async function dryRunReal({ networkName, pair, route, assetSymbol, amountHuman, maxAmountHuman, minProfitHuman, contractAddress, rpcUrl } = {}) {
  const network = getNetwork(networkName);
  const routeSpec = _trimmed(route);
  const pairSpec = routeSpec ? null : _trimmed(pair) || network.pairs[0].join('/');
  const pairObj = pairSpec ? findPair(network, pairSpec) : null;
  const pinnedAsset = _trimmed(assetSymbol);
  if (pinnedAsset !== undefined) findToken(network, pinnedAsset);

  const result = await run({
    networkName: network.id,
    ...(pairObj ? { pair: `${pairObj.base.symbol}/${pairObj.quote.symbol}` } : {}),
    ...(routeSpec ? { route: routeSpec } : {}),
    assetSymbol: pinnedAsset,
    amountHuman: _trimmed(amountHuman),
    maxAmountHuman: _trimmed(maxAmountHuman),
    minProfitHuman: _trimmed(minProfitHuman),
    contractAddress: _trimmed(contractAddress),
    rpcUrl: _trimmed(rpcUrl),
    execute: false,
    json: true,
    silent: true,
  });

  if (result.reason === 'no-opportunity') {
    return {
      ok: true,
      reason: 'no-opportunity',
      network: _netInfo(network),
      pair: result.pair,
      directionsChecked: result.directionsChecked || [],
      message: result.message || 'No trade size is profitable after the flash premium and DEX fees.',
    };
  }

  const flashToken = findToken(network, result.flashAsset);
  // A cycle borrows the wrapped native and returns to it, so path[0]/path[1] give the same
  // base/quote pair view the two-leg flow uses.
  const path = Array.isArray(result.path) && result.path.length >= 2 ? result.path : null;
  const base = path ? findToken(network, path[0]) : findToken(network, pairObj.base.symbol);
  const quote = path ? findToken(network, path[1]) : findToken(network, pairObj.quote.symbol);
  const otherToken = flashToken.symbol === base.symbol ? quote : base;
  const native = network.nativeSymbol;

  const amount = _big(result.amount);
  const premium = _big(result.premium);
  const netProfit = _big(result.expectedNetProfit);
  const gasCost = _big(result.gasCostWei);
  const hasNetAfterGas = result.netAfterGasWei !== null && result.netAfterGasWei !== undefined;
  const isNativeAsset = flashToken.address.toLowerCase() === network.wrappedNative.toLowerCase();
  // real.run reports gasNetted explicitly (gas converted into the borrowed asset, 1:1 for
  // wrapped native or via a live DEX quote); older stubs without it keep the native-only rule.
  const gasNetted =
    result.gasNetted !== undefined && result.gasNetted !== null
      ? Boolean(result.gasNetted)
      : isNativeAsset && hasNetAfterGas;
  const netAfterGas = gasNetted && hasNetAfterGas ? _big(result.netAfterGasWei) : null;
  const simulated = result.simulatedProfit !== undefined && result.simulatedProfit !== null ? _big(result.simulatedProfit) : null;
  const roiPct = amount > 0n ? (Number(netProfit) / Number(amount)) * 100 : 0;
  const profitableBeforeGas = netProfit > 0n;
  const profitableAfterGas = gasNetted && netAfterGas > 0n;

  return {
    ok: true,
    reason: 'route',
    mode: 'real-dry-run',
    network: _netInfo(network),
    pair: result.pair,
    flashAsset: result.flashAsset,
    flashProvider: result.flashProvider || 'aave',
    flashProviderLabel: result.flashProviderLabel || 'Aave V3',
    flashFeePercentage:
      result.flashFeePercentage === undefined || result.flashFeePercentage === null
        ? null
        : String(result.flashFeePercentage),
    flashFeePct: result.flashFeePct === undefined ? null : Number(result.flashFeePct),
    flashDecimals: flashToken.decimals,
    flashAssetAddress: flashToken.address,
    otherAsset: otherToken.symbol,
    otherDecimals: otherToken.decimals,
    otherAssetAddress: otherToken.address,
    direction: result.direction,
    cycle: Boolean(result.cycle),
    path: path || null,
    hops: result.cycle ? Number(result.hops) || (path ? path.length - 1 : 2) : 2,
    route: {
      firstDex: result.route.first,
      firstDexId: result.route.firstDexId,
      secondDex: result.route.second,
      secondDexId: result.route.secondDexId,
      label: result.route.label || `${result.route.first} \u2192 ${result.route.second}`,
    },
    amountHuman: fmtAmount(amount, flashToken.decimals, { maxFrac: 6 }),
    amountRaw: amount.toString(),
    out1Human: fmtAmount(_big(result.out1), otherToken.decimals, { maxFrac: 4 }),
    out2Human: fmtAmount(_big(result.out2), flashToken.decimals, { maxFrac: 8 }),
    premiumHuman: fmtSignedDust(premium, flashToken.decimals, 8),
    premiumRaw: premium.toString(),
    expectedNetProfitHuman: fmtSignedDust(netProfit, flashToken.decimals, 8),
    expectedNetProfitRaw: netProfit.toString(),
    netAfterGasHuman: netAfterGas === null ? null : fmtSignedDust(netAfterGas, flashToken.decimals, 8),
    netAfterGasRaw: netAfterGas === null ? null : netAfterGas.toString(),
    netAfterGasPositive: netAfterGas === null ? null : netAfterGas > 0n,
    gasNetted,
    gasCostWei: gasCost.toString(),
    gasCostNativeHuman: fmtAmount(gasCost, 18, { maxFrac: 8 }),
    gasCostAssetHuman:
      gasNetted && result.gasCostAsset !== undefined && result.gasCostAsset !== null
        ? fmtAmount(_big(result.gasCostAsset), flashToken.decimals, { maxFrac: 8 })
        : null,
    gasCostAssetSource: result.gasCostAssetSource || null,
    gasCostAssetError: result.gasCostAssetError || null,
    gasEstimateSource: result.gasEstimateSource || null,
    gasEstimateError: result.gasEstimateError || null,
    gasUnits: result.gasUnits === undefined || result.gasUnits === null ? null : String(result.gasUnits),
    feeMode: result.feeMode || null,
    nativeSymbol: native,
    roiPct,
    profitableBeforeGas,
    // Only true when estimated gas was actually netted out (1:1 wrapped native or live DEX quote).
    profitableAfterGas,
    minProfitHuman: fmtAmount(_big(result.minProfit), flashToken.decimals, { maxFrac: 8 }),
    minProfitRaw: _big(result.minProfit).toString(),
    contractAddress: result.contractAddress || null,
    contractOwner: result.owner || null,
    contractSimulation: simulated !== null,
    simulatedProfitHuman: simulated === null ? null : fmtSignedDust(simulated, flashToken.decimals, 8),
    simulatedProfitRaw: simulated === null ? null : simulated.toString(),
    simulationError: result.simulationError || null,
    blockNumber: result.blockNumber === undefined ? null : result.blockNumber,
    premiumBps: result.premiumBps,
    balancerFeePercentage:
      result.balancerFeePercentage === undefined || result.balancerFeePercentage === null
        ? null
        : String(result.balancerFeePercentage),
    balancerFeeError: result.balancerFeeError || null,
    executed: false,
    note:
      simulated !== null
        ? `Simulated with eth_call against the deployed contract at ${result.contractAddress}. Nothing was sent.`
        : result.contractAddress
          ? 'Contract is configured but simulation did not succeed; the local AMM estimate is shown.'
          : 'No contract configured for this chain - local AMM estimate only. Nothing was sent.',
  };
}

// ---------------------------------------------------------------------------------------------
// Opportunity sniper (read-only detection loop)
// ---------------------------------------------------------------------------------------------

let _sniper = null; // { engine, network }

/**
 * Starts the read-only opportunity sniper on one network. Every cycle runs the live scanner and
 * keeps only rows that are positive AFTER estimated gas; matches are pushed to `onOpportunity`.
 * Nothing is signed, approved or sent and no key is touched. Any previous sniper is stopped first
 * so the UI can only ever follow one loop. When the engine stops itself (circuit breaker) its final
 * snapshot stays queryable through `sniperStatus()` until the user starts a new one or stops it.
 *
 * @param {object} opts
 * @param {string}  [opts.networkName] Network id (default: the configured default network).
 * @param {string[]|string} [opts.pairs] Pair labels; defaults to all configured pairs.
 * @param {string}  [opts.assetSymbol] Pin the flash-borrowed token (default: both directions).
 * @param {string}  [opts.maxAmountHuman] Cap the flash-loan size in borrowed-token units.
 * @param {number|string} [opts.minLiquidityUsd] Pool TVL floor in USD.
 * @param {number}  [opts.minNetBps] Minimum net-after-gas edge in basis points of the loan size.
 * @param {string}  [opts.minNetHuman] Minimum net-after-gas profit in borrowed-token units.
 * @param {number}  [opts.intervalMs] Delay between scan cycles (clamped 2000..600000).
 * @param {number}  [opts.scanTimeoutMs] Per-pair scan timeout.
 * @param {number}  [opts.dedupeWindowMs] Suppress the same edge for this long after emitting it.
 * @param {number}  [opts.maxConsecutiveFailures] Circuit breaker threshold.
 * @param {string}  [opts.rpcUrl] RPC override (falls back to the network default).
 * @param {string}  [opts.contractAddress] Contract used for read-only eth_estimateGas in the scan.
 * @param {(opp: object) => void} [opts.onOpportunity] Called per new positive-after-gas opportunity (JSON-safe).
 * @param {(status: object) => void} [opts.onStatus] Called after every scan cycle (success or failure).
 * @param {(info: {failures:number, message:string, cycle:number}) => void} [opts.onError] Called per failed scan cycle.
 * @param {(info: {reason:string}) => void} [opts.onStop] Called when the engine stops ('user', 'circuit-breaker').
 * @param {object} [opts.sniperModule] Injection seam for tests (defaults to src/sniper).
 * @param {Function} [opts.scan] Injection seam for tests (passed through to SniperEngine).
 * @param {Function} [opts.now] Injection seam for tests (clock passed through to SniperEngine).
 */
async function startSniper({
  networkName,
  pairs,
  assetSymbol,
  maxAmountHuman,
  minLiquidityUsd,
  minNetBps,
  minNetHuman,
  intervalMs,
  scanTimeoutMs,
  dedupeWindowMs,
  maxConsecutiveFailures,
  rpcUrl,
  contractAddress,
  onOpportunity,
  onStatus,
  onError,
  onStop,
  sniperModule,
  scan: scanFn,
  now,
} = {}) {
  const network = getNetwork(networkName);
  const { SniperEngine } = sniperModule || require('../src/sniper');
  // Construct (and validate pairs / thresholds) before stopping the previous loop, so a typo in the
  // form does not kill a healthy running sniper.
  const engine = new SniperEngine({
    networkName: network.id,
    pairs,
    assetSymbol,
    maxAmountHuman,
    minLiquidityUsd,
    minNetBps,
    minNetHuman,
    intervalMs,
    scanTimeoutMs,
    dedupeWindowMs,
    maxConsecutiveFailures,
    rpcUrl: _trimmed(rpcUrl),
    contractAddress: _trimmed(contractAddress),
    scan: scanFn,
    now,
  });

  await stopSniper();

  if (onOpportunity) engine.on('opportunity', onOpportunity);
  if (onStatus) engine.on('status', onStatus);
  if (onError) engine.on('failure', onError);
  if (onStop) engine.on('stopped', onStop);
  _sniper = { engine, network: network.id };
  await engine.start();
  return { ok: true, ...engine.status() };
}

/** Stops the active sniper loop and waits for any in-flight scan cycle to unwind. Safe to call repeatedly. */
async function stopSniper() {
  if (!_sniper) return { ok: true, running: false, status: null };
  const { engine } = _sniper;
  _sniper = null;
  try {
    await engine.stop('user');
  } catch {
    // stopping must never throw into the UI or shutdown path
  }
  return { ok: true, running: false, status: engine.status() };
}

/** Latest sniper snapshot (including a final stopped snapshot after the circuit breaker), or null. */
function sniperStatus() {
  if (!_sniper) return null;
  return _sniper.engine.status();
}

// ---------------------------------------------------------------------------------------------
// Swap watch (read-only live event feed over HTTP eth_getLogs polling)
// ---------------------------------------------------------------------------------------------

let _watch = null; // { watcher, network, pairs, pools, errors, startedAt }

/**
 * Starts one live Swap watcher for a network. Read-only: it discovers the pools of the selected
 * pairs and streams their Swap logs; nothing is signed or sent. Any previous watcher is stopped
 * first so the UI can only ever feed from one stream.
 *
 * @param {object} opts
 * @param {string}  [opts.networkName] Network id (default: the configured default network).
 * @param {string[]|string} [opts.pairs] Pair labels; defaults to all configured pairs.
 * @param {number}  [opts.intervalMs] Poll interval (clamped 250..600000).
 * @param {string}  [opts.rpcUrl] RPC override (falls back to the network default).
 * @param {(swap: object) => void} [opts.onSwap] Called per normalized swap (JSON-safe).
 * @param {(status: object) => void} [opts.onStatus] Called after every successful poll.
 * @param {(info: {failures:number, message:string}) => void} [opts.onError] Called per failed poll.
 * @param {(info: {reason:string}) => void} [opts.onStop] Called when the watcher stops itself.
 * @param {object} [opts.provider] Injection seam for tests (skips RPC discovery of a provider).
 * @param {object} [opts.watcherModule] Injection seam for tests (defaults to src/watcher).
 */
async function startWatch({ networkName, pairs, intervalMs, rpcUrl, onSwap, onStatus, onError, onStop, provider: providerOverride, watcherModule } = {}) {
  const network = getNetwork(networkName);
  const pairList = (Array.isArray(pairs) ? pairs : String(pairs || '').split(','))
    .map((s) => String(s).trim())
    .filter(Boolean);
  // Validate pair labels before touching the network so the UI gets a clear message.
  const specs = pairList.length > 0 ? pairList : network.pairs.map((p) => p.join('/'));
  for (const spec of specs) findPair(network, spec);

  await stopWatch();

  const provider = providerOverride || (await chain.createProvider(network, _trimmed(rpcUrl)));
  const { discoverPools, SwapWatcher } = watcherModule || require('../src/watcher');
  const { pools, errors } = await discoverPools({ provider, network, pairs: specs });
  if (pools.length === 0) {
    throw new Error(
      `No watchable pools found on ${network.label} for ${specs.join(', ')} ` +
        `(discovery reported ${errors.length} error(s)${errors[0] ? `: ${errors[0].error}` : ''}).`
    );
  }

  const watcher = new SwapWatcher({
    provider,
    pools,
    intervalMs: intervalMs === undefined || intervalMs === null ? undefined : Number(intervalMs),
  });
  if (onSwap) watcher.on('swap', onSwap);
  if (onStatus) watcher.on('status', onStatus);
  if (onError) watcher.on('failure', onError);
  if (onStop) watcher.on('stopped', onStop);
  await watcher.start();

  _watch = {
    watcher,
    network: network.id,
    pairs: specs,
    pools: pools.length,
    venues: [...new Set(pools.map((p) => p.venueId))],
    errors,
    startedAt: watcher.startedAt,
  };
  return {
    ok: true,
    network: network.id,
    pairs: specs,
    pools: pools.length,
    venues: _watch.venues,
    discoveryErrors: errors,
    status: watcher.status(),
  };
}

/** Stops the active watcher (no-op when none is running). Safe to call repeatedly. */
async function stopWatch() {
  if (!_watch) return { ok: true, running: false };
  const { watcher } = _watch;
  _watch = null;
  try {
    await watcher.stop('user');
  } catch {
    // a dead RPC during shutdown is fine
  }
  return { ok: true, running: false, status: watcher.status() };
}

/** Snapshot of the active watcher, or null when none is running. */
function watchStatus() {
  if (!_watch) return null;
  return {
    network: _watch.network,
    pairs: _watch.pairs,
    pools: _watch.pools,
    venues: _watch.venues,
    discoveryErrors: _watch.errors,
    startedAt: _watch.startedAt,
    status: _watch.watcher.status(),
  };
}

/**
 * Runs one read-only Aave V3 liquidation scan. It only reads the chain (event discovery,
 * account/reserve/oracle reads through eth_call) and computes estimates; it never signs,
 * never sends and never approves anything.
 *
 * @param {object} opts
 * @param {string}  [opts.networkName] Network id (default: the configured default network).
 * @param {string}  [opts.user] Explicit account to check instead of event discovery.
 * @param {number}  [opts.windowBlocks] Block window for activity discovery.
 * @param {number}  [opts.fromBlock] Window start (overrides windowBlocks).
 * @param {number}  [opts.toBlock] Window end (default: current head).
 * @param {string|number} [opts.minHealthFactor] Report positions below this health factor.
 * @param {number}  [opts.maxCandidates] Cap on accounts checked per scan.
 * @param {string}  [opts.rpcUrl] RPC override (falls back to the network default).
 * @param {(progress: object) => void} [opts.onProgress] Called per scan stage.
 * @param {object} [opts.provider] Injection seam for tests (skips RPC discovery of a provider).
 * @param {object} [opts.liquidationsModule] Injection seam for tests (defaults to src/liquidations).
 */
async function scanLiquidations({ networkName, user, windowBlocks, fromBlock, toBlock, minHealthFactor, maxCandidates, rpcUrl, onProgress, provider: providerOverride, liquidationsModule } = {}) {
  const network = getNetwork(networkName);
  const provider = providerOverride || (await chain.createProvider(network, _trimmed(rpcUrl)));
  const { scanLiquidations: scan } = liquidationsModule || require('../src/liquidations');
  return scan({
    networkName: network.id,
    provider,
    user,
    windowBlocks,
    fromBlock,
    toBlock,
    minHealthFactor,
    maxCandidates,
    onProgress,
  });
}

// ---------------------------------------------------------------------------------------------
// Testnet (Sepolia) wallet actions through the local MetaMask bridge
// ---------------------------------------------------------------------------------------------

function _nowIso() {
  return new Date().toISOString();
}

function _walletError(err) {
  const code = err && err.code;
  const msg = String((err && err.message) || err || 'Wallet error');
  if (Number(code) === 4001 || /user rejected|user denied|rejected the request|denied transaction/i.test(msg)) {
    return new Error('Request rejected in MetaMask. Nothing was sent.');
  }
  if (code === 'NOT_CONNECTED') return new Error('Connect MetaMask first.');
  if (/no matching key|not been authorized/i.test(msg)) return new Error('MetaMask is not authorised for this account yet. Click "Connect MetaMask" and approve the request.');
  return new Error(msg);
}

/** Like `_walletError` but returns a plain message (used by the IPC view-model paths). */
function _walletErrorMessage(err) {
  return _walletError(err).message;
}

async function _getProvider(network, override, rpcUrl) {
  if (override === null) return null; // explicit "no RPC" (offline tests / view without network)
  if (override) return override;
  return chain.createProvider(network, _trimmed(rpcUrl));
}

/** Mainnet networks where the desktop app may deploy and execute. BSC / Polygon stay scan-only. */
const LIVE_NETWORKS = ['base', 'ethereum', 'arbitrum'];

/** Short human label without the "Testnet" suffix: "Sepolia Testnet" -> "Sepolia", "Base" -> "Base". */
function _shortLabel(network) {
  return String(network.label || network.id).replace(/\s+Testnet$/i, '');
}

/**
 * Guard for the trading actions. Testnets (Sepolia) are always allowed; mainnet deployment/execution is
 * restricted to the researched, venue-compatible networks. BSC/Polygon can still be scanned read-only.
 */
function _assertTradeEnabled(network) {
  if (network.testnet) return;
  if (!LIVE_NETWORKS.includes(network.id)) {
    throw new Error(
      `${network.label} is not enabled for in-app live deployment or trading. Use ${LIVE_NETWORKS.map((id) => getNetwork(id).label).join(', ')} (${network.label} is available for read-only scans).`
    );
  }
}

async function _sendTx(bridge, tx) {
  if (!bridge || typeof bridge.sendTransaction !== 'function') throw new Error('Wallet bridge is not available.');
  try {
    return await bridge.sendTransaction(tx);
  } catch (err) {
    throw _walletError(err);
  }
}

async function _waitReceipt(provider, txHash, timeoutMs = 180000) {
  if (!provider || typeof provider.waitForTransaction !== 'function') return null;
  try {
    const receipt = await provider.waitForTransaction(txHash, 1, timeoutMs);
    return receipt || null;
  } catch {
    // ethers may throw on timeout; check once more below
    try {
      return (await provider.getTransactionReceipt(txHash)) || null;
    } catch {
      return null;
    }
  }
}

function _receiptSummary(receipt) {
  const status = Number(receipt.status) === 1 ? 'success' : 'reverted';
  const gasUsed = receipt.gasUsed !== undefined && receipt.gasUsed !== null ? _big(receipt.gasUsed) : 0n;
  let gasPrice = 0n;
  if (receipt.gasPrice !== undefined && receipt.gasPrice !== null) gasPrice = _big(receipt.gasPrice);
  else if (receipt.effectiveGasPrice !== undefined && receipt.effectiveGasPrice !== null) gasPrice = _big(receipt.effectiveGasPrice);
  return {
    status,
    gasUsed: gasUsed.toString(),
    feeRaw: (gasUsed * gasPrice).toString(),
    blockNumber: Number.isInteger(receipt.blockNumber) ? receipt.blockNumber : null,
  };
}

function _parseArbEvent(artifact, contractAddress, receipt) {
  const iface = new ethers.Interface(artifact.abi);
  for (const log of receipt.logs || []) {
    if (String(log.address || '').toLowerCase() !== String(contractAddress || '').toLowerCase()) continue;
    try {
      const parsed = iface.parseLog({ topics: log.topics, data: log.data });
      if (parsed && parsed.name === 'ArbExecuted') {
        return { asset: parsed.args.asset, amount: parsed.args.amount, premium: parsed.args.premium, profit: parsed.args.profit };
      }
    } catch {
      // unrelated log
    }
  }
  return null;
}

function _applyReceipt(entry, receipt, artifact) {
  const sum = _receiptSummary(receipt);
  entry.status = sum.status;
  entry.gasUsed = sum.gasUsed;
  entry.feeRaw = sum.feeRaw;
  entry.blockNumber = sum.blockNumber;
  if (entry.type === 'deploy') {
    if (sum.status === 'success') {
      if (receipt.contractAddress) entry.contractAddress = receipt.contractAddress;
      if (!entry.contractAddress) {
        entry.status = 'failed';
        entry.error = 'Deployment succeeded but the receipt had no contract address.';
      }
    } else {
      entry.error = 'Deployment transaction reverted on-chain.';
    }
  } else if (entry.type === 'execute') {
    if (sum.status === 'success') {
      const event = artifact && entry.contractAddress ? _parseArbEvent(artifact, entry.contractAddress, receipt) : null;
      if (event) {
        entry.profitRaw = event.profit.toString();
        entry.premiumRaw = event.premium.toString();
        entry.eventAmountRaw = event.amount.toString();
      } else if (entry.profitRaw === undefined) {
        entry.profitRaw = '0';
      }
    } else {
      entry.error = 'Transaction reverted on-chain; only gas was spent.';
    }
  } else if (sum.status === 'reverted') {
    entry.error = 'Transaction reverted on-chain.';
  }
  return entry;
}

/**
 * Runs a synchronous read-modify-write against the latest state on disk. Operations load state before
 * awaiting wallet/RPC work, so saving that stale object would overwrite concurrent history entries or a
 * contract address. Reloading inside each atomic update keeps all operations' writes intact.
 */
function _updateState(stateDir, mutate, networkId = TESTNET_ID) {
  const loaded = loadState(stateDir, networkId);
  mutate(loaded.state);
  return saveState(stateDir, loaded.state, networkId);
}

/** Inserts or replaces one history entry (matched by id) in the latest on-disk state. */
function _upsertHistory(stateDir, entry, mutateState, networkId = TESTNET_ID) {
  return _updateState(
    stateDir,
    (state) => {
      const idx = state.history.findIndex((e) => e.id === entry.id);
      if (idx === -1) state.history.push(entry);
      else state.history[idx] = entry;
      if (mutateState) mutateState(state);
    },
    networkId
  );
}

/**
 * After a receipt is mined: verify the deployment on-chain and persist the contract address.
 * A failed post-receipt verification is a failed deployment entry (never a successful one with an error).
 */
async function _finalizeWithChain(provider, stateDir, entry, receipt, artifact, networkId = TESTNET_ID) {
  _applyReceipt(entry, receipt, artifact);
  if (entry.type === 'deploy' && entry.status === 'success' && entry.contractAddress) {
    try {
      const code = provider ? await provider.getCode(entry.contractAddress) : '0x';
      if (!code || code === '0x') {
        entry.status = 'failed';
        entry.error = 'No contract code found at the deployed address.';
      } else {
        const contract = new ethers.Contract(entry.contractAddress, artifact.abi, provider);
        const owner = await contract.owner();
        const pool = await contract.POOL();
        entry.owner = owner;
        entry.pool = pool;
      }
    } catch (err) {
      entry.status = 'failed';
      entry.error = `Deployed, but the contract could not be verified: ${(err && err.message) || err}`;
    }
    if (entry.status !== 'success') {
      delete entry.owner;
      delete entry.pool;
    }
  }
  _upsertHistory(
    stateDir,
    entry,
    (state) => {
      if (entry.type === 'deploy' && entry.status === 'success' && entry.contractAddress) {
        state.contractAddress = entry.contractAddress;
      }
    },
    networkId
  );
  return entry;
}

/** Re-checks pending history entries against the chain (called on every trade-workspace refresh). */
async function _reconcilePending(provider, stateDir, state, artifact, networkId = TESTNET_ID) {
  if (!provider) return;
  for (const entry of state.history) {
    if (!entry || entry.status !== 'pending' || !entry.txHash) continue;
    let receipt = null;
    try {
      receipt = await provider.getTransactionReceipt(entry.txHash);
    } catch {
      receipt = null;
    }
    if (!receipt) continue;
    await _finalizeWithChain(provider, stateDir, entry, receipt, artifact, networkId);
  }
}

function _networkInfo(network) {
  const testnet = Boolean(network.testnet);
  return {
    id: network.id,
    label: network.label,
    chainId: network.chainId,
    testnet,
    mode: testnet ? 'testnet' : 'live',
    // Whether the desktop app may deploy/execute on this network (BSC / Polygon stay scan-only).
    tradeEnabled: testnet || LIVE_NETWORKS.includes(network.id),
    nativeSymbol: network.nativeSymbol,
    wrappedNative: network.wrappedNative,
    wrappedSymbol: Object.keys(network.tokens).find((s) => network.tokens[s].address.toLowerCase() === network.wrappedNative.toLowerCase()) || 'WETH',
    rpc: resolveRpc(network),
    explorerTx: network.explorerTx,
    explorerAddress: network.explorerAddress || null,
    explorerBlock: network.explorerBlock || null,
    explorerName: network.explorerName || 'Block explorer',
    aave: {
      pool: network.aave.pool,
      addressesProvider: network.aave.addressesProvider,
      premiumBps: network.aave.premiumBps,
      faucet: network.aave.faucet || null,
      faucetUrl: network.aave.faucetUrl || null,
    },
    tokens: Object.entries(network.tokens).map(([symbol, t]) => ({
      symbol,
      address: t.address,
      decimals: t.decimals,
      faucetAmount: t.faucetAmount || null,
      wrappedNative: t.address.toLowerCase() === network.wrappedNative.toLowerCase(),
    })),
    pairs: network.pairs.map(([a, b]) => `${a}/${b}`),
    dexes: _dexDisplayEntries(network),
    faucets: (network.faucets || []).map((f) => ({ name: f.name, url: f.url })),
  };
}

/** Connects MetaMask through the wallet bridge and makes sure it is on the selected network. */
async function connectTestnet({ bridge, networkName, rpcUrl } = {}) {
  const network = getNetwork(networkName || TESTNET_ID);
  if (!bridge || typeof bridge.connect !== 'function') throw new Error('Wallet bridge is not available.');
  const explorerBase = network.explorerAddress ? network.explorerAddress.replace(/address\/?$/, '') : undefined;
  try {
    const res = await bridge.connect({
      chainId: network.chainId,
      chainName: _shortLabel(network),
      nativeSymbol: network.nativeSymbol,
      rpcUrl: resolveRpc(network, _trimmed(rpcUrl)),
      explorerUrl: explorerBase,
    });
    return { ok: true, account: res.account, chainId: res.chainId };
  } catch (err) {
    throw _walletError(err);
  }
}

/**
 * Full trade-workspace view for any configured network (Sepolia testnet or a live mainnet): live
 * balances, deployed contract state, real P&L from receipts and the persisted transaction history.
 * Works offline (rpcError set, cached history still shown). `mode` is 'testnet' or 'live'.
 */
async function getTestnetView({ stateDir, wallet, provider: providerOverride, networkName, rpcUrl } = {}) {
  const network = getNetwork(networkName || TESTNET_ID);
  const mode = network.testnet ? 'testnet' : 'live';
  const artifact = loadArtifact({ quiet: true });
  let loaded = loadState(stateDir, network.id);
  let state = loaded.state;
  const walletInfo = wallet && typeof wallet === 'object' ? wallet : {};
  const account = typeof walletInfo.account === 'string' && ADDRESS_RE.test(walletInfo.account) ? walletInfo.account : null;

  let rpcError = null;
  let provider = null;
  try {
    provider = await _getProvider(network, providerOverride, rpcUrl);
  } catch (err) {
    rpcError = (err && err.message) || String(err);
  }

  let blockNumber = null;
  let gasPriceWei = 0n;
  if (provider) {
    try {
      await _reconcilePending(provider, stateDir, state, artifact, network.id);
      // Reconcile writes fresh state to disk (including a newly verified contract address); reload so this
      // same view reflects it instead of rendering the pre-reconcile snapshot.
      loaded = loadState(stateDir, network.id);
      state = loaded.state;
      const [block, gasPrice] = await Promise.all([
        chain.readLatestBlock(provider).catch(() => null),
        chain.getGasPrice(provider).catch(() => 0n),
      ]);
      if (block) blockNumber = block.number;
      gasPriceWei = gasPrice || 0n;
    } catch (err) {
      rpcError = rpcError || (err && err.message) || String(err);
    }
  }

  // ---- Contract state ----
  const contract = {
    address: state.contractAddress,
    deployed: false,
    owner: null,
    ownerMatches: null,
    pool: null,
    poolMatches: null,
    addressesProvider: null,
    providerMatches: null,
    // Per-router whitelist status read from the deployed contract (isRouterAllowed); null when unknown.
    routers: [],
    routersOk: null,
    explorerUrl: state.contractAddress && network.explorerAddress ? `${network.explorerAddress}${state.contractAddress}` : null,
    error: null,
  };
  if (state.contractAddress && provider) {
    try {
      const code = await provider.getCode(state.contractAddress);
      if (code && code !== '0x') {
        const c = new ethers.Contract(state.contractAddress, artifact.abi, provider);
        const [owner, pool, addressesProvider] = await Promise.all([c.owner(), c.POOL(), c.ADDRESSES_PROVIDER()]);
        contract.deployed = true;
        contract.owner = owner;
        contract.ownerMatches = account ? String(owner).toLowerCase() === account.toLowerCase() : null;
        contract.pool = pool;
        contract.poolMatches = String(pool).toLowerCase() === network.aave.pool.toLowerCase();
        contract.addressesProvider = addressesProvider;
        contract.providerMatches = String(addressesProvider).toLowerCase() === network.aave.addressesProvider.toLowerCase();
        contract.routers = await Promise.all(
          _deploymentRouters(network).map(async (router) => {
            let allowed = null;
            try {
              allowed = Boolean(await c.isRouterAllowed(router));
            } catch {
              allowed = null;
            }
            return { address: router, short: shortAddress(router, 8, 6), allowed };
          })
        );
        contract.routersOk = contract.routers.length > 0 && contract.routers.every((r) => r.allowed === true);
      } else {
        contract.error = 'No contract code at the saved address. Deploy the contract again.';
      }
    } catch (err) {
      contract.error = `Could not read the deployed contract: ${(err && err.message) || err}`;
    }
  }

  // ---- Balances ----
  const balances = [];
  let nativeBalance = null;
  if (account && provider) {
    try {
      nativeBalance = await provider.getBalance(account);
    } catch (err) {
      rpcError = rpcError || (err && err.message) || String(err);
    }
  }
  balances.push({
    symbol: network.nativeSymbol,
    name: network.testnet ? 'Sepolia Ether' : `${_shortLabel(network)} ${network.nativeSymbol}`,
    address: null,
    decimals: 18,
    isNative: true,
    wrappedNative: false,
    mintable: false,
    faucetAmount: null,
    raw: nativeBalance === null ? null : nativeBalance.toString(),
    human: nativeBalance === null ? null : fmtAmount(nativeBalance, 18, { maxFrac: 6 }),
  });
  const tokenEntries = Object.entries(network.tokens);
  const tokenBalances = await Promise.all(
    tokenEntries.map(async ([symbol, t]) => {
      let raw = null;
      if (account && provider) {
        try {
          const erc20 = new ethers.Contract(t.address, chain.ERC20_ABI, provider);
          raw = await erc20.balanceOf(account);
        } catch {
          raw = null;
        }
      }
      return { symbol, token: t, raw };
    })
  );
  for (const { symbol, token, raw } of tokenBalances) {
    balances.push({
      symbol,
      name: symbol,
      address: token.address,
      decimals: token.decimals,
      isNative: false,
      wrappedNative: token.address.toLowerCase() === network.wrappedNative.toLowerCase(),
      mintable: Boolean(token.faucetAmount),
      faucetAmount: token.faucetAmount || null,
      raw: raw === null ? null : raw.toString(),
      human: raw === null ? null : fmtAmount(raw, token.decimals, { maxFrac: 6 }),
    });
  }

  const pnl = computePnl(network, state.history);
  const history = formatHistory(network, state.history);

  return {
    ok: true,
    mode,
    network: _networkInfo(network),
    rpcError,
    blockNumber,
    gasPriceGwei: Number(gasPriceWei) / 1e9,
    gasPriceText: gasPriceWei > 0n ? fmtGwei(gasPriceWei) : null,
    wallet: {
      connected: Boolean(account),
      account,
      chainId: walletInfo.chainId ?? null,
      chainOk: walletInfo.chainId === null || walletInfo.chainId === undefined ? null : Number(walletInfo.chainId) === network.chainId,
      bridge: {
        running: Boolean(walletInfo.running),
        browserConnected: Boolean(walletInfo.browserConnected),
        pending: Boolean(walletInfo.pending),
        provider: walletInfo.provider || null,
      },
    },
    contract,
    balances,
    pnl,
    history,
    stateFile: loaded.file,
    savedAt: state.updatedAt,
  };
}

/**
 * Deploys FlashLoanArbitrage on the selected network with the constructor arg = Aave
 * PoolAddressesProvider and every enabled venue router as the initial whitelist (owner = sender).
 * Testnets and the live networks in LIVE_NETWORKS are allowed; BSC / Polygon are refused.
 */
async function deployTestnetContract({ bridge, account, stateDir, provider: providerOverride, networkName, rpcUrl } = {}) {
  const network = getNetwork(networkName || TESTNET_ID);
  _assertTradeEnabled(network);
  if (!account || !ADDRESS_RE.test(String(account))) throw new Error('Connect MetaMask first.');
  const provider = await _getProvider(network, providerOverride, rpcUrl);
  const artifact = loadArtifact({ quiet: true });
  const label = _shortLabel(network);

  // Sanity-check the Aave provider and every router before asking the user to pay gas.
  const poolFromProvider = await new ethers.Contract(network.aave.addressesProvider, ['function getPool() view returns (address)'], provider).getPool();
  if (String(poolFromProvider).toLowerCase() !== network.aave.pool.toLowerCase()) {
    throw new Error(`Aave PoolAddressesProvider.getPool() does not match the configured ${label} Pool; refusing to deploy.`);
  }
  const routers = _deploymentRouters(network);
  if (routers.length === 0) throw new Error(`No enabled DEX router is configured for ${label}; refusing to deploy.`);
  for (const router of routers) {
    let code = null;
    try {
      code = await provider.getCode(router);
    } catch (err) {
      throw new Error(`Could not verify router ${shortAddress(router)} on ${label}: ${(err && err.message) || err}`);
    }
    if (!code || code === '0x') {
      throw new Error(`Configured router ${shortAddress(router)} has no contract code on ${label}; refusing to deploy.`);
    }
  }
  const balance = await provider.getBalance(account);
  if (balance === 0n) {
    throw new Error(
      network.testnet
        ? `Wallet ${shortAddress(account)} has no ${network.nativeSymbol} for deployment gas. Use a Sepolia faucet first.`
        : `Wallet ${shortAddress(account)} has no ${network.nativeSymbol} for deployment gas. Fund the account on ${label} first.`
    );
  }

  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, provider);
  const deployTx = await factory.getDeployTransaction(network.aave.addressesProvider, routers);
  const data = deployTx && deployTx.data;
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]+$/.test(data)) {
    throw new Error('Could not encode the FlashLoanArbitrage deployment transaction.');
  }
  let gasLimit;
  try {
    const estimate = await provider.estimateGas({ from: account, data });
    gasLimit = (estimate * 125n) / 100n + 20000n;
  } catch {
    gasLimit = 1500000n; // MetaMask simulates and shows the real fee before the user confirms
  }

  const entry = {
    id: newId('deploy'),
    type: 'deploy',
    at: _nowIso(),
    status: 'pending',
    account,
    network: network.id,
    contractAddress: null,
  };
  _upsertHistory(stateDir, entry, undefined, network.id);

  let txHash;
  try {
    // No `to` field = contract creation transaction.
    txHash = await _sendTx(bridge, { from: account, data, gas: gasLimit });
  } catch (err) {
    entry.status = 'failed';
    entry.error = err.message;
    _upsertHistory(stateDir, entry, undefined, network.id);
    throw err;
  }
  entry.txHash = txHash;
  _upsertHistory(stateDir, entry, undefined, network.id);

  const receipt = await _waitReceipt(provider, txHash);
  const explorerUrl = `${network.explorerTx}${txHash}`;
  if (!receipt) {
    return { ok: true, pending: true, txHash, explorerUrl, status: 'pending', mode: network.testnet ? 'testnet' : 'live' };
  }
  await _finalizeWithChain(provider, stateDir, entry, receipt, artifact, network.id);
  // Only a deployment that was fully verified on-chain is reported as the contract address.
  const verified = entry.status === 'success';
  return {
    ok: true,
    pending: false,
    mode: network.testnet ? 'testnet' : 'live',
    network: _netInfo(network),
    txHash,
    explorerUrl,
    status: entry.status,
    error: entry.error || null,
    contractAddress: verified ? entry.contractAddress || null : null,
    owner: verified ? entry.owner || null : null,
    pool: verified ? entry.pool || null : null,
    ownerMatches: verified && entry.owner ? String(entry.owner).toLowerCase() === account.toLowerCase() : null,
    poolMatches: verified && entry.pool ? String(entry.pool).toLowerCase() === network.aave.pool.toLowerCase() : null,
    feeHuman: entry.feeRaw ? fmtAmount(BigInt(entry.feeRaw), 18, { maxFrac: 8 }) : null,
    nativeSymbol: network.nativeSymbol,
    blockNumber: entry.blockNumber || null,
  };
}

/** Mints test tokens from the Aave faucet contract via a MetaMask transaction (testnets only). */
async function mintTestnetToken({ bridge, account, stateDir, symbol, provider: providerOverride, networkName, rpcUrl } = {}) {
  const network = getNetwork(networkName || TESTNET_ID);
  _assertTradeEnabled(network);
  if (!account || !ADDRESS_RE.test(String(account))) throw new Error('Connect MetaMask first.');
  const token = findToken(network, symbol);
  if (!token.faucetAmount) {
    throw new Error(`${token.symbol} is not mintable from the Aave faucet. Wrap test ${network.nativeSymbol} to get ${token.symbol} instead.`);
  }
  if (!network.aave.faucet) throw new Error(`No faucet is configured for ${network.label}.`);
  const provider = await _getProvider(network, providerOverride, rpcUrl);
  const amountRaw = parseAmount(token.faucetAmount, token.decimals, 'faucet amount');
  const iface = new ethers.Interface(['function mint(address token, address to, uint256 amount)']);
  const data = iface.encodeFunctionData('mint', [token.address, account, amountRaw]);

  const entry = {
    id: newId('mint'),
    type: 'faucet',
    at: _nowIso(),
    status: 'pending',
    account,
    network: network.id,
    symbol: token.symbol,
    amountRaw: amountRaw.toString(),
    amountHuman: token.faucetAmount,
  };
  _upsertHistory(stateDir, entry, undefined, network.id);

  let txHash;
  try {
    txHash = await _sendTx(bridge, { from: account, to: network.aave.faucet, data });
  } catch (err) {
    entry.status = 'failed';
    entry.error = err.message;
    _upsertHistory(stateDir, entry, undefined, network.id);
    throw err;
  }
  entry.txHash = txHash;
  _upsertHistory(stateDir, entry, undefined, network.id);

  const receipt = await _waitReceipt(provider, txHash);
  const explorerUrl = `${network.explorerTx}${txHash}`;
  if (!receipt) return { ok: true, pending: true, txHash, explorerUrl, status: 'pending', symbol: token.symbol, amountHuman: token.faucetAmount };
  const artifact = loadArtifact({ quiet: true });
  await _finalizeWithChain(provider, stateDir, entry, receipt, artifact, network.id);
  return {
    ok: true,
    pending: false,
    txHash,
    explorerUrl,
    status: entry.status,
    error: entry.error || null,
    symbol: token.symbol,
    amountHuman: token.faucetAmount,
    feeHuman: entry.feeRaw ? fmtAmount(BigInt(entry.feeRaw), 18, { maxFrac: 8 }) : null,
    nativeSymbol: network.nativeSymbol,
  };
}

/** Wraps native ETH into WETH (WETH.deposit() payable) via MetaMask on the selected network. */
async function wrapTestnetEth({ bridge, account, stateDir, amountHuman, provider: providerOverride, networkName, rpcUrl } = {}) {
  const network = getNetwork(networkName || TESTNET_ID);
  _assertTradeEnabled(network);
  if (!account || !ADDRESS_RE.test(String(account))) throw new Error('Connect MetaMask first.');
  const amountRaw = parseAmount(_trimmed(amountHuman), 18, 'wrap amount');
  if (amountRaw <= 0n) throw new Error('Wrap amount must be greater than 0.');
  if (amountRaw > ethers.parseEther('1')) throw new Error('Wrap amount is capped at 1 ETH per transaction.');
  const weth = Object.entries(network.tokens).find(([, t]) => t.address.toLowerCase() === network.wrappedNative.toLowerCase());
  if (!weth) throw new Error(`No wrapped native token is configured for ${network.label}.`);
  const [wethSymbol, wethToken] = weth;
  const provider = await _getProvider(network, providerOverride, rpcUrl);
  if (provider) {
    const bal = await provider.getBalance(account);
    if (bal < amountRaw) {
      throw new Error(`Wallet ${shortAddress(account)} has only ${fmtAmount(bal, 18, { maxFrac: 6 })} ${network.nativeSymbol}; it cannot wrap ${fmtAmount(amountRaw, 18, { maxFrac: 6 })} ${network.nativeSymbol}.`);
    }
  }
  const iface = new ethers.Interface(['function deposit() payable']);
  const data = iface.encodeFunctionData('deposit', []);
  const amountText = fmtAmount(amountRaw, 18, { maxFrac: 6 });

  const entry = {
    id: newId('wrap'),
    type: 'wrap',
    at: _nowIso(),
    status: 'pending',
    account,
    network: network.id,
    symbol: wethSymbol,
    amountRaw: amountRaw.toString(),
    amountHuman: amountText,
  };
  _upsertHistory(stateDir, entry, undefined, network.id);

  let txHash;
  try {
    txHash = await _sendTx(bridge, { from: account, to: wethToken.address, data, value: amountRaw });
  } catch (err) {
    entry.status = 'failed';
    entry.error = err.message;
    _upsertHistory(stateDir, entry, undefined, network.id);
    throw err;
  }
  entry.txHash = txHash;
  _upsertHistory(stateDir, entry, undefined, network.id);

  const receipt = await _waitReceipt(provider, txHash);
  const explorerUrl = `${network.explorerTx}${txHash}`;
  if (!receipt) return { ok: true, pending: true, txHash, explorerUrl, status: 'pending', symbol: wethSymbol, amountHuman: amountText };
  const artifact = loadArtifact({ quiet: true });
  await _finalizeWithChain(provider, stateDir, entry, receipt, artifact, network.id);
  return {
    ok: true,
    pending: false,
    txHash,
    explorerUrl,
    status: entry.status,
    error: entry.error || null,
    symbol: wethSymbol,
    amountHuman: amountText,
    feeHuman: entry.feeRaw ? fmtAmount(BigInt(entry.feeRaw), 18, { maxFrac: 8 }) : null,
    nativeSymbol: network.nativeSymbol,
  };
}

/**
 * Every DEX router the prepared transaction will call, taken from the encoded prepareOnly result
 * (`params.routerBuy/routerSell` for the two-leg entry points, leg routers for the advanced ones).
 */
function _preparedRouters(result) {
  const routers = new Set();
  const add = (value) => {
    if (typeof value === 'string' && ADDRESS_RE.test(value)) routers.add(value.toLowerCase());
  };
  if (result && result.params) {
    add(result.params.routerBuy);
    add(result.params.routerSell);
  }
  if (result && result.advancedParams) {
    const legs = Array.isArray(result.advancedParams.legs)
      ? result.advancedParams.legs
      : [result.advancedParams.leg1, result.advancedParams.leg2];
    for (const leg of legs) {
      if (leg) add(leg.router);
    }
  }
  return [...routers];
}

/**
 * Builds the arbitrage route for the selected network, simulates it with eth_call against the deployed
 * contract, checks the on-chain router whitelist and profit-after-gas guards, then asks MetaMask to sign +
 * broadcast the execute transaction. The receipt and its ArbExecuted event are the only source of realised
 * profit. Live networks (Base / Ethereum / Arbitrum) require a positive estimate after gas; Sepolia keeps the
 * legacy behaviour where a missing gas conversion is tolerated.
 */
async function executeTestnetArbitrage({
  bridge,
  account,
  stateDir,
  pair,
  assetSymbol,
  amountHuman,
  maxAmountHuman,
  minProfitHuman,
  provider: providerOverride,
  networkName,
  rpcUrl,
} = {}) {
  const network = getNetwork(networkName || TESTNET_ID);
  _assertTradeEnabled(network);
  const label = _shortLabel(network);
  const gasHint = network.testnet
    ? 'Use a Sepolia faucet first.'
    : `Fund the account with ${network.nativeSymbol} on ${label} first.`;
  if (!account || !ADDRESS_RE.test(String(account))) throw new Error('Connect MetaMask first.');
  const pairSpec = _trimmed(pair) || network.pairs[0].join('/');
  const pairObj = findPair(network, pairSpec);
  const pinnedAsset = _trimmed(assetSymbol);
  if (pinnedAsset !== undefined) findToken(network, pinnedAsset);

  const minProfitInput = _trimmed(minProfitHuman);
  if (minProfitInput === undefined) {
    throw new Error('Enter a minimum profit greater than 0 before executing (in the borrowed token).');
  }
  if (!/^\d+(\.\d+)?$/.test(minProfitInput) || !(Number(minProfitInput) > 0)) {
    throw new Error('Min profit must be a positive decimal number in the borrowed token.');
  }

  const artifact = loadArtifact({ quiet: true });
  const contractAddress = loadState(stateDir, network.id).state.contractAddress;
  if (!contractAddress) throw new Error('Deploy the FlashLoanArbitrage contract first.');
  const provider = await _getProvider(network, providerOverride, rpcUrl);

  const code = await provider.getCode(contractAddress);
  if (!code || code === '0x') throw new Error(`No contract code at ${contractAddress} on ${network.label}. Deploy the contract again.`);
  const contract = new ethers.Contract(contractAddress, artifact.abi, provider);
  const [owner, contractPool, contractProvider] = await Promise.all([contract.owner(), contract.POOL(), contract.ADDRESSES_PROVIDER()]);
  if (String(owner).toLowerCase() !== String(account).toLowerCase()) {
    throw new Error(
      `The deployed contract is owned by ${shortAddress(owner, 8, 6)}, but MetaMask is connected as ${shortAddress(account, 8, 6)}. executeArbitrage is owner-only: switch to the owner account or deploy a new contract.`
    );
  }
  if (String(contractPool).toLowerCase() !== network.aave.pool.toLowerCase()) {
    throw new Error(
      `The deployed contract points to Aave Pool ${shortAddress(contractPool, 8, 6)}, not the configured ${label} Pool ${shortAddress(network.aave.pool, 8, 6)}. Deploy a new contract for ${label} and try again. Nothing was sent.`
    );
  }
  if (String(contractProvider).toLowerCase() !== network.aave.addressesProvider.toLowerCase()) {
    throw new Error(
      `The deployed contract points to a different Aave PoolAddressesProvider than the configured ${label} one. Deploy a new contract for ${label} and try again. Nothing was sent.`
    );
  }

  const result = await run({
    networkName: network.id,
    pair: `${pairObj.base.symbol}/${pairObj.quote.symbol}`,
    assetSymbol: pinnedAsset,
    amountHuman: _trimmed(amountHuman),
    maxAmountHuman: _trimmed(maxAmountHuman),
    minProfitHuman: minProfitInput,
    contractAddress,
    rpcUrl: _trimmed(rpcUrl),
    execute: false,
    prepareOnly: true,
    json: true,
    silent: true,
  });
  if (!result || result.ok === false) throw new Error((result && result.error) || 'Could not build the route.');
  if (result.reason === 'no-opportunity') {
    return {
      ok: true,
      reason: 'no-opportunity',
      mode: network.testnet ? 'testnet' : 'live',
      network: _netInfo(network),
      pair: result.pair,
      directionsChecked: result.directionsChecked || [],
      message: result.message || 'No trade size is profitable after the flash premium and DEX fees.',
    };
  }
  if (result.minProfit === undefined || result.minProfit === null || !/^\d+$/.test(String(result.minProfit)) || _big(result.minProfit) <= 0n) {
    throw new Error('The minimum-profit guard must be greater than 0 at the borrowed token decimals; nothing was sent.');
  }
  if (result.simulationError) throw new Error(`On-chain simulation reverted (${result.simulationError}). Nothing was sent.`);
  if (result.simulatedProfit === undefined || result.simulatedProfit === null) {
    throw new Error('The contract simulation did not run; refusing to send. Deploy the contract again or check the RPC.');
  }
  const simProfit = _big(result.simulatedProfit);
  const expectedProfit = _big(result.expectedNetProfit);
  if (simProfit <= 0n || expectedProfit <= 0n) {
    throw new Error('The route is not profitable at the current block; nothing was sent.');
  }
  const hasNetAfterGas = result.netAfterGasWei !== null && result.netAfterGasWei !== undefined;
  if (!network.testnet && !hasNetAfterGas) {
    throw new Error('Could not convert the estimated gas cost into the borrowed token, so profit after gas is unknown; refusing to send a live transaction. Nothing was sent.');
  }
  if (hasNetAfterGas && _big(result.netAfterGasWei) <= 0n) {
    throw new Error('The estimated profit does not cover gas at the current gas price; nothing was sent.');
  }
  if (!result.tx || !result.tx.to || !result.tx.data) throw new Error('Could not encode the executeArbitrage transaction.');
  if (String(result.tx.to).toLowerCase() !== String(contractAddress).toLowerCase()) throw new Error('Prepared transaction targets the wrong contract.');

  // The deployed contract only swaps through owner-whitelisted routers. Check every router the prepared
  // transaction will touch so a stale deployment fails with a clear message before MetaMask opens.
  const routeRouters = _preparedRouters(result);
  if (routeRouters.length === 0) throw new Error('Could not determine the DEX routers for the prepared route; refusing to send.');
  for (const router of routeRouters) {
    let allowed = false;
    try {
      allowed = await contract.isRouterAllowed(router);
    } catch (err) {
      throw new Error(`Could not verify that router ${shortAddress(router, 8, 6)} is whitelisted on the deployed contract: ${(err && err.message) || err}. Nothing was sent.`);
    }
    if (!allowed) {
      throw new Error(
        `Router ${shortAddress(router, 8, 6)} is not whitelisted on the deployed contract (isRouterAllowed = false). Deploy a new contract with the current routers or ask the owner to allow it. Nothing was sent.`
      );
    }
  }

  const walletBalance = await provider.getBalance(account);
  if (walletBalance === 0n) throw new Error(`Wallet ${shortAddress(account)} has no ${network.nativeSymbol} for gas. ${gasHint}`);
  const gasCostWei = _big(result.gasCostWei);
  if (gasCostWei > 0n && walletBalance < gasCostWei) {
    throw new Error(`Wallet ${shortAddress(account)} has ${fmtAmount(walletBalance, 18, { maxFrac: 6 })} ${network.nativeSymbol}, less than the estimated gas cost. ${gasHint}`);
  }

  const flashToken = findToken(network, result.flashAsset);
  const entry = {
    id: newId('arb'),
    type: 'execute',
    at: _nowIso(),
    status: 'pending',
    account,
    network: network.id,
    contractAddress,
    pair: result.pair,
    asset: result.flashAsset,
    flashProvider: result.flashProvider || 'aave',
    flashProviderLabel: result.flashProviderLabel || 'Aave V3',
    assetDecimals: flashToken.decimals,
    amountRaw: result.amount,
    amountHuman: fmtAmount(_big(result.amount), flashToken.decimals, { maxFrac: 6 }),
    out1Raw: result.out1,
    out2Raw: result.out2,
    expectedNetProfitRaw: result.expectedNetProfit,
    premiumRaw: result.premium,
    minProfitRaw: result.minProfit,
    simulatedProfitRaw: result.simulatedProfit,
    direction: result.direction,
    route: { first: result.route.first, second: result.route.second },
  };
  _upsertHistory(stateDir, entry, undefined, network.id);

  let txHash;
  try {
    txHash = await _sendTx(bridge, { from: account, to: contractAddress, data: result.tx.data });
  } catch (err) {
    entry.status = 'failed';
    entry.error = err.message;
    _upsertHistory(stateDir, entry, undefined, network.id);
    throw err;
  }
  entry.txHash = txHash;
  _upsertHistory(stateDir, entry, undefined, network.id);

  const receipt = await _waitReceipt(provider, txHash);
  const explorerUrl = `${network.explorerTx}${txHash}`;
  if (!receipt) {
    return { ok: true, pending: true, reason: 'route', mode: network.testnet ? 'testnet' : 'live', txHash, explorerUrl, status: 'pending', pair: entry.pair, asset: entry.asset };
  }
  await _finalizeWithChain(provider, stateDir, entry, receipt, artifact, network.id);

  const profit = typeof entry.profitRaw === 'string' && /^\d+$/.test(entry.profitRaw) ? BigInt(entry.profitRaw) : 0n;
  const fee = typeof entry.feeRaw === 'string' && /^\d+$/.test(entry.feeRaw) ? BigInt(entry.feeRaw) : 0n;
  return {
    ok: true,
    reason: 'route',
    mode: network.testnet ? 'testnet' : 'live',
    network: _netInfo(network),
    executed: entry.status === 'success',
    pending: false,
    status: entry.status,
    error: entry.error || null,
    txHash,
    explorerUrl,
    blockNumber: entry.blockNumber || null,
    pair: entry.pair,
    asset: entry.asset,
    flashProvider: entry.flashProvider || 'aave',
    flashProviderLabel: entry.flashProviderLabel || 'Aave V3',
    amountHuman: entry.amountHuman,
    profitRaw: profit.toString(),
    profitHuman: fmtSigned(profit, flashToken.decimals, 8),
    profitPositive: profit > 0n,
    expectedNetProfitHuman: fmtSignedDust(result.expectedNetProfit, flashToken.decimals, 8),
    feeRaw: fee.toString(),
    feeHuman: fmtAmount(fee, 18, { maxFrac: 8 }),
    gasUsed: entry.gasUsed || null,
    nativeSymbol: network.nativeSymbol,
    route: entry.route,
    simulatedProfitHuman: fmtSignedDust(result.simulatedProfit, flashToken.decimals, 8),
  };
}

module.exports = {
  fmtSignedDust,
  listNetworks,
  scanReal,
  dryRunReal,
  startSniper,
  stopSniper,
  sniperStatus,
  startWatch,
  stopWatch,
  watchStatus,
  scanLiquidations,
  connectTestnet,
  getTestnetView,
  deployTestnetContract,
  mintTestnetToken,
  wrapTestnetEth,
  executeTestnetArbitrage,
  _walletErrorMessage,
  _walletError,
};
