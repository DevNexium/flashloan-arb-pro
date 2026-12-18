'use strict';

/**
 * REAL NETWORK mode: reads live reserves from configured DEXs, finds the best flash-loan
 * arbitrage with the same maths as the simulator, and - only with --execute plus explicit
 * opt-in - sends the transaction to the deployed FlashLoanArbitrage contract.
 */

const { ethers } = require('ethers');
const { getNetwork, resolveRpc, maskRpcUrl, findDex, enabledDexes, enabledVenues, findPair } = require('./config');
const {
  getAmountOut,
  evaluateTwoSwap,
  evaluateTwoSwapAsync,
  optimizeTwoSwap,
  optimizeTwoSwapAsync,
  buildLegs,
  findBestPlan,
  balancerFlashFee,
  poolPrice,
} = require('./amm');
const { parseAmount, fmtAmount, toFloat, fmtPrice, fmtGwei, fmtPct } = require('./format');

const { c, rule } = require('./logger');
const chain = require('./chain');
const { loadArtifact } = require('../scripts/compile');

const SCAN_GAS_UNITS = 450000n; // conservative estimate: Aave flashLoanSimple + 2 swaps
const EXECUTION_GAS_UNITS = 500000n;
const DEFAULT_MAX_AMOUNT = '100'; // fallback cap (whole tokens) if Aave liquidity cannot be read
const DEFAULT_DEADLINE_SECONDS = 180;
const DEFAULT_MIN_LIQUIDITY_USD = 10000;
const DEFAULT_SLIPPAGE_BPS = 50; // advanced V3 legs: 0.50% below the quoted output
const DEFAULT_SCAN_TIMEOUT_MS = 120000;
function configuredScanTimeout(value) {
  const parsed = Number(value ?? process.env.SCAN_TIMEOUT_MS ?? DEFAULT_SCAN_TIMEOUT_MS);
  if (!Number.isInteger(parsed) || parsed < 1000 || parsed > 600000) {
    throw new Error('SCAN_TIMEOUT_MS must be an integer from 1000 to 600000 milliseconds.');
  }
  return parsed;
}

function assertScanWithinDeadline(deadlineAt) {
  if (Date.now() >= deadlineAt) throw new Error(SCAN_TIMEOUT_MESSAGE);
}

function jsonReplacer(_key, value) {
  return typeof value === 'bigint' ? value.toString() : value;
}

function resolveDirection(pair, assetSymbol) {
  if (!assetSymbol) return { direction: 'X', asset: pair.base, other: pair.quote };
  const sym = String(assetSymbol).toUpperCase();
  if (sym === pair.base.symbol) return { direction: 'X', asset: pair.base, other: pair.quote };
  if (sym === pair.quote.symbol) return { direction: 'Y', asset: pair.quote, other: pair.base };
  throw new Error(
    `--asset must be ${pair.base.symbol} or ${pair.quote.symbol} for pair ${pair.base.symbol}/${pair.quote.symbol}`
  );
}

function serializePlan(plan) {
  if (!plan) return null;
  return {
    direction: plan.direction,
    amountIn: plan.amountIn,
    out1: plan.out1,
    out2: plan.out2,
    premium: plan.premium,
    grossProfit: plan.grossProfit,
    netProfit: plan.netProfit,
    firstDex: plan.leg1.pool.name,
    firstDexId: plan.leg1.pool.dexId,
    firstVersion: plan.leg1.version || 2,
    firstFeeBps: plan.leg1.feeBps,
    secondDex: plan.leg2.pool.name,
    secondDexId: plan.leg2.pool.dexId,
    secondVersion: plan.leg2.version || 2,
    secondFeeBps: plan.leg2.feeBps,
  };
}

/** True when at least one leg needs the advanced (V3-capable) contract entry point. */
function isAdvancedPlan(plan) {
  return Boolean(plan && (plan.leg1.version === 3 || plan.leg2.version === 3));
}

/**
 * Builds the exact params/advancedParams structs for one route. Legacy V2-only routes keep the
 * original ArbParams (executeArbitrage / executeArbitrageBalancer); routes with a V3 leg use
 * AdvancedArbParams with per-leg kinds, fee tiers and a slippage-protected amountOutMin.
 */
function buildExecutionCall({ leg1, leg2, asset, other, out1, out2, minProfit, deadline }) {
  const params = {
    routerBuy: leg1.pool.router,
    routerSell: leg2.pool.router,
    pathBuy: [asset.address, other.address],
    pathSell: [other.address, asset.address],
    minProfit,
    deadline,
  };
  const useAdvanced = Boolean(leg1.version === 3 || leg2.version === 3);
  const minOut = (amountOut) =>
    amountOut > 0n ? (BigInt(amountOut) * BigInt(10000 - DEFAULT_SLIPPAGE_BPS)) / 10000n : 0n;
  const advancedParams = useAdvanced
    ? {
        leg1: {
          kind: leg1.version === 3 ? 1 : 0,
          router: leg1.pool.router,
          tokenIn: asset.address,
          tokenOut: other.address,
          fee: leg1.version === 3 ? leg1.pool.fee : 0,
          amountOutMin: minOut(out1),
        },
        leg2: {
          kind: leg2.version === 3 ? 1 : 0,
          router: leg2.pool.router,
          tokenIn: other.address,
          tokenOut: asset.address,
          fee: leg2.version === 3 ? leg2.pool.fee : 0,
          amountOutMin: minOut(out2),
        },
        minProfit,
        deadline,
      }
    : null;
  return { useAdvanced, params, advancedParams };
}

function _poolLiquidityRank(pool) {
  if (pool.liquidityUsd === null || pool.liquidityUsd === undefined) return -1n;
  try {
    return BigInt(pool.liquidityUsd);
  } catch {
    return -1n;
  }
}

/**
 * Converts a native-currency gas cost (wei) into the borrowed asset's raw units using live data:
 *   - borrowed asset == wrapped native: 1:1 (wrapped native has 18 decimals like the native coin).
 *   - otherwise the traded pair must contain the wrapped native token; `gasCostWei` of wrapped
 *     native is quoted into the borrowed asset on the pair's deepest pool (V2 constant-product
 *     maths locally, V3 through QuoterV2 `eth_call`), trying other pools if a quote fails.
 * Returns { amount: bigint|null, source: 'wrapped-native'|'dex-quote'|'zero-gas'|null, error }.
 * `amount === null` means gas could NOT be priced in the borrowed asset (callers must not claim
 * the profit is net of gas); the reason is in `error`.
 */
async function convertGasToAsset({
  provider,
  network,
  pair,
  pools,
  asset,
  gasCostWei,
  quoteV3 = chain.quoteV3ExactInputSingle,
}) {
  const gas = BigInt(gasCostWei ?? 0n);
  if (gas < 0n) throw new RangeError('gasCostWei must be non-negative');
  if (gas === 0n) return { amount: 0n, source: 'zero-gas', error: null };
  const wrapped = network.wrappedNative.toLowerCase();
  if (asset.address.toLowerCase() === wrapped) {
    return { amount: gas, source: 'wrapped-native', error: null };
  }
  const baseIsWrapped = pair.base.address.toLowerCase() === wrapped;
  const quoteIsWrapped = pair.quote.address.toLowerCase() === wrapped;
  if (!baseIsWrapped && !quoteIsWrapped) {
    return {
      amount: null,
      source: null,
      error: `pair ${pair.base.symbol}/${pair.quote.symbol} has no wrapped-native (${network.nativeSymbol}) pool, so gas cannot be quoted in ${asset.symbol}`,
    };
  }
  const assetIsOther = baseIsWrapped
    ? pair.quote.address.toLowerCase() === asset.address.toLowerCase()
    : pair.base.address.toLowerCase() === asset.address.toLowerCase();
  if (!assetIsOther) {
    return {
      amount: null,
      source: null,
      error: `borrowed asset ${asset.symbol} is not the non-wrapped side of ${pair.base.symbol}/${pair.quote.symbol}`,
    };
  }
  const wrappedReserveKey = baseIsWrapped ? 'reserveX' : 'reserveY';
  const assetReserveKey = baseIsWrapped ? 'reserveY' : 'reserveX';
  const ordered = (Array.isArray(pools) ? pools : [])
    .slice()
    .sort((a, b) => {
      const la = _poolLiquidityRank(a);
      const lb = _poolLiquidityRank(b);
      return la === lb ? 0 : lb > la ? 1 : -1;
    });
  let lastError = null;
  for (const pool of ordered) {
    const name = pool.name || pool.dex || pool.dexId || pool.pair || 'pool';
    try {
      let out = 0n;
      if (pool.version === 3) {
        out = BigInt(
          await quoteV3({
            provider,
            quoter: pool.quoter,
            tokenIn: network.wrappedNative,
            tokenOut: asset.address,
            amountIn: gas,
            fee: pool.fee,
          })
        );
      } else {
        const reserveIn = BigInt(pool[wrappedReserveKey] ?? 0n);
        const reserveOut = BigInt(pool[assetReserveKey] ?? 0n);
        if (reserveIn <= 0n || reserveOut <= 0n) {
          lastError = `${name}: empty reserves`;
          continue;
        }
        out = getAmountOut(gas, reserveIn, reserveOut, pool.feeBps);
      }
      if (out > 0n) return { amount: out, source: 'dex-quote', error: null };
      lastError = `${name}: gas quote rounded to 0 ${asset.symbol}`;
    } catch (err) {
      lastError = `${name}: ${(err && (err.shortMessage || err.message)) || String(err)}`;
    }
  }
  return {
    amount: null,
    source: null,
    error: `gas could not be quoted in ${asset.symbol}${lastError ? ` (${lastError})` : ' (no pool)'}`,
  };
}

/** Builds an async leg quoter: V2 maths locally, V3 through QuoterV2 eth_call with memoisation. */
function makeLegQuoter(provider, pair, deadlineAt = Infinity) {
  const cache = new Map();
  const maxCacheEntries = 8192;
  const maxConcurrentQuotes = 8;
  let activeQuotes = 0;
  const quoteQueue = [];
  const withQuoteSlot = (fn) => new Promise((resolve, reject) => {
    const run = () => {
      activeQuotes += 1;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        activeQuotes -= 1;
        const next = quoteQueue.shift();
        if (next) next();
      });
    };
    if (activeQuotes < maxConcurrentQuotes) run();
    else quoteQueue.push(run);
  });
  return async function quoteOut(leg, amountIn) {
    const x = BigInt(amountIn);
    if (x <= 0n) return 0n;
    if (leg.version !== 3) {
      return getAmountOut(x, leg.reserveIn, leg.reserveOut, leg.feeBps);
    }
    const key = `${String(leg.pool.pool).toLowerCase()}|${leg.tokenIn}|${x.toString()}`;
    if (cache.has(key)) return cache.get(key);
    const tokenIn = leg.tokenIn === 'X' ? pair.base : pair.quote;
    const tokenOut = leg.tokenOut === 'X' ? pair.base : pair.quote;
    const quote = withQuoteSlot(async () => {
      assertScanWithinDeadline(deadlineAt);
      try {
        return BigInt(await chain.quoteV3ExactInputSingle({
          provider,
          quoter: leg.pool.quoter,
          tokenIn: tokenIn.address,
          tokenOut: tokenOut.address,
          amountIn: x,
          fee: leg.pool.fee,
        }));
      } catch {
        assertScanWithinDeadline(deadlineAt);
        // An unquotable size (e.g. beyond available V3 liquidity) is simply not profitable; the
        // route is skipped instead of crashing the whole scan. A selected route is simulated and
        // sent through the real contract, which enforces amountOutMin on-chain.
        return 0n;
      }
    });
    cache.set(key, quote);
    if (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value);
    return quote;
  };
}

/** Resolves the scanner's USD liquidity floor from an explicit option or the network config. */
function resolveMinLiquidity(network, override) {
  const raw =
    override !== undefined && override !== null && override !== ''
      ? override
      : network.minPoolLiquidityUsd !== undefined && network.minPoolLiquidityUsd !== null
        ? network.minPoolLiquidityUsd
        : DEFAULT_MIN_LIQUIDITY_USD;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`minLiquidityUsd must be a non-negative number (got "${raw}")`);
  }
  return n;
}

/**
 * Classifies one pool against the USD liquidity floor. If oracle prices are unavailable the pool
 * is kept (passes: true, known: false) and the caller reports that the filter could not run.
 */
function classifyPoolLiquidity(pool, pair, prices, thresholdUsd8) {
  const liquidityUsd = chain.poolLiquidityUsd(pool, pair, prices);
  if (liquidityUsd === null) return { liquidityUsd: null, known: false, passes: true };
  const threshold = BigInt(thresholdUsd8 || 0n);
  return { liquidityUsd, known: true, passes: threshold <= 0n || liquidityUsd >= threshold };
}

/** Fetches the active pool(s) for one venue: one V2 pair or every configured V3 fee tier. */
async function _fetchVenuePools(provider, dex, pair, factoryCache) {
  if (dex.version === 3 || Array.isArray(dex.feeTiers)) {
    return chain.fetchV3Pools(provider, dex, pair.base, pair.quote, factoryCache);
  }
  const pool = await chain.fetchPoolReserves(provider, dex, pair.base, pair.quote, factoryCache);
  return pool ? [pool] : [];
}

/** Fetches reserves for every configured venue for one pair and applies the USD liquidity floor. */
async function collectPools(provider, network, pair, venues, factoryCache, liquidity = {}) {
  const settled = await Promise.all(
    venues.map(async (dex) => {
      try {
        const venuePools = await _fetchVenuePools(provider, dex, pair, factoryCache);
        const out = [];
        for (const pool of venuePools) {
          const liquidityUsd =
            pool.version === 3
              ? await chain.v3PoolLiquidityUsd(provider, pool, pair, liquidity.prices)
              : chain.poolLiquidityUsd(pool, pair, liquidity.prices);
          const classified =
            pool.version === 3
              ? (() => {
                  if (liquidityUsd === null) return { liquidityUsd: null, known: false, passes: true };
                  const threshold = BigInt(liquidity.thresholdUsd8 || 0n);
                  return { liquidityUsd, known: true, passes: threshold <= 0n || liquidityUsd >= threshold };
                })()
              : classifyPoolLiquidity(pool, pair, liquidity.prices, liquidity.thresholdUsd8);
          pool.liquidityUsd = classified.liquidityUsd;
          if (!classified.passes) {
            const venueName = pool.version === 3 ? pool.name : dex.name;
            out.push({
              filtered: {
                dex: venueName,
                dexId: dex.id,
                pool: pool.pair,
                liquidityUsd: classified.liquidityUsd,
                minLiquidityUsd: liquidity.minLiquidityUsd,
                message: `${venueName}: pool ${pool.pair} has $${fmtAmount(classified.liquidityUsd, 8, { maxFrac: 0 })} liquidity, below the $${fmtAmount(
                  BigInt(liquidity.thresholdUsd8),
                  8,
                  { maxFrac: 0 }
                )} minimum`,
              },
            });
          } else {
            out.push({ pool });
          }
        }
        return out;
      } catch (err) {
        return [{ error: `${dex.name}: ${err.shortMessage || err.message}` }];
      }
    })
  );
  const flat = settled.flat();
  return {
    pools: flat.filter((p) => p.pool).map((p) => p.pool),
    errors: flat.filter((p) => p.error).map((p) => p.error),
    filtered: flat.filter((p) => p.filtered).map((p) => p.filtered),
  };
}

function _liquidityOptions(network, pair, pricesInfo, minLiquidityUsd) {
  return {
    prices: pricesInfo.prices,
    thresholdUsd8: parseAmount(String(minLiquidityUsd), 8, 'min-liquidity'),
    minLiquidityUsd,
  };
}

function _filteredSummary(filtered) {
  return filtered && filtered.length ? `; ${filtered.map((f) => f.message).join('; ')}` : '';
}

/** Reads (and caches) the maximum amount of `asset` that Aave V3 can lend via flash loan. */
async function flashCapacity(provider, network, asset, cache) {
  const key = asset.address.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  const liq = await chain.getFlashLiquidity(provider, network.aave.pool, asset.address);
  const cap = liq ? liq.liquidity : parseAmount(DEFAULT_MAX_AMOUNT, asset.decimals);
  const entry = { cap, source: liq ? 'aToken liquidity' : 'fallback cap (liquidity unreadable)' };
  cache.set(key, entry);
  return entry;
}

/** Balancer V2 flash-loan percentage (1e18 fixed point) formatted as a percent number. */
function _balancerFeePct(percentage) {
  return Number(percentage) / 1e16;
}

function _fmtPercentNumber(n) {
  return `${Number(n).toFixed(4).replace(/\.?0+$/, '')}%`;
}

function _balancerFeeText(balancerFee) {
  return balancerFee.ok
    ? `${_fmtPercentNumber(_balancerFeePct(balancerFee.feePercentage))} (18-decimal fixed point ${balancerFee.feePercentage.toString()})`
    : `unavailable - ${balancerFee.error}`;
}

function _providerFeePct(providerInfo) {
  return providerInfo.id === 'balancer' ? _balancerFeePct(providerInfo.feePercentage) : providerInfo.premiumBps / 100;
}

/**
 * Reads the live Balancer V2 flash-loan fee. On any failure Balancer is not offered as a provider
 * (the scanner never assumes a zero fee); Aave V3 remains available.
 */
async function _readBalancerFee(provider, network) {
  try {
    const info = await chain.getBalancerFlashFee(provider, network, 0n);
    return { ok: true, feePercentage: info.feePercentage, collector: info.collector };
  } catch (err) {
    return { ok: false, error: (err && (err.shortMessage || err.message)) || String(err) };
  }
}

/** Balancer Vault token balance (maximum flash loan size) with a per-asset cache. */
async function _balancerCapacity(provider, network, asset, cache) {
  const key = asset.address.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  let entry;
  try {
    const liq = await chain.getBalancerFlashLiquidity(provider, network, asset.address);
    entry = { cap: liq.liquidity, source: 'Balancer Vault balance' };
  } catch (err) {
    entry = {
      cap: 0n,
      source: `Balancer liquidity unreadable (${(err && (err.shortMessage || err.message)) || String(err)})`,
    };
  }
  cache.set(key, entry);
  return entry;
}

/**
 * Builds the flash-loan providers available for `asset`: Aave V3 always, plus Balancer V2 when
 * its live fee was read successfully and the Vault holds a non-zero balance of the asset.
 * Balancer's fee uses its exact amount-dependent FixedPoint.mulUp formula via premiumFn.
 */
async function _flashProviders(provider, network, asset, opts) {
  const { premiumBps, balancerFee, aaveCapCache, balancerCapCache } = opts;
  const list = [];
  const [aaveCap, balCap] = await Promise.all([
    flashCapacity(provider, network, asset, aaveCapCache),
    balancerFee && balancerFee.ok
      ? _balancerCapacity(provider, network, asset, balancerCapCache)
      : Promise.resolve(null),
  ]);
  list.push({
    id: 'aave',
    label: 'Aave V3',
    capacity: aaveCap,
    premiumBps,
    premiumFn: null,
    feePercentage: BigInt(premiumBps) * 10n ** 14n,
  });
  if (balancerFee && balancerFee.ok) {
    if (balCap.cap > 0n) {
      const pct = balancerFee.feePercentage;
      list.push({
        id: 'balancer',
        label: 'Balancer V2',
        capacity: balCap,
        premiumBps: undefined,
        premiumFn: (amount) => balancerFlashFee(amount, pct),
        feePercentage: pct,
      });
    }
  }
  return list;
}

function _compareQuoteValueDesc(a, b) {
  if (a.quoteValue === b.quoteValue) return 0;
  return a.quoteValue < b.quoteValue ? 1 : -1;
}

/**
 * Picks the candidate route with the highest expected profit converted to quote-token units
 * (`quoteValue`). Sorting is stable, so ties keep the original order (Aave candidates were pushed
 * before Balancer's for each direction). Candidates without a plan have quoteValue -Infinity.
 */
function selectBestCandidate(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error('selectBestCandidate needs at least one candidate');
  }
  return candidates.slice().sort(_compareQuoteValueDesc)[0];
}

/** Geometric mean of the pool spot prices, expressed in quote-token units per base token (display/ranking only). */
function _midPrice(pools, pair) {
  const prices = pools
    .map((p) => poolPrice(p, pair.base.decimals, pair.quote.decimals))
    .filter((p) => Number.isFinite(p) && p > 0);
  if (prices.length === 0) return 1;
  const product = prices.reduce((acc, p) => acc * p, 1);
  return product ** (1 / prices.length);
}

/** Converts a plan's net profit into quote-token units so plans borrowing different assets can be compared. */
function _netProfitInQuote(plan, pair, quotePerBase) {
  if (!plan) return -Infinity;
  if (plan.direction === 'X') return toFloat(plan.netProfit, pair.base.decimals) * quotePerBase;
  return toFloat(plan.netProfit, pair.quote.decimals);
}

function _planCap(leg1, globalMax) {
  if (leg1.version === 3) return globalMax;
  return globalMax < leg1.reserveIn * 4n ? globalMax : leg1.reserveIn * 4n;
}

/**
 * Uses the pool spot prices as an upper bound before spending RPC calls on V3 size quotes.
 * If the zero-size exchange rate cannot cover both DEX fees and the loan premium, price impact
 * can only reduce the return, so this ordered route cannot become profitable at a larger size.
 */
function _spotRouteCanBeatFees(poolA, poolB, direction, pair, premiumBps) {
  const priceA = poolPrice(poolA, pair.base.decimals, pair.quote.decimals);
  const priceB = poolPrice(poolB, pair.base.decimals, pair.quote.decimals);
  if (!(priceA > 0) || !(priceB > 0) || !Number.isFinite(priceA) || !Number.isFinite(priceB)) return true;
  const exchangeRate = direction === 'X' ? priceA / priceB : priceB / priceA;
  const dexFees = (1 - Number(poolA.feeBps || 0) / 10000) * (1 - Number(poolB.feeBps || 0) / 10000);
  const flashFee = Number(premiumBps || 0) / 10000;
  return exchangeRate * dexFees > 1 + flashFee;
}

/** Async generalisation of findBestPlan: V2/V2 uses exact maths, any V3 leg uses QuoterV2. */
async function findBestPlanMixed({ pools, pair, direction, premiumBps, premiumFn, maxAmount, quoteOut, samples = 16, refine = 16, maxRounds = 5 }) {
  if (!Array.isArray(pools) || pools.length < 2) {
    throw new Error('Need at least two pools to look for an arbitrage');
  }
  const dir = String(direction).toUpperCase();
  if (dir !== 'X' && dir !== 'Y') throw new Error(`direction must be "X" or "Y", got "${direction}"`);
  const globalMax = BigInt(maxAmount);
  let best = null;
  let evaluated = 0;
  for (let i = 0; i < pools.length; i += 1) {
    for (let j = 0; j < pools.length; j += 1) {
      if (i === j) continue;
      const poolA = pools[i];
      const poolB = pools[j];
      const { leg1, leg2 } = buildLegs(poolA, poolB, dir);
      const hasV3 = leg1.version === 3 || leg2.version === 3;
      if (!hasV3) {
        if (leg1.reserveIn <= 0n || leg1.reserveOut <= 0n || leg2.reserveIn <= 0n || leg2.reserveOut <= 0n) continue;
        evaluated += 1;
        const planCap = _planCap(leg1, globalMax);
        const result = optimizeTwoSwap({ leg1, leg2, premiumBps, premiumFn, maxAmount: planCap });
        if (!result.profitable) continue;
        if (!best || result.netProfit > best.netProfit) {
          best = { ...result, direction: dir, leg1, leg2, poolA, poolB };
        }
      } else {
        if (leg1.version !== 3 && (leg1.reserveIn <= 0n || leg1.reserveOut <= 0n)) continue;
        if (leg2.version !== 3 && (leg2.reserveIn <= 0n || leg2.reserveOut <= 0n)) continue;
        if (!_spotRouteCanBeatFees(poolA, poolB, dir, pair, premiumBps)) continue;
        evaluated += 1;
        const planCap = _planCap(leg1, globalMax);
        const result = await optimizeTwoSwapAsync({
          leg1,
          leg2,
          premiumBps,
          premiumFn,
          maxAmount: planCap,
          quoteOut,
          samples,
          refine,
          maxRounds,
        });
        if (!result.profitable) continue;
        if (!best || result.netProfit > best.netProfit) {
          best = { ...result, direction: dir, leg1, leg2, poolA, poolB };
        }
      }
    }
  }
  return { plan: best, evaluated };
}

/** Fixed-size mixed route scan across every ordered pair of pools. */
async function bestRouteForFixedAmountMixed(pools, direction, amount, premiumBps, quoteOut, premiumFn) {
  let best = null;
  for (let i = 0; i < pools.length; i += 1) {
    for (let j = 0; j < pools.length; j += 1) {
      if (i === j) continue;
      const { leg1, leg2 } = buildLegs(pools[i], pools[j], direction);
      if (leg1.version !== 3 && (leg1.reserveIn <= 0n || leg1.reserveOut <= 0n)) continue;
      if (leg2.version !== 3 && (leg2.reserveIn <= 0n || leg2.reserveOut <= 0n)) continue;
      const res = await evaluateTwoSwapAsync(amount, leg1, leg2, premiumBps, quoteOut, premiumFn);
      if (!best || res.netProfit > best.netProfit) {
        best = {
          ...res,
          direction,
          leg1,
          leg2,
          poolA: pools[i],
          poolB: pools[j],
          maxAmount: amount,
          profitable: res.netProfit > 0n,
          searched: 1,
        };
      }
    }
  }
  return best;
}

/** Optimises a route where leg 1 must use poolsFirst and leg 2 must use poolsSecond. */
async function findBestForcedRoute({
  poolsFirst,
  poolsSecond,
  direction,
  premiumBps,
  premiumFn,
  maxAmount,
  fixedAmount,
  quoteOut,
}) {
  let best = null;
  let evaluated = 0;
  for (const poolA of poolsFirst) {
    for (const poolB of poolsSecond) {
      if (
        poolA === poolB ||
        (poolA.pair &&
          poolB.pair &&
          poolA.pair.toLowerCase() === poolB.pair.toLowerCase() &&
          (poolA.fee || 0) === (poolB.fee || 0))
      ) {
        continue;
      }
      const { leg1, leg2 } = buildLegs(poolA, poolB, direction);
      if (leg1.version !== 3 && (leg1.reserveIn <= 0n || leg1.reserveOut <= 0n)) continue;
      if (leg2.version !== 3 && (leg2.reserveIn <= 0n || leg2.reserveOut <= 0n)) continue;
      evaluated += 1;
      if (fixedAmount !== undefined && fixedAmount !== null) {
        const short = await evaluateTwoSwapAsync(fixedAmount, leg1, leg2, premiumBps, quoteOut, premiumFn);
        if (!best || short.netProfit > best.netProfit) {
          best = {
            ...short,
            direction,
            leg1,
            leg2,
            poolA,
            poolB,
            maxAmount: fixedAmount,
            profitable: short.netProfit > 0n,
            searched: 1,
          };
        }
        continue;
      }
      const planCap = _planCap(leg1, BigInt(maxAmount));
      if (planCap <= 0n) continue;
      const result =
        leg1.version === 3 || leg2.version === 3
          ? await optimizeTwoSwapAsync({ leg1, leg2, premiumBps, premiumFn, maxAmount: planCap, quoteOut })
          : optimizeTwoSwap({ leg1, leg2, premiumBps, premiumFn, maxAmount: planCap });
      if (!result.profitable) continue;
      if (!best || result.netProfit > best.netProfit) {
        best = { ...result, direction, leg1, leg2, poolA, poolB };
      }
    }
  }
  return { plan: best, evaluated };
}

/** Optional cap from --max-amount, in human units of the borrowed asset. */
function _applyMaxAmount(cap, maxAmountHuman, asset) {
  if (maxAmountHuman === undefined || maxAmountHuman === null) return cap;
  const requested = parseAmount(maxAmountHuman, asset.decimals, 'max-amount');
  return requested < cap ? requested : cap;
}

/** Formats an amount, showing "<0.00000001" (or ">...") instead of a misleading "0" for dust. */
function _fmtNet(value, decimals, maxFrac = 8) {
  const s = fmtAmount(value, decimals, { maxFrac });
  if (value !== 0n && !/[1-9]/.test(s)) {
    const eps = `0.${'0'.repeat(maxFrac - 1)}1`;
    return value > 0n ? `<${eps}` : `>-${eps}`;
  }
  return s;
}

function _printPools(pools, pair) {
  for (const pool of pools) {
    const price = fmtPrice(poolPrice(pool, pair.base.decimals, pair.quote.decimals));
    const name = pool.name || pool.dex || 'pool';
    if (pool.version === 3) {
      console.log(
        `  ${name.padEnd(22)} 1 ${pair.base.symbol} = ${price.padStart(12)} ${pair.quote.symbol}   ` +
          `V3 pool ${pool.pair}   fee ${(Number(pool.fee) / 10000).toFixed(2)}%`
      );
      continue;
    }
    const rx = fmtAmount(pool.reserveX, pair.base.decimals, { maxFrac: 2 });
    const ry = fmtAmount(pool.reserveY, pair.quote.decimals, { maxFrac: 2 });
    console.log(
      `  ${name.padEnd(15)} 1 ${pair.base.symbol} = ${price.padStart(12)} ${pair.quote.symbol}   ` +
        `reserves ${rx} ${pair.base.symbol} / ${ry} ${pair.quote.symbol}   fee ${(pool.feeBps / 100).toFixed(2)}%`
    );
  }
}

function _printAlternatives(pair, result) {
  for (const alt of result.alternatives || []) {
    const altAsset = alt.flashAsset === pair.base.symbol ? pair.base : pair.quote;
    if (alt.plan) {
      console.log(
        c.dim(
          `    Other: borrow ${alt.flashAsset} via ${alt.flashProviderLabel || 'Aave V3'} -> swap on ${alt.plan.firstDex} -> swap on ${alt.plan.secondDex} -> ` +
            `net ${fmtAmount(alt.plan.netProfit, altAsset.decimals, { maxFrac: 8 })} ${alt.flashAsset} after flash fee (before gas; lower expected profit)`
        )
      );
    } else {
      console.log(c.dim(`    Other (borrow ${alt.flashAsset}${alt.flashProviderLabel ? ` via ${alt.flashProviderLabel}` : ''}): no trade size is profitable.`));
    }
  }
}

/**
 * Read-only scan across pairs and DEXs. Never needs a private key and never sends a transaction.
 */
async function scan(options = {}) {
  return _scan(options, Infinity);
}

async function _scan(options = {}, deadlineAt) {
  const {
    networkName,
    rpcUrl,
    pairs,
    assetSymbol,
    maxAmountHuman,
    minLiquidityUsd: minLiquidityOverride,
    scanTimeoutMs,
    onProgress,
    shouldCancel,
    contractAddress: contractOverride,
    json = false,
    silent = false,
  } = options;
  const network = getNetwork(networkName);
  const provider = await chain.createProvider(network, rpcUrl);

  const block = await chain.readLatestBlock(provider);
  chain.pinProviderToBlock(provider, block.number);
  const [feeInfo, premiumBps, balancerFee] = await Promise.all([
    chain.getFeeInfo(provider, block),
    chain.getFlashPremiumBps(provider, network),
    _readBalancerFee(provider, network),
  ]);
  const gasPriceWei = feeInfo.gasPrice;
  const balancerFeePercentage = balancerFee.ok ? balancerFee.feePercentage : null;
  const balancerFeeError = balancerFee.ok ? null : balancerFee.error;

  // With a deployed contract configured we estimate gas for the selected route's real call via
  // eth_estimateGas. Without one (or if estimation fails) the conservative constant is the fallback.
  const contractAddress = String(contractOverride || process.env.CONTRACT_ADDRESS || '').trim();
  let scanContract = { ok: false, error: null };
  if (contractAddress) {
    if (!ethers.isAddress(contractAddress) || contractAddress === ethers.ZeroAddress) {
      scanContract = { ok: false, error: `invalid CONTRACT_ADDRESS "${contractAddress}"` };
    } else {
      try {
        const code = await provider.getCode(contractAddress);
        if (!code || code === '0x') {
          scanContract = { ok: false, error: `no contract code at ${contractAddress} on ${network.id}` };
        } else {
          const artifact = loadArtifact({ quiet: true });
          const owner = await new ethers.Contract(contractAddress, artifact.abi, provider).owner();
          scanContract = { ok: true, address: contractAddress, artifact, owner };
        }
      } catch (err) {
        scanContract = {
          ok: false,
          error: `contract setup failed (${(err && (err.shortMessage || err.message)) || String(err)})`,
        };
      }
    }
  }

  const pairSpecs = (pairs && pairs.length ? pairs : network.pairs.map(([x, y]) => `${x}/${y}`)).map((spec) =>
    findPair(network, spec)
  );
  const pairTimeoutMs = configuredScanTimeout(scanTimeoutMs);
  const factoryCache = new Map();
  const capCache = new Map();
  const balancerCapCache = new Map();
  const minLiquidityUsd = resolveMinLiquidity(network, minLiquidityOverride);
  const dexes = enabledVenues(network);

  const results = [];
  for (let pairIndex = 0; pairIndex < pairSpecs.length; pairIndex += 1) {
    const pair = pairSpecs[pairIndex];
    if (shouldCancel && shouldCancel()) break;
    const pairStartedAt = Date.now();
    const rpcCallsAtStart = Number(provider.rpcCalls) || 0;
    let pairTimer;
    try {
      const pairWork = (async () => {
    assertScanWithinDeadline(deadlineAt);
    const pricesInfo = await chain.getUsdPrices(provider, network, [pair.base, pair.quote]);
    const { pools, errors, filtered } = await collectPools(
      provider,
      network,
      pair,
      dexes,
      factoryCache,
      _liquidityOptions(network, pair, pricesInfo, minLiquidityUsd)
    );
    const quoteOut = makeLegQuoter(provider, pair, deadlineAt);
    const hasV3 = pools.some((p) => p.version === 3);

    // Unless --asset pins the borrowed token, evaluate both directions (borrow base or borrow quote):
    // fee-on-input and price impact make the optimal round trip depend on the borrowed asset.
    const dirs = assetSymbol
      ? [resolveDirection(pair, assetSymbol)]
      : [
          { direction: 'X', asset: pair.base, other: pair.quote },
          { direction: 'Y', asset: pair.quote, other: pair.base },
        ];
    const quotePerBase = _midPrice(pools, pair);
    const candidates = [];
    for (const d of dirs) {
      const providers = await _flashProviders(provider, network, d.asset, {
        premiumBps,
        balancerFee,
        aaveCapCache: capCache,
        balancerCapCache,
      });
      for (const fp of providers) {
        const maxAmount = _applyMaxAmount(fp.capacity.cap, maxAmountHuman, d.asset);
        let plan = null;
        if (pools.length >= 2 && maxAmount > 0n) {
          const opts = {
            pools,
            pair,
            direction: d.direction,
            premiumBps: fp.premiumBps,
            premiumFn: fp.premiumFn,
            maxAmount,
            quoteOut,
            samples: 8,
            refine: 8,
            maxRounds: 3,
          };
          plan = hasV3 ? (await findBestPlanMixed(opts)).plan : findBestPlan(opts).plan;
        }
        candidates.push({
          ...d,
          provider: fp,
          capacity: fp.capacity,
          maxAmount,
          plan,
          quoteValue: _netProfitInQuote(plan, pair, quotePerBase),
        });
      }
    }
    // Stable order by expected profit in quote-token units; no-plan candidates go last.
    const chosen = selectBestCandidate(candidates);
    const sorted = candidates.slice().sort(_compareQuoteValueDesc);
    const { direction, asset, other, capacity, maxAmount, plan, provider: chosenProvider } = chosen;

    const prices = pools.map((p) => ({ dex: p.name, price: poolPrice(p, pair.base.decimals, pair.quote.decimals) }));
    let gapPct = null;
    if (prices.length >= 2) {
      const values = prices.map((p) => p.price);
      gapPct = (Math.max(...values) / Math.min(...values) - 1) * 100;
    }

    let gasUnits = SCAN_GAS_UNITS;
    let gasEstimateSource = 'fallback';
    let gasEstimateError = scanContract.error || null;
    if (plan && scanContract.ok) {
      const deadline = BigInt(block.timestamp + DEFAULT_DEADLINE_SECONDS);
      const call = buildExecutionCall({
        leg1: plan.leg1,
        leg2: plan.leg2,
        asset,
        other,
        out1: plan.out1,
        out2: plan.out2,
        minProfit: 0n,
        deadline,
      });
      try {
        gasUnits = await chain.estimateExecuteGas({
          provider,
          artifact: scanContract.artifact,
          contractAddress: scanContract.address,
          from: scanContract.owner,
          asset: asset.address,
          amount: plan.amountIn,
          flashProvider: chosenProvider.id,
          ...(call.useAdvanced ? { advancedParams: call.advancedParams } : { params: call.params }),
        });
        gasEstimateSource = 'estimate';
        gasEstimateError = null;
      } catch (err) {
        gasEstimateError = (err && err.revert && err.revert.message) || (err && err.message) || String(err);
      }
    }
    const resultGasCostWei = gasUnits * gasPriceWei;
    const gasConversion = plan
      ? await convertGasToAsset({ provider, network, pair, pools, asset, gasCostWei: resultGasCostWei })
      : { amount: null, source: null, error: null };
    const gasCostAsset = gasConversion.amount;
    // Gas is netted in the borrowed asset's own units: 1:1 when it is the wrapped native token,
    // otherwise through a live DEX quote of the gas amount. If neither is possible the result stays
    // gross of gas and says why (never reported as profitable after gas).
    const gasNetted = Boolean(plan && gasCostAsset !== null);
    const netAfterGas = gasNetted ? plan.netProfit - gasCostAsset : null;
    const profitableBeforeGas = Boolean(plan && plan.netProfit > 0n);
    const profitableAfterGas = Boolean(plan && gasNetted && netAfterGas > 0n);
    const executable = profitableAfterGas;

    return ({
      pair: `${pair.base.symbol}/${pair.quote.symbol}`,
      base: pair.base.symbol,
      quote: pair.quote.symbol,
      blockNumber: block.number,
      direction,
      flashAsset: asset.symbol,
      otherAsset: other.symbol,
      pools: pools.map((p) => ({
        dex: p.name,
        dexId: p.dexId,
        version: p.version || 2,
        ...(p.version === 3 ? { fee: p.fee, liquidity: p.liquidity, sqrtPriceX96: p.sqrtPriceX96 } : {}),
        pair: p.pair,
        reserveX: p.reserveX,
        reserveY: p.reserveY,
        liquidityUsd: p.liquidityUsd === null || p.liquidityUsd === undefined ? null : p.liquidityUsd,
        price: poolPrice(p, pair.base.decimals, pair.quote.decimals),
        feeBps: p.feeBps,
      })),
      priceGapPct: gapPct,
      flashProvider: chosenProvider.id,
      flashProviderLabel: chosenProvider.label,
      flashLiquidity: capacity.cap,
      flashLiquiditySource: capacity.source,
      flashFeePercentage: chosenProvider.feePercentage.toString(),
      flashFeePct: _providerFeePct(chosenProvider),
      maxAmount,
      premiumBps,
      balancerFeePercentage: balancerFeePercentage === null ? null : balancerFeePercentage.toString(),
      balancerFeeError,
      minLiquidityUsd,
      liquidityFiltered: filtered.map((f) => ({
        dex: f.dex,
        dexId: f.dexId,
        pool: f.pool,
        liquidityUsd: f.liquidityUsd,
        message: f.message,
      })),
      liquidityFilterWarning: pricesInfo.warning || null,
      plan: serializePlan(plan),
      gasPriceWei,
      feeMode: feeInfo.eip1559 ? 'eip1559' : 'legacy',
      baseFeePerGas: feeInfo.baseFeePerGas,
      maxFeePerGas: feeInfo.maxFeePerGas,
      maxPriorityFeePerGas: feeInfo.maxPriorityFeePerGas,
      gasUnits: plan ? gasUnits : null,
      gasEstimateSource: plan ? gasEstimateSource : null,
      gasEstimateError: plan ? gasEstimateError : null,
      gasNetted,
      gasCostWei: plan ? resultGasCostWei : null,
      gasCostAsset,
      gasCostAssetSource: plan ? gasConversion.source : null,
      gasCostAssetError: plan ? gasConversion.error : null,
      netAfterGasWei: netAfterGas,
      profitableBeforeGas,
      profitableAfterGas,
      executable,
      incomplete: errors.length > 0,
      alternatives: sorted.slice(1).map((cand) => ({
        direction: cand.direction,
        flashAsset: cand.asset.symbol,
        flashProvider: cand.provider.id,
        flashProviderLabel: cand.provider.label,
        plan: serializePlan(cand.plan),
      })),
      errors,
    });
      })();
      const row = await Promise.race([
        pairWork,
        new Promise((resolve) => { pairTimer = setTimeout(() => resolve(null), pairTimeoutMs); }),
      ]);
      clearTimeout(pairTimer);
      if (!row) {
        results.push({ pair: `${pair.base.symbol}/${pair.quote.symbol}`, base: pair.base.symbol, quote: pair.quote.symbol,
          failed: true, status: 'failed', statusLabel: `Incomplete (timed out after ${pairTimeoutMs} ms)`,
          failureReason: `Pair scan timed out after ${pairTimeoutMs} ms. Check RPC_URL_${network.id.toUpperCase()} and try a responsive endpoint.`,
          pools: [], errors: [`Timed out after ${pairTimeoutMs} ms`], elapsedMs: Date.now() - pairStartedAt,
          rpcCalls: (Number(provider.rpcCalls) || 0) - rpcCallsAtStart });
      } else {
        results.push({ ...row, failed: false, elapsedMs: Date.now() - pairStartedAt,
          rpcCalls: (Number(provider.rpcCalls) || 0) - rpcCallsAtStart });
      }
    } catch (err) {
      clearTimeout(pairTimer);
      results.push({ pair: `${pair.base.symbol}/${pair.quote.symbol}`, base: pair.base.symbol, quote: pair.quote.symbol,
        failed: true, status: 'failed', statusLabel: 'Incomplete (scan failed)',
        failureReason: (err && (err.shortMessage || err.message)) || String(err), pools: [], errors: [(err && err.message) || String(err)],
        elapsedMs: Date.now() - pairStartedAt, rpcCalls: (Number(provider.rpcCalls) || 0) - rpcCallsAtStart });
    } finally {
      if (typeof onProgress === 'function') onProgress({ done: results.length, total: pairSpecs.length, pair: `${pair.base.symbol}/${pair.quote.symbol}` });
    }
  }

  if (json) {
    if (!silent) {
      console.log(
        JSON.stringify(
          {
            mode: 'real-scan',
            network: network.id,
            chainId: network.chainId,
            rpc: maskRpcUrl(resolveRpc(network, rpcUrl)),
            block: block.number,
            feeMode: feeInfo.eip1559 ? 'eip1559' : 'legacy',
            gasPriceWei: gasPriceWei.toString(),
            baseFeePerGas: feeInfo.baseFeePerGas.toString(),
            maxFeePerGas: feeInfo.maxFeePerGas === null ? null : feeInfo.maxFeePerGas.toString(),
            maxPriorityFeePerGas:
              feeInfo.maxPriorityFeePerGas === null ? null : feeInfo.maxPriorityFeePerGas.toString(),
            premiumBps,
            balancerFeePercentage: balancerFeePercentage === null ? null : balancerFeePercentage.toString(),
            balancerFeeError,
            minLiquidityUsd,
            results,
          },
          jsonReplacer,
          2
        )
      );
    }
    return results;
  }
  if (silent) return results;

  console.log('');
  console.log(c.bold(`  REAL NETWORK SCAN - ${network.label} (chain ${network.chainId})`));
  rule();
  console.log(`  RPC: ${maskRpcUrl(resolveRpc(network, rpcUrl))}`);
  console.log(
    `  Block ${block.number}   gas price ${fmtGwei(gasPriceWei)}${feeInfo.eip1559 ? ' maxFee (EIP-1559)' : ' (legacy)'}   Aave V3 flash premium ${fmtPct(premiumBps)}   Balancer V2 flash fee ${_balancerFeeText(balancerFee)}   gas estimate ${
      scanContract.ok ? 'eth_estimateGas via CONTRACT_ADDRESS' : `fallback ${SCAN_GAS_UNITS.toLocaleString('en-US')} gas`
    }`
  );
  if (scanContract.error) {
    console.log(c.yellow(`  Gas estimate fallback: ${scanContract.error}. Using the constant ${SCAN_GAS_UNITS.toLocaleString('en-US')} gas.`));
  }
  if (balancerFeeError) {
    console.log(c.yellow(`  Balancer V2 disabled for this scan: fee read failed (${balancerFeeError}). Only Aave V3 is considered.`));
  }
  if (minLiquidityUsd > 0) {
    console.log(`  Minimum pool liquidity: $${minLiquidityUsd.toLocaleString('en-US')} (Aave oracle USD prices)`);
  }
  console.log(c.dim('  Read-only: no wallet is used and no transaction is sent by "scan".'));

  for (const r of results) {
    const pair = findPair(network, r.pair);
    if (r.failed) {
      console.log('');
      console.log(c.yellow(`  ${r.pair}  INCOMPLETE: ${r.failureReason} (${r.rpcCalls || 0} RPC calls, ${r.elapsedMs || 0} ms)`));
      continue;
    }
    const asset = r.flashAsset === pair.base.symbol ? pair.base : pair.quote;
    const other = r.flashAsset === pair.base.symbol ? pair.quote : pair.base;

    console.log('');
    console.log(c.bold(`  ${r.pair}  (flash-borrow ${r.flashAsset} via ${r.flashProviderLabel || 'Aave V3'}, ${r.flashProviderLabel || 'Aave V3'} liquidity ${fmtAmount(r.flashLiquidity, asset.decimals, { maxFrac: 2 })} ${r.flashAsset})`));
    console.log(c.dim(`    Diagnostics: ${r.rpcCalls || 0} RPC calls · ${r.elapsedMs || 0} ms${r.incomplete ? ' · INCOMPLETE' : ''}`));
    if (r.pools.length === 0) {
      console.log(
        c.dim(
          `    No pool found on the configured DEXs${r.liquidityFiltered.length ? ' above the liquidity floor' : ''}.${
            r.errors.length ? ' ' + r.errors.join(' | ') : ''
          }`
        )
      );
      for (const f of r.liquidityFiltered) console.log(c.yellow(`    ! ${f.message}`));
      if (r.liquidityFilterWarning) console.log(c.yellow(`    ! Liquidity filter warning: ${r.liquidityFilterWarning}`));
      continue;
    }
    _printPools(r.pools, pair);
    for (const f of r.liquidityFiltered) console.log(c.yellow(`    ! filtered: ${f.message}`));
    if (r.liquidityFilterWarning) console.log(c.yellow(`    ! Liquidity filter warning: ${r.liquidityFilterWarning}`));

    if (r.priceGapPct !== null) {
      console.log(c.dim(`    Spot price gap ${r.priceGapPct.toFixed(3)}%  (chosen flash fee alone: ${_fmtPercentNumber(r.flashFeePct)}; DEX fees are additional)`));
    }
    for (const e of r.errors) console.log(c.yellow(`    ! ${e}`));

    if (!r.plan) {
      if (r.errors.length) {
        console.log(c.yellow(`    Result: scan incomplete; not enough data to determine whether an edge exists (${r.errors.join(' | ')}).`));
      } else if (r.pools.length < 2) {
        console.log(c.dim('    Need at least two DEX pools above the liquidity floor for this pair - skipping.'));
      } else {
        console.log(c.dim('    Result: no trade size is profitable after the flash-loan fee and DEX fees.'));
      }
      _printAlternatives(pair, r);
      continue;
    }

    const p = r.plan;
    console.log(
      `    Best route   : borrow ${fmtAmount(p.amountIn, asset.decimals)} ${r.flashAsset} via ${r.flashProviderLabel || 'Aave V3'} -> swap on ${p.firstDex} -> swap on ${p.secondDex}`
    );
    console.log(
      `    Outputs      : ${fmtAmount(p.out1, other.decimals, { maxFrac: 4 })} ${r.otherAsset} -> ${fmtAmount(p.out2, asset.decimals, { maxFrac: 8 })} ${r.flashAsset}`
    );
    console.log(
      `    Net profit   : ${_fmtNet(p.netProfit, asset.decimals)} ${r.flashAsset} (after flash fee ${_fmtNet(p.premium, asset.decimals)} ${r.flashAsset})`
    );
    const gasSourceText = r.gasEstimateSource === 'estimate' ? 'eth_estimateGas' : 'fallback constant';
    console.log(
      `    Gas cost     : ${r.gasUnits.toLocaleString('en-US')} gas (${gasSourceText}) @ ${fmtGwei(r.gasPriceWei)} = ${fmtAmount(r.gasCostWei, 18, { maxFrac: 8 })} ${network.nativeSymbol}`
    );
    if (r.gasEstimateError) {
      console.log(c.yellow(`    ! gas estimate fallback (${r.gasEstimateError})`));
    }
    if (r.gasNetted) {
      const convText =
        r.gasCostAssetSource === 'wrapped-native'
          ? 'wrapped native 1:1'
          : r.gasCostAssetSource === 'zero-gas'
            ? 'zero gas price'
            : 'live DEX quote on the deepest pair pool';
      console.log(
        `    Gas in ${r.flashAsset.padEnd(5)}: ${_fmtNet(r.gasCostAsset, asset.decimals)} ${r.flashAsset} (${convText})`
      );
      const ok = r.netAfterGasWei > 0n;
      const amountText = `${r.netAfterGasWei > 0n ? '+' : ''}${_fmtNet(r.netAfterGasWei, asset.decimals)} ${r.flashAsset}`;
      console.log(
        `    After gas    : ${ok ? c.green(`${amountText}  -> PROFITABLE (before MEV/competition)`) : c.red(`${amountText}  -> NOT profitable after gas`)}`
      );
    } else {
      console.log(
        c.yellow(
          `    Gas not netted: ${r.gasCostAssetError || 'gas could not be priced in the borrowed asset'}; gas is paid separately in ${network.nativeSymbol}`
        )
      );
    }
    if (r.note) console.log(c.yellow(`    ${r.note}`));
    _printAlternatives(pair, r);
  }

  const executablePairs = results.filter((r) => r.executable).map((r) => r.pair);
  const beforeGasOnlyPairs = results
    .filter((r) => !r.gasNetted && r.profitableBeforeGas)
    .map((r) => r.pair);
  console.log('');
  rule();
  if (executablePairs.length > 0) {
    console.log(c.green(`  Pairs profitable after estimated gas: ${executablePairs.join(', ')}`));
  }
  if (beforeGasOnlyPairs.length > 0) {
    console.log(
      c.yellow(
        `  Pairs profitable before gas only (gas could not be converted into the borrowed asset, so it is paid separately in ${network.nativeSymbol}): ${beforeGasOnlyPairs.join(', ')}`
      )
    );
  }
  const nextPair = executablePairs[0] || beforeGasOnlyPairs[0];
  if (nextPair) {
    console.log(`  Next: inspect with "node scripts/cli.js real run --pair ${nextPair}" (dry run, still no transaction).`);
  } else {
    console.log('  No profitable flash-loan arbitrage found right now.');
    console.log(c.dim('  This is the normal state of efficient markets: bots keep major pools aligned. Re-run later or'));
    console.log(c.dim('  lower --max-amount / try another --pair. Use "simulate" mode to exercise the full flow risk-free.'));
  }
  console.log('');

  return results;
}

/** Evaluates a fixed borrow amount across every ordered pair of pools and returns the best route. */
function bestRouteForFixedAmount(pools, direction, amount, premiumBps) {
  let best = null;
  for (let i = 0; i < pools.length; i += 1) {
    for (let j = 0; j < pools.length; j += 1) {
      if (i === j) continue;
      const { leg1, leg2 } = buildLegs(pools[i], pools[j], direction);
      if (leg1.reserveIn <= 0n || leg1.reserveOut <= 0n || leg2.reserveIn <= 0n || leg2.reserveOut <= 0n) continue;
      const res = evaluateTwoSwap(amount, leg1, leg2, premiumBps);
      if (!best || res.netProfit > best.netProfit) {
        best = { ...res, direction, leg1, leg2, poolA: pools[i], poolB: pools[j], maxAmount: amount, profitable: res.netProfit > 0n, searched: 1 };
      }
    }
  }
  return best;
}

async function _abort(message, result) {
  if (result && result.json) {
    if (!result.silent) console.log(JSON.stringify({ ok: false, error: message, ...result }, jsonReplacer, 2));
  } else if (!(result && result.silent)) {
    console.error(c.red(`\n  ABORTED: ${message}\n`));
  }
  const err = new Error(message);
  err.userFacing = true;
  throw err;
}

/**
 * Full real-network flow for one pair.
 *
 *   execute=false (default): dry run. Reads live state, computes the route, and if the contract is
 *                            deployed, simulates executeArbitrage via eth_call. Nothing is sent.
 *   execute=true           : additionally requires CONFIRM_REAL=yes, PRIVATE_KEY and CONTRACT_ADDRESS,
 *                            runs all preflight checks, then broadcasts the transaction.
 */
async function run(options = {}) {
  const {
    networkName,
    rpcUrl,
    pair: pairSpec,
    first: firstDexSpec,
    second: secondDexSpec,
    assetSymbol,
    amountHuman,
    minProfitHuman,
    maxAmountHuman,
    execute = false,
    deadlineSeconds = DEFAULT_DEADLINE_SECONDS,
    contractAddress: contractOverride,
    minLiquidityUsd: minLiquidityOverride,
    json = false,
    silent = false,
    // When true, stop right after route selection + eth_call simulation and return the ready-to-sign
    // transaction (to/data) instead of printing/executing. Used by the desktop app's MetaMask flow.
    prepareOnly = false,
    // Broadcast privacy for --execute. Default: private on Ethereum mainnet (Flashbots Protect or
    // PRIVATE_RPC_URL_<CHAIN>), public on other chains. `public: true` opts into the public mempool.
    private: privateOption = false,
    public: publicOption = false,
  } = options;

  const outFlags = { json, silent };
  const log = json || silent ? () => {} : (...a) => console.log(...a);
  const network = getNetwork(networkName);
  const broadcast = chain.resolveBroadcastMode({
    network,
    private: privateOption === true,
    public: publicOption === true,
  });
  if (!broadcast.ok && (execute || (privateOption === true && publicOption === true))) {
    await _abort(broadcast.error, { mode: execute ? 'real-execute' : 'real-dry-run', network: network.id, ...outFlags });
  }
  const provider = await chain.createProvider(network, rpcUrl);

  if (Boolean(firstDexSpec) !== Boolean(secondDexSpec)) {
    await _abort('pass both --first and --second (or neither to auto-select the best route)', outFlags);
  }

  const defaultPair = network.pairs[0].join('/');
  const pair = findPair(network, pairSpec || defaultPair);

  const block = await chain.readLatestBlock(provider);
  const restoreSnapshot = chain.pinProviderToBlock(provider, block.number);
  const [feeInfo, premiumBps, balancerFee] = await Promise.all([
    chain.getFeeInfo(provider, block),
    chain.getFlashPremiumBps(provider, network),
    _readBalancerFee(provider, network),
  ]);
  const gasPriceWei = feeInfo.gasPrice;
  const balancerFeePercentage = balancerFee.ok ? balancerFee.feePercentage : null;
  const balancerFeeError = balancerFee.ok ? null : balancerFee.error;
  const factoryCache = new Map();
  const minLiquidityUsd = resolveMinLiquidity(network, minLiquidityOverride);

  // ---- Pools ---------------------------------------------------------------------------
  let forcedDexes = null;
  if (firstDexSpec) {
    const firstDex = findDex(network, firstDexSpec);
    const secondDex = findDex(network, secondDexSpec);
    for (const dex of [firstDex, secondDex]) {
      if (dex.enabled === false) {
        await _abort(
          `${dex.name} is disabled on ${network.id}${dex.disabledReason ? `: ${dex.disabledReason}` : ''}. Choose an enabled DEX.`,
          outFlags
        );
      }
    }
    if (firstDex.id === secondDex.id && firstDex.version !== 3) {
      await _abort('--first and --second must be different DEXs', outFlags);
    }
    forcedDexes = [firstDex, secondDex];
  }

  const pricesInfo = await chain.getUsdPrices(provider, network, [pair.base, pair.quote]);
  const fetched = await collectPools(
    provider,
    network,
    pair,
    forcedDexes || enabledVenues(network),
    factoryCache,
    _liquidityOptions(network, pair, pricesInfo, minLiquidityUsd)
  );
  const pools = fetched.pools;
  if (forcedDexes) {
    if (pools.length < 2) {
      await _abort(
        `no ${pair.base.symbol}/${pair.quote.symbol} pool on one of the selected DEXs` +
          _filteredSummary(fetched.filtered) +
          (fetched.errors.length ? ` (${fetched.errors.join('; ')})` : ''),
        outFlags
      );
    }
    for (const dex of forcedDexes) {
      if (!pools.some((p) => p.dexId === dex.id)) {
        await _abort(`pool not found on ${dex.name}${_filteredSummary(fetched.filtered)}`, outFlags);
      }
    }
  } else if (pools.length < 2) {
    await _abort(
      `need at least two DEX pools with ${pair.base.symbol}/${pair.quote.symbol} liquidity` +
        (minLiquidityUsd > 0 ? ` above the $${minLiquidityUsd} minimum` : '') +
        _filteredSummary(fetched.filtered) +
        (fetched.errors.length ? ` (${fetched.errors.join('; ')})` : ''),
      outFlags
    );
  }

  // ---- Candidate routes ------------------------------------------------------------------
  // --asset pins the borrowed token. Otherwise both directions are evaluated (borrow base or
  // borrow quote), unless --amount fixes a size in base-token units.
  const fixedAmount = amountHuman !== undefined && amountHuman !== null;
  const dirs = assetSymbol
    ? [resolveDirection(pair, assetSymbol)]
    : fixedAmount
      ? [{ direction: 'X', asset: pair.base, other: pair.quote }]
      : [
          { direction: 'X', asset: pair.base, other: pair.quote },
          { direction: 'Y', asset: pair.quote, other: pair.base },
        ];

  const capCache = new Map();
  const balancerCapCache = new Map();
  const quotePerBase = _midPrice(pools, pair);
  const quoteOut = makeLegQuoter(provider, pair);
  const hasV3Pools = pools.some((p) => p.version === 3);
  const candidates = [];
  for (const d of dirs) {
    const providers = await _flashProviders(provider, network, d.asset, {
      premiumBps,
      balancerFee,
      aaveCapCache: capCache,
      balancerCapCache,
    });
    const fixed = fixedAmount ? parseAmount(amountHuman, d.asset.decimals, 'amount') : null;
    for (const fp of providers) {
      const maxAmount = _applyMaxAmount(fp.capacity.cap, maxAmountHuman, d.asset);
      let candPlan = null;
      // A fixed size must fit the selected provider's live flash-loan capacity.
      if (maxAmount > 0n && (fixed === null || fixed <= maxAmount)) {
        if (forcedDexes) {
          const poolsFirst = pools.filter((p) => p.dexId === forcedDexes[0].id);
          const poolsSecond = pools.filter((p) => p.dexId === forcedDexes[1].id);
          candPlan = (
            await findBestForcedRoute({
              poolsFirst,
              poolsSecond,
              direction: d.direction,
              premiumBps: fp.premiumBps,
              premiumFn: fp.premiumFn,
              maxAmount,
              fixedAmount: fixed,
              quoteOut,
            })
          ).plan;
        } else if (fixedAmount) {
          candPlan = await bestRouteForFixedAmountMixed(
            pools,
            d.direction,
            fixed,
            fp.premiumBps,
            quoteOut,
            fp.premiumFn
          );
        } else if (hasV3Pools) {
          candPlan = (
            await findBestPlanMixed({
              pools,
              pair,
              direction: d.direction,
              premiumBps: fp.premiumBps,
              premiumFn: fp.premiumFn,
              maxAmount,
              quoteOut,
            })
          ).plan;
        } else {
          candPlan = findBestPlan({
            pools,
            direction: d.direction,
            premiumBps: fp.premiumBps,
            premiumFn: fp.premiumFn,
            maxAmount,
          }).plan;
        }
      }
      candidates.push({
        ...d,
        provider: fp,
        capacity: fp.capacity,
        maxAmount,
        plan: candPlan,
        quoteValue: _netProfitInQuote(candPlan, pair, quotePerBase),
      });
    }
  }
  // Stable ordering by expected profit in quote-token units; no-plan candidates go last.
  const chosen = selectBestCandidate(candidates);
  const { direction, asset, other, capacity: capInfo, plan, provider: flashProviderInfo } = chosen;
  const flashProviderId = flashProviderInfo.id;
  const isNativeAsset = asset.address.toLowerCase() === network.wrappedNative.toLowerCase();

  if (capInfo.cap <= 0n || chosen.maxAmount <= 0n) {
    await _abort(
      `no configured flash-loan provider has ${asset.symbol} liquidity available right now (Aave V3${balancerFee.ok ? ' and Balancer V2' : ''})`,
      outFlags
    );
  }

  if (!plan) {
    const pairName = `${pair.base.symbol}/${pair.quote.symbol}`;
    const borrowText = dirs.map((d) => d.asset.symbol).join(' or ');
    const noOpp = {
      ok: true,
      executed: false,
      reason: 'no-opportunity',
      network: network.id,
      pair: pairName,
      directionsChecked: dirs.map((d) => d.asset.symbol),
      providersChecked: Object.fromEntries(
        dirs.map((d) => [d.asset.symbol, balancerFee.ok ? ['aave', 'balancer'] : ['aave']])
      ),
      message: 'no trade size is profitable after the flash-loan fee and DEX fees',
    };
    if (json && !silent) {
      console.log(JSON.stringify(noOpp, null, 2));
    } else if (!silent) {
      const feeText = balancerFee.ok
        ? `Aave V3 ${fmtPct(premiumBps)}, Balancer V2 ${_fmtPercentNumber(_balancerFeePct(balancerFee.feePercentage))}`
        : `Aave V3 ${fmtPct(premiumBps)}; Balancer V2 unavailable (${balancerFee.error})`;
      console.log('');
      console.log(c.yellow(`  No profitable route for ${pairName} on ${network.label} right now (flash fees: ${feeText}; flash-borrow ${borrowText}).`));
      console.log(c.dim('  Pools are consistent with each other after fees. Nothing to do; re-run later or check other pairs with "real scan".'));
      console.log('');
    }
    return noOpp;
  }

  const leg1 = plan.leg1;
  const leg2 = plan.leg2;
  const amount = plan.amountIn;
  const deadline = BigInt(block.timestamp + Number(deadlineSeconds));

  // ---- On-chain execution parameters -------------------------------------------------
  const contractAddress = String(contractOverride || process.env.CONTRACT_ADDRESS || '').trim();
  const hasContract = contractAddress !== '' && ethers.isAddress(contractAddress) && contractAddress !== ethers.ZeroAddress;
  let contractCode = '0x';
  let owner = null;
  let artifact = null;
  if (hasContract) {
    contractCode = await provider.getCode(contractAddress);
    if (contractCode === '0x') {
      await _abort(`no contract code at CONTRACT_ADDRESS ${contractAddress} on ${network.id}`, outFlags);
    }
    artifact = loadArtifact({ quiet: true });
    const readContract = new ethers.Contract(contractAddress, artifact.abi, provider);
    owner = await readContract.owner();
  }

  // ---- Gas estimate: eth_estimateGas on the real contract call when configured ---------
  // The constant is only a fallback when no contract is configured or estimation fails.
  const userMinProfit =
    minProfitHuman !== undefined && minProfitHuman !== null
      ? parseAmount(minProfitHuman, asset.decimals, 'min-profit')
      : null;
  let gasUnits = EXECUTION_GAS_UNITS;
  let gasEstimateSource = 'fallback';
  let gasEstimateError = null;
  if (hasContract) {
    const provisional = buildExecutionCall({
      leg1,
      leg2,
      asset,
      other,
      out1: plan.out1,
      out2: plan.out2,
      minProfit: userMinProfit ?? 0n,
      deadline,
    });
    try {
      gasUnits = await chain.estimateExecuteGas({
        provider,
        artifact,
        contractAddress,
        from: owner,
        asset: asset.address,
        amount,
        flashProvider: flashProviderId,
        ...(provisional.useAdvanced ? { advancedParams: provisional.advancedParams } : { params: provisional.params }),
      });
      gasEstimateSource = 'estimate';
    } catch (err) {
      gasEstimateError =
        (err && err.revert && err.revert.message) || (err && err.message) || String(err);
    }
  }
  const gasCostWei = gasUnits * gasPriceWei;
  const gasConversion = await convertGasToAsset({ provider, network, pair, pools, asset, gasCostWei });
  const gasCostAsset = gasConversion.amount;
  const gasNetted = gasCostAsset !== null;
  const netAfterGas = gasNetted ? plan.netProfit - gasCostAsset : null;

  let minProfit;
  if (userMinProfit !== null) {
    minProfit = userMinProfit;
  } else if (execute) {
    if (!gasNetted) {
      await _abort(
        `--min-profit is required when the flash-borrowed asset (${asset.symbol}) is not the wrapped native token and gas could not be converted to ${asset.symbol} (${gasConversion.error})`,
        outFlags
      );
    }
    // Default on-chain floor: profit must at least cover the estimated gas bill converted into
    // the borrowed asset (1:1 for wrapped native, otherwise the live DEX quote).
    minProfit = gasCostAsset > 0n ? gasCostAsset : 1n;
  } else {
    minProfit = 0n; // dry run: show what the contract would actually realise
  }

  const { useAdvanced, params, advancedParams } = buildExecutionCall({
    leg1,
    leg2,
    asset,
    other,
    out1: plan.out1,
    out2: plan.out2,
    minProfit,
    deadline,
  });

  // ---- Report -------------------------------------------------------------------------
  const pairName = `${pair.base.symbol}/${pair.quote.symbol}`;
  log('');
  if (execute) {
    const modeText =
      broadcast.mode === 'private'
        ? `private via ${broadcast.source === 'default-flashbots-protect' ? 'Flashbots Protect' : 'configured private RPC'} (${broadcast.rpcHost})`
        : 'public RPC (public mempool)';
    log(c.bold(c.red(`  REAL EXECUTION REQUESTED - ${network.label} (chain ${network.chainId}) - broadcast mode: ${modeText}`)));
  } else {
    log(c.bold(`  REAL NETWORK DRY RUN - ${network.label} (chain ${network.chainId})`));
  }
  rule();
  if (execute) {
    result.broadcastMode = broadcast.mode;
    result.broadcastRpcHost = broadcast.mode === 'private' ? broadcast.rpcHost : null;
    result.broadcastSource = broadcast.source;
  }
  const flashFeePct = _providerFeePct(flashProviderInfo);
  log(
    `  Pair ${pairName}   flash-borrow ${asset.symbol} via ${flashProviderInfo.label}   Aave V3 premium ${fmtPct(premiumBps)}   Balancer V2 fee ${
      balancerFee.ok ? _fmtPercentNumber(_balancerFeePct(balancerFee.feePercentage)) : `unavailable (${balancerFee.error})`
    }   block ${block.number}   gas ${fmtGwei(gasPriceWei)}${feeInfo.eip1559 ? ' maxFee (EIP-1559)' : ' (legacy)'}`
  );
  if (feeInfo.eip1559) {
    log(c.dim(`  Fee schedule : EIP-1559 maxFeePerGas ${fmtGwei(feeInfo.maxFeePerGas)} (base ${fmtGwei(feeInfo.baseFeePerGas)} + priority ${fmtGwei(feeInfo.maxPriorityFeePerGas)} floor)`));
  }
  _printPools(pools, pair);
  log(`  Route        : borrow ${fmtAmount(amount, asset.decimals)} ${asset.symbol} from ${flashProviderInfo.label}`);
  log(`    Leg 1      : swap ${fmtAmount(amount, asset.decimals)} ${asset.symbol} -> ${fmtAmount(plan.out1, other.decimals, { maxFrac: 4 })} ${other.symbol} on ${leg1.pool.name} (router ${leg1.pool.router})`);
  log(`    Leg 2      : swap ${fmtAmount(plan.out1, other.decimals, { maxFrac: 4 })} ${other.symbol} -> ${fmtAmount(plan.out2, asset.decimals, { maxFrac: 8 })} ${asset.symbol} on ${leg2.pool.name} (router ${leg2.pool.router})`);
  log(`  Flash fee    : ${_fmtNet(plan.premium, asset.decimals)} ${asset.symbol}`);
  log(
    `  Local estimate: net ${plan.netProfit >= 0n ? '+' : ''}${_fmtNet(plan.netProfit, asset.decimals)} ${asset.symbol} after flash fee (${flashProviderInfo.label} liquidity cap ${fmtAmount(capInfo.cap, asset.decimals, { maxFrac: 2 })} ${asset.symbol})`
  );
  const gasSourceLabel =
    gasEstimateSource === 'estimate'
      ? 'eth_estimateGas'
      : `fallback constant${gasEstimateError ? `; estimate failed: ${gasEstimateError}` : ''}`;
  log(
    `  Gas estimate : ${gasUnits.toLocaleString('en-US')} gas (${gasSourceLabel}) @ ${fmtGwei(gasPriceWei)} = ${fmtAmount(gasCostWei, 18, { maxFrac: 8 })} ${network.nativeSymbol}`
  );
  if (gasNetted) {
    const convLabel =
      gasConversion.source === 'wrapped-native'
        ? 'wrapped native 1:1'
        : gasConversion.source === 'zero-gas'
          ? 'zero gas price'
          : 'live DEX quote';
    log(
      `    in ${asset.symbol}: ${_fmtNet(gasCostAsset, asset.decimals)} ${asset.symbol} (${convLabel}) -> net after gas ${netAfterGas >= 0n ? '+' : ''}${_fmtNet(netAfterGas, asset.decimals)} ${asset.symbol}`
    );
  } else {
    log(c.yellow(`    gas not netted: ${gasConversion.error || 'gas could not be priced in the borrowed asset'}`));
  }

  const result = {
    ok: true,
    mode: execute ? 'real-execute' : 'real-dry-run',
    network: network.id,
    chainId: network.chainId,
    pair: pairName,
    flashAsset: asset.symbol,
    flashProvider: flashProviderId,
    flashProviderLabel: flashProviderInfo.label,
    flashFeePercentage: flashProviderInfo.feePercentage.toString(),
    flashFeePct,
    direction,
    route: { first: leg1.pool.name, firstDexId: leg1.pool.dexId, second: leg2.pool.name, secondDexId: leg2.pool.dexId },
    amount: amount.toString(),
    out1: plan.out1.toString(),
    out2: plan.out2.toString(),
    premium: plan.premium.toString(),
    expectedNetProfit: plan.netProfit.toString(),
    minProfit: minProfit.toString(),
    minLiquidityUsd,
    liquidityFiltered: fetched.filtered.map((f) => ({
      dex: f.dex,
      dexId: f.dexId,
      pool: f.pool,
      liquidityUsd: f.liquidityUsd.toString(),
      message: f.message,
    })),
    liquidityFilterWarning: pricesInfo.warning || null,
    gasNetted,
    gasUnits: gasUnits.toString(),
    gasEstimateSource,
    gasEstimateError,
    gasCostWei: gasCostWei.toString(),
    gasCostAsset: gasCostAsset === null ? null : gasCostAsset.toString(),
    gasCostAssetSource: gasConversion.source,
    gasCostAssetError: gasConversion.error,
    netAfterGasWei: netAfterGas === null ? null : netAfterGas.toString(),
    profitableBeforeGas: plan.netProfit > 0n,
    profitableAfterGas: gasNetted && netAfterGas > 0n,
    feeMode: feeInfo.eip1559 ? 'eip1559' : 'legacy',
    baseFeePerGas: feeInfo.baseFeePerGas.toString(),
    maxFeePerGas: feeInfo.maxFeePerGas === null ? null : feeInfo.maxFeePerGas.toString(),
    maxPriorityFeePerGas: feeInfo.maxPriorityFeePerGas === null ? null : feeInfo.maxPriorityFeePerGas.toString(),
    premiumBps,
    balancerFeePercentage: balancerFeePercentage === null ? null : balancerFeePercentage.toString(),
    balancerFeeError,
    blockNumber: block.number,
    contractAddress: hasContract ? contractAddress : null,
    executed: false,
    useAdvanced,
  };

  // ---- eth_call simulation of the actual contract ---------------------------------------
  let simulatedProfit = null;
  if (hasContract) {
    // Route discovery uses one reproducible pool snapshot. Preflight execution simulation
    // uses current chain state to avoid approving a stale transaction from that snapshot.
    restoreSnapshot();
    const sim = await chain.simulateExecute({
      provider,
      artifact,
      contractAddress,
      from: owner,
      asset: asset.address,
      amount,
      flashProvider: flashProviderId,
      ...(useAdvanced ? { advancedParams } : { params }),
    });
    if (sim.ok) {
      simulatedProfit = sim.profit;
      result.simulatedProfit = sim.profit.toString();
      log(c.green(`  On-chain simulation (eth_call): SUCCESS - the contract would realise ${fmtAmount(sim.profit, asset.decimals, { maxFrac: 8 })} ${asset.symbol} (minProfit floor ${fmtAmount(minProfit, asset.decimals, { maxFrac: 8 })} ${asset.symbol})`));
      if (execute && gasNetted && sim.profit <= gasCostAsset) {
        await _abort(
          `simulated profit ${fmtAmount(sim.profit, asset.decimals, { maxFrac: 8 })} ${asset.symbol} does not cover estimated gas ${fmtAmount(gasCostAsset, asset.decimals, { maxFrac: 8 })} ${asset.symbol} (${fmtAmount(gasCostWei, 18, { maxFrac: 8 })} ${network.nativeSymbol})`,
          { ...result, ...outFlags }
        );
      }
    } else {
      result.simulationError = sim.revert.message;
      log(c.red(`  On-chain simulation (eth_call): REVERT - ${sim.revert.message}`));
      if (execute) {
        await _abort(`preflight simulation reverted: ${sim.revert.message}`, { ...result, ...outFlags });
      } else {
        log(c.dim('  (dry run) The real transaction would revert with the reason above. Nothing was sent.'));
      }
    }
  } else if (execute) {
    await _abort('CONTRACT_ADDRESS is not set (or invalid). Deploy the contract first: npm run deploy', { ...result, ...outFlags });
  } else {
    log(c.yellow('  No deployed contract configured (CONTRACT_ADDRESS): skipping eth_call simulation, showing local AMM estimate only.'));
  }

  if (prepareOnly) {
    const artifact = loadArtifact({ quiet: true });
    const iface = new ethers.Interface(artifact.abi);
    const functionName = chain.executeFunctionName(useAdvanced, flashProviderId);
    const data = iface.encodeFunctionData(
      functionName,
      useAdvanced ? [asset.address, amount, advancedParams] : [asset.address, amount, params]
    );
    result.mode = 'real-prepare';
    result.pairBase = pair.base.symbol;
    result.pairQuote = pair.quote.symbol;
    result.asset = asset.symbol;
    result.assetAddress = asset.address;
    result.assetDecimals = asset.decimals;
    result.otherAsset = other.symbol;
    result.otherAddress = other.address;
    result.otherDecimals = other.decimals;
    result.isNativeAsset = isNativeAsset;
    result.owner = owner;
    result.params = {
      routerBuy: params.routerBuy,
      routerSell: params.routerSell,
      pathBuy: params.pathBuy,
      pathSell: params.pathSell,
      minProfit: params.minProfit.toString(),
      deadline: params.deadline.toString(),
    };
    if (useAdvanced) {
      result.advancedParams = {
        leg1: {
          kind: advancedParams.leg1.kind,
          router: advancedParams.leg1.router,
          tokenIn: advancedParams.leg1.tokenIn,
          tokenOut: advancedParams.leg1.tokenOut,
          fee: advancedParams.leg1.fee,
          amountOutMin: advancedParams.leg1.amountOutMin.toString(),
        },
        leg2: {
          kind: advancedParams.leg2.kind,
          router: advancedParams.leg2.router,
          tokenIn: advancedParams.leg2.tokenIn,
          tokenOut: advancedParams.leg2.tokenOut,
          fee: advancedParams.leg2.fee,
          amountOutMin: advancedParams.leg2.amountOutMin.toString(),
        },
        minProfit: advancedParams.minProfit.toString(),
        deadline: advancedParams.deadline.toString(),
      };
    }
    result.tx = hasContract ? { from: owner, to: contractAddress, data, value: '0x0' } : null;
    return result;
  }

  if (!execute) {
    log('');
    log(c.bold('  DRY RUN - nothing was signed or sent.'));
    if (netAfterGas !== null && netAfterGas <= 0n) log(c.yellow('  Local estimate says this route does not cover estimated gas.'));
    if (simulatedProfit !== null && gasNetted && simulatedProfit <= gasCostAsset) log(c.yellow('  On-chain simulation profit does not cover estimated gas.'));
    log(c.dim('  To broadcast for real: run the same command with --execute (requires CONFIRM_REAL=yes, PRIVATE_KEY, CONTRACT_ADDRESS).'));
    log(c.dim('  Ethereum mainnet --execute submits privately via Flashbots Protect by default; use --public to broadcast publicly.'));
    log('');
    if (json && !silent) console.log(JSON.stringify(result, jsonReplacer, 2));
    return result;
  }

  // ---- Real execution gates --------------------------------------------------------------
  if (process.env.CONFIRM_REAL !== 'yes') {
    await _abort('real transactions require CONFIRM_REAL=yes in your environment (.env). Nothing was sent.', { ...result, ...outFlags });
  }
  const signer = chain.createWallet(provider, process.env.PRIVATE_KEY);
  const signerAddress = await signer.getAddress();
  result.wallet = signerAddress;

  if (owner && signerAddress.toLowerCase() !== owner.toLowerCase()) {
    await _abort(`wallet ${signerAddress} is not the contract owner ${owner}; executeArbitrage is owner-only`, { ...result, ...outFlags });
  }
  if (netAfterGas !== null && netAfterGas <= 0n) {
    await _abort('local estimate is not profitable after estimated gas - refusing to send', { ...result, ...outFlags });
  }
  if (plan.netProfit <= 0n) {
    await _abort('local estimate shows no profit after the flash-loan fee - refusing to send', { ...result, ...outFlags });
  }

  const nativeBalance = await provider.getBalance(signerAddress);
  const gasBudget = gasUnits * 2n * gasPriceWei + ethers.parseEther('0.0005');
  if (nativeBalance < gasBudget) {
    await _abort(
      `wallet ${signerAddress} has ${fmtAmount(nativeBalance, 18, { maxFrac: 6 })} ${network.nativeSymbol}, likely not enough for gas (budget ${fmtAmount(gasBudget, 18, { maxFrac: 6 })} ${network.nativeSymbol})`,
      { ...result, ...outFlags }
    );
  }

  if (simulatedProfit === null) {
    await _abort('preflight simulation did not succeed - refusing to send', { ...result, ...outFlags });
  }

  log('');
  if (broadcast.mode === 'private') {
    const label = broadcast.source === 'default-flashbots-protect' ? 'Flashbots Protect' : 'configured private RPC';
    log(
      c.yellow(
        `  All preflight checks passed. Signing locally and submitting PRIVATELY via ${label} (${broadcast.rpcHost}) with ${signerAddress} - never sent to the public mempool ...`
      )
    );
  } else {
    log(c.yellow(`  All preflight checks passed. Broadcasting PUBLICLY via the configured RPC with ${signerAddress} ...`));
  }

  let sent;
  try {
    sent = await chain.sendExecute({
      signer,
      artifact,
      contractAddress,
      asset: asset.address,
      amount,
      flashProvider: flashProviderId,
      ...(useAdvanced ? { advancedParams } : { params }),
      // Per-chain fee handling: explicit EIP-1559 maxFeePerGas + maxPriorityFeePerGas (type-2)
      // on chains with a live base fee, legacy gasPrice on chains without one (e.g. BSC).
      ...(feeInfo.eip1559
        ? { maxFeePerGas: feeInfo.maxFeePerGas, maxPriorityFeePerGas: feeInfo.maxPriorityFeePerGas }
        : { gasPrice: feeInfo.gasPrice }),
      // When set, sendExecute signs locally and submits only to this private endpoint; any error
      // throws and there is intentionally NO fallback to the public provider/mempool.
      privateRpcUrl: broadcast.mode === 'private' ? broadcast.rpcUrl : null,
    });
  } catch (err) {
    const iface = new ethers.Interface(artifact.abi);
    const revert = chain.decodeRevert(iface, err);
    const prefix =
      broadcast.mode === 'private'
        ? 'private transaction submission failed; nothing was broadcast to the public mempool and no public fallback was attempted'
        : 'transaction failed before/while mining';
    await _abort(`${prefix}: ${revert.message}`, { ...result, ...outFlags });
  }

  const explorer = network.explorerTx ? `${network.explorerTx}${sent.txHash}` : null;
  result.txHash = sent.txHash;
  result.broadcastMode = broadcast.mode;
  result.broadcastRpcHost = broadcast.mode === 'private' ? broadcast.rpcHost : null;
  if (sent.pending) {
    result.executed = false;
    result.pending = true;
    result.blockNumber = null;
    result.gasUsed = null;
    result.effectiveGasPrice = null;
    result.feeWei = null;
    result.event = null;
    if (sent.receiptError) result.receiptError = sent.receiptError;
    log('');
    log(c.yellow(c.bold('  TRANSACTION SUBMITTED PRIVATELY - RECEIPT NOT AVAILABLE YET')));
    rule();
    log(`  Tx hash    : ${sent.txHash}`);
    if (explorer) log(`  Explorer   : ${explorer}`);
    log(
      c.yellow(
        `  The private RPC accepted the transaction, but no receipt was returned within the wait window${
          sent.receiptError ? ` (${sent.receiptError})` : ''
        }.`
      )
    );
    log(c.yellow('  Do NOT rebroadcast or resend: check the explorer / nonce before trying again.'));
    log('');
    if (json && !silent) console.log(JSON.stringify(result, jsonReplacer, 2));
    return result;
  }
  result.executed = sent.status === 1;
  result.blockNumber = sent.blockNumber;
  result.gasUsed = sent.gasUsed.toString();
  result.effectiveGasPrice = sent.effectiveGasPrice.toString();
  result.feeWei = sent.feeWei.toString();
  result.event = sent.event
    ? {
        asset: sent.event.asset,
        amount: sent.event.amount.toString(),
        premium: sent.event.premium.toString(),
        profit: sent.event.profit.toString(),
      }
    : null;

  log('');
  if (sent.status === 1) {
    log(c.green(c.bold('  TRANSACTION MINED SUCCESSFULLY')));
  } else {
    log(c.red(c.bold('  TRANSACTION REVERTED ON-CHAIN')));
  }
  rule();
  log(`  Tx hash    : ${sent.txHash}`);
  if (explorer) log(`  Explorer   : ${explorer}`);
  log(`  Broadcast  : ${broadcast.mode === 'private' ? `private via ${broadcast.rpcHost}` : 'public RPC'}`);
  log(`  Block      : ${sent.blockNumber}   gas used ${sent.gasUsed.toLocaleString('en-US')} @ ${fmtGwei(sent.effectiveGasPrice)} = ${fmtAmount(sent.feeWei, 18, { maxFrac: 8 })} ${network.nativeSymbol}`);
  if (sent.event) {
    log(`  Profit     : ${fmtAmount(sent.event.profit, asset.decimals, { maxFrac: 8 })} ${asset.symbol} (after repaying ${fmtAmount(sent.event.amount, asset.decimals)} ${asset.symbol} + ${fmtAmount(sent.event.premium, asset.decimals, { maxFrac: 8 })} premium)`);
    let actualFeeAsset = null;
    if (isNativeAsset) {
      actualFeeAsset = sent.feeWei;
    } else {
      const conv = await convertGasToAsset({ provider, network, pair, pools, asset, gasCostWei: sent.feeWei });
      actualFeeAsset = conv.amount;
    }
    if (actualFeeAsset !== null) {
      const net = sent.event.profit - actualFeeAsset;
      result.feeInBorrowedAsset = actualFeeAsset.toString();
      result.netAfterActualGas = net.toString();
      log(
        `  Net of gas : ${net >= 0n ? '+' : ''}${fmtAmount(net, asset.decimals, { maxFrac: 8 })} ${asset.symbol} (${net >= 0n ? c.green('profit') : c.red('loss')})${
          isNativeAsset ? '' : ' (actual fee converted at the live DEX quote)'
        }`
      );
    } else {
      log(
        c.yellow(
          `  Gas fee ${fmtAmount(sent.feeWei, 18, { maxFrac: 8 })} ${network.nativeSymbol} was paid in ${network.nativeSymbol} and could not be converted to ${asset.symbol}`
        )
      );
    }
  } else if (sent.status === 1) {
    log(c.yellow('  No ArbExecuted event found in the receipt - check the explorer link above.'));
  }
  log('');

  if (json && !silent) console.log(JSON.stringify(result, jsonReplacer, 2));
  return result;
}

module.exports = {
  SCAN_GAS_UNITS,
  EXECUTION_GAS_UNITS,
  DEFAULT_DEADLINE_SECONDS,
  DEFAULT_MIN_LIQUIDITY_USD,
  configuredScanTimeout,
  buildExecutionCall,
  convertGasToAsset,
  resolveDirection,
  resolveMinLiquidity,
  classifyPoolLiquidity,
  serializePlan,
  selectBestCandidate,
  scan,
  run,
};
