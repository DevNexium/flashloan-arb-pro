'use strict';

/**
 * Uniswap V2 style AMM math + flash-loan arbitrage optimiser.
 * Pure functions, BigInt only - shared by the simulator and the real-network scanner.
 */

const BPS = 10000n;

function _big(value, name) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value) && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw new TypeError(`${name} must be a BigInt-compatible integer, got ${typeof value}`);
}

/**
 * Uniswap V2 `getAmountOut`: fee is taken from the input token.
 * out = (in * (10000 - feeBps) * reserveOut) / (reserveIn * 10000 + in * (10000 - feeBps))
 */
function getAmountOut(amountIn, reserveIn, reserveOut, feeBps) {
  const a = _big(amountIn, 'amountIn');
  const rIn = _big(reserveIn, 'reserveIn');
  const rOut = _big(reserveOut, 'reserveOut');
  const fee = _big(feeBps, 'feeBps');
  if (fee < 0n || fee >= BPS) throw new RangeError(`feeBps out of range: ${fee}`);
  if (a <= 0n || rIn <= 0n || rOut <= 0n) return 0n;
  const amountInWithFee = a * (BPS - fee);
  return (amountInWithFee * rOut) / (rIn * BPS + amountInWithFee);
}

/** Aave V3 flash loan premium, rounded up to the nearest token unit. */
function flashPremium(amountIn, premiumBps) {
  const a = _big(amountIn, 'amountIn');
  const p = _big(premiumBps, 'premiumBps');
  if (p < 0n) throw new RangeError('premiumBps must be >= 0');
  if (a <= 0n) return 0n;
  return (a * p + BPS - 1n) / BPS;
}

/** Balancer V2 flash-loan percentages use 18-decimal fixed point (1e18 = 100%). */
const FEE_ONE = 10n ** 18n;

/**
 * Balancer Vault flash-loan fee: FixedPoint.mulUp(amount, feePercentage) - rounded up to the
 * nearest token unit, matching `Fees._calculateFlashLoanFeeAmount` on-chain.
 */
function balancerFlashFee(amountIn, feePercentage) {
  const a = _big(amountIn, 'amountIn');
  const p = _big(feePercentage, 'feePercentage');
  if (p < 0n || p > FEE_ONE) throw new RangeError(`feePercentage out of range: ${p}`);
  if (a <= 0n || p === 0n) return 0n;
  return (a * p + FEE_ONE - 1n) / FEE_ONE;
}

/** Resolves the flash-loan fee for `amountIn` from either bps or a provider-specific function. */
function _resolvePremium(amountIn, premiumBps, premiumFn) {
  if (premiumFn !== undefined && premiumFn !== null) {
    if (typeof premiumFn !== 'function') throw new TypeError('premiumFn must be a function');
    const fee = _big(premiumFn(amountIn), 'premium');
    if (fee < 0n) throw new RangeError('premium must be >= 0');
    return fee;
  }
  return flashPremium(amountIn, premiumBps);
}

/**
 * Async equivalent of evaluateTwoSwap for routes containing V3 legs. `quoteOut(leg, amountIn)`
 * returns the exact output for one leg (V2 maths or a QuoterV2 eth_call) as a BigInt or Promise.
 * An optional `premiumFn(amount)` overrides the Aave `premiumBps` fee model (e.g. Balancer V2).
 */
function evaluateTwoSwapAsync(amountIn, leg1, leg2, premiumBps, quoteOut, premiumFn) {
  return evaluateCycleAsync(amountIn, [leg1, leg2], premiumBps, quoteOut, premiumFn);
}

/** Geometric sample sizes between lo and hi (both included), used by the async V3 optimiser. */
function _sampleAmounts(lo, hi, count) {
  const n = Math.max(2, Math.floor(count));
  const values = new Map();
  const add = (x) => {
    if (x >= lo && x <= hi) values.set(x.toString(), x);
  };
  add(lo);
  add(hi);
  const loN = Number(lo);
  const hiN = Number(hi);
  if (
    Number.isSafeInteger(loN) &&
    Number.isSafeInteger(hiN) &&
    loN > 0 &&
    hiN > loN
  ) {
    const step = Math.log(hiN / loN) / (n - 1);
    for (let i = 0; i < n; i += 1) {
      const x = BigInt(Math.max(1, Math.floor(loN * Math.exp(step * i))));
      add(x > hi ? hi : x);
    }
  } else {
    for (let i = 0; i < n; i += 1) add(lo + ((hi - lo) * BigInt(i)) / BigInt(n - 1));
  }
  return [...values.values()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Optimises a mixed V2/V3 route of two or more legs. V2-only routes should keep using the exact
 * synchronous optimizeCycle; this sampler/refiner exists because V3 output is only available
 * through an async quoter and is not a simple constant-product formula. It evaluates a geometric
 * grid over [minAmount, maxAmount], then refines around the best sample. Returns the same result
 * shape as the synchronous optimiser.
 */
async function optimizeCycleAsync({
  legs,
  premiumBps,
  premiumFn,
  maxAmount,
  minAmount = 1n,
  quoteOut,
  samples = 16,
  refine = 16,
  maxRounds = 5,
}) {
  if (!Array.isArray(legs) || legs.length < 2) {
    throw new Error(`A cycle needs at least two legs, got ${Array.isArray(legs) ? legs.length : typeof legs}`);
  }
  const hi0 = _big(maxAmount, 'maxAmount');
  const lo0 = _big(minAmount, 'minAmount');
  if (hi0 < lo0 || hi0 <= 0n) {
    return { ..._ZERO_RESULT, maxAmount: hi0, profitable: false, searched: 0 };
  }
  const minX = lo0 < 1n ? 1n : lo0;
  let evaluations = 0;
  const cache = new Map();
  const evaluate = async (x) => {
    const key = x.toString();
    if (cache.has(key)) return cache.get(key);
    evaluations += 1;
    const result = await evaluateCycleAsync(x, legs, premiumBps, quoteOut, premiumFn);
    cache.set(key, result);
    return result;
  };

  const points = _sampleAmounts(minX, hi0, samples);
  let best = null;
  let bestIndex = -1;
  // These are independent exact-input quotes. Evaluate a grid together so a V3-backed
  // optimizer does not turn every route into dozens of serial network round trips.
  const pointResults = await Promise.all(points.map((point) => evaluate(point)));
  for (let i = 0; i < pointResults.length; i += 1) {
    const r = pointResults[i];
    if (r && (!best || r.netProfit > best.netProfit)) {
      best = r;
      bestIndex = i;
    }
  }

  // Refine inside the bracket around the best geometric sample. Endpoints of the bracket are
  // already evaluated; successive uniform rounds shrink the bracket geometrically so the
  // reported size gets close to the smooth optimum despite the coarse logarithmic grid.
  let lower = points[Math.max(0, bestIndex - 1)];
  let upper = points[Math.min(points.length - 1, bestIndex + 1)];
  const n = Math.max(4, Math.floor(refine));
  const rounds = Math.max(1, Math.floor(maxRounds));
  for (let round = 0; round < rounds && upper > lower; round += 1) {
    const span = upper - lower;
    const grid = [];
    for (let i = 0; i < n; i += 1) {
      grid.push(lower + (span * BigInt(i)) / BigInt(n - 1));
    }
    let localBest = 0;
    const gridResults = await Promise.all(grid.map((point) => evaluate(point)));
    let localBestResult = gridResults[0];
    if (!best || localBestResult.netProfit > best.netProfit) best = localBestResult;
    for (let i = 1; i < gridResults.length; i += 1) {
      const r = gridResults[i];
      if (!best || r.netProfit > best.netProfit) best = r;
      if (r.netProfit > localBestResult.netProfit) {
        localBest = i;
        localBestResult = r;
      }
    }
    lower = grid[Math.max(0, localBest - 1)];
    upper = grid[Math.min(grid.length - 1, localBest + 1)];
  }

  if (!best || best.netProfit <= 0n || best.amountIn <= 0n) {
    return { ..._ZERO_RESULT, maxAmount: hi0, profitable: false, searched: evaluations };
  }
  return { ...best, maxAmount: hi0, profitable: true, searched: evaluations };
}

/** Two-leg wrapper over optimizeCycleAsync (see optimizeTwoSwap). */
async function optimizeTwoSwapAsync(opts) {
  const { leg1, leg2, ...rest } = opts;
  return optimizeCycleAsync({ ...rest, legs: [leg1, leg2] });
}

/**
 * Simulates: borrow `amountIn` of tokenIn -> swap on leg1 (tokenIn -> tokenOut)
 * -> swap all proceeds on leg2 (tokenOut -> tokenIn) -> repay amountIn + premium.
 *
 * A leg is { reserveIn, reserveOut, feeBps } for the direction it is used in.
 */
function evaluateTwoSwap(amountIn, leg1, leg2, premiumBps, premiumFn) {
  return evaluateCycle(amountIn, [leg1, leg2], premiumBps, premiumFn);
}

/**
 * Simulates a closed cycle of `legs.length >= 2` swaps: borrow `amountIn` of the borrowed asset,
 * run every leg in order (each leg spends only what the previous one returned), then repay
 * `amountIn + premium`. The cycle must end on the borrowed asset, so `out2` is again denominated
 * in it and `netProfit` is directly comparable across routes of different lengths.
 *
 * Each leg is { reserveIn, reserveOut, feeBps } already oriented for the direction it is used in.
 * `out1` is the first leg's output (the first intermediate token) and `out2` the last leg's
 * output, so a two-leg cycle returns exactly what evaluateTwoSwap returns. `outs` carries every
 * intermediate amount for callers that need to model a longer route.
 */
function evaluateCycle(amountIn, legs, premiumBps, premiumFn) {
  const x = _big(amountIn, 'amountIn');
  if (!Array.isArray(legs) || legs.length < 2) {
    throw new Error(`A cycle needs at least two legs, got ${Array.isArray(legs) ? legs.length : typeof legs}`);
  }
  const outs = new Array(legs.length);
  let current = x;
  for (let i = 0; i < legs.length; i += 1) {
    current = getAmountOut(current, legs[i].reserveIn, legs[i].reserveOut, legs[i].feeBps);
    outs[i] = current;
  }
  const premium = _resolvePremium(x, premiumBps, premiumFn);
  const out2 = current;
  return {
    amountIn: x,
    out1: outs[0],
    out2,
    outs,
    premium,
    grossProfit: out2 - x,
    netProfit: out2 - x - premium,
  };
}

/**
 * Async equivalent of evaluateCycle for routes containing V3 legs. `quoteOut(leg, amountIn)`
 * returns the exact output for one leg (V2 maths or a QuoterV2 eth_call) as a BigInt or Promise.
 * An optional `premiumFn(amount)` overrides the Aave `premiumBps` fee model (e.g. Balancer V2).
 */
async function evaluateCycleAsync(amountIn, legs, premiumBps, quoteOut, premiumFn) {
  const x = _big(amountIn, 'amountIn');
  if (typeof quoteOut !== 'function') throw new TypeError('quoteOut must be a function');
  if (!Array.isArray(legs) || legs.length < 2) {
    throw new Error(`A cycle needs at least two legs, got ${Array.isArray(legs) ? legs.length : typeof legs}`);
  }
  const outs = new Array(legs.length);
  let current = x;
  for (let i = 0; i < legs.length; i += 1) {
    current = _big(await quoteOut(legs[i], current), `leg ${i + 1} output`);
    outs[i] = current;
  }
  const premium = _resolvePremium(x, premiumBps, premiumFn);
  const out2 = current;
  return {
    amountIn: x,
    out1: outs[0],
    out2,
    outs,
    premium,
    grossProfit: out2 - x,
    netProfit: out2 - x - premium,
  };
}

const _ZERO_RESULT = Object.freeze({
  amountIn: 0n,
  out1: 0n,
  out2: 0n,
  premium: 0n,
  grossProfit: 0n,
  netProfit: 0n,
});

// Ranges up to FULL_SCAN_LIMIT raw units are searched exhaustively (exact integer optimum,
// used by tests and tiny-decimal tokens). Wider ranges use ternary search + a local scan.
const FULL_SCAN_LIMIT = 20000n;
const LOCAL_SCAN_LIMIT = 4096;

/**
 * Approximate period (in input-token raw units) at which the first swap's integer output
 * advances by one unit. The resulting net-profit curve is a smooth concave curve plus a
 * rounding sawtooth with roughly this period, so the final local scan has to cover a few
 * periods to find the exact integer optimum.
 */
function _roundingPeriod(leg1) {
  const fee = _big(leg1.feeBps, 'leg1.feeBps');
  const rIn = _big(leg1.reserveIn, 'leg1.reserveIn');
  const rOut = _big(leg1.reserveOut, 'leg1.reserveOut');
  const denom = (BPS - fee) * rOut;
  if (denom <= 0n) return LOCAL_SCAN_LIMIT;
  const period = (rIn * BPS + denom - 1n) / denom;
  if (period < 1n) return 1;
  if (period > BigInt(LOCAL_SCAN_LIMIT)) return LOCAL_SCAN_LIMIT;
  return Number(period);
}

/**
 * Widest per-leg rounding period across a cycle. Each hop floors its own output, so a longer
 * route accumulates at least as much integer sawtooth as its coarsest hop; scanning a window
 * sized on the largest hop keeps the final local scan from missing the integer optimum.
 */
function _maxRoundingPeriod(legs) {
  let period = 1;
  for (const leg of legs) {
    const p = _roundingPeriod(leg);
    if (p > period) period = p;
  }
  return period;
}

/**
 * Finds the input size that maximises net profit for a closed cycle of two or more legs.
 *
 * Profit(x) is concave on [0, maxAmount] up to integer rounding (composition of concave swap
 * functions minus linear cost). A ternary search locates the smooth optimum, then an exact scan
 * over a window of a few rounding periods around it (plus both range endpoints) picks the best
 * integer size. If no size yields a strictly positive net profit, the zero result is returned.
 *
 * @param {Array}    opts.legs        Ordered, already-oriented legs; at least two.
 * @param {Array}   [opts.periodLegs] Legs whose rounding period sizes the final local scan.
 *                                     Defaults to `legs`; the 2-leg entry point passes only its
 *                                     first leg so its window stays bit-for-bit identical.
 */
function optimizeCycle({ legs, premiumBps, premiumFn, maxAmount, minAmount = 1n, periodLegs }) {
  if (!Array.isArray(legs) || legs.length < 2) {
    throw new Error(`A cycle needs at least two legs, got ${Array.isArray(legs) ? legs.length : typeof legs}`);
  }
  const hi0 = _big(maxAmount, 'maxAmount');
  const lo0 = _big(minAmount, 'minAmount');
  const premium = premiumFn ? 0n : _big(premiumBps, 'premiumBps');

  if (hi0 < lo0 || hi0 <= 0n) {
    return { ..._ZERO_RESULT, maxAmount: hi0, profitable: false, searched: 0 };
  }

  let evaluations = 0;
  const evaluate = (x) => {
    evaluations += 1;
    return evaluateCycle(x, legs, premium, premiumFn);
  };

  const minX = lo0 < 1n ? 1n : lo0;

  if (hi0 - minX <= FULL_SCAN_LIMIT) {
    // Small range: exhaustive scan gives the exact integer optimum.
    let best = evaluate(minX);
    for (let x = minX + 1n; x <= hi0; x += 1n) {
      const r = evaluate(x);
      if (r.netProfit > best.netProfit) best = r;
    }
    if (best.netProfit <= 0n || best.amountIn <= 0n) {
      return { ..._ZERO_RESULT, maxAmount: hi0, profitable: false, searched: evaluations };
    }
    return { ...best, maxAmount: hi0, profitable: true, searched: evaluations };
  }

  let lo = minX;
  let hi = hi0;
  while (hi - lo > 8n) {
    const third = (hi - lo) / 3n;
    const m1 = lo + third;
    const m2 = hi - third;
    if (m1 >= m2) break;
    if (evaluate(m1).netProfit < evaluate(m2).netProfit) {
      lo = m1 + 1n;
    } else {
      hi = m2 - 1n;
    }
  }

  // Expand the scan window by a few rounding periods (capped) so the sawtooth does not hide
  // the true integer optimum.
  const window = BigInt(Math.min(4 * _maxRoundingPeriod(periodLegs || legs) + 8, LOCAL_SCAN_LIMIT));
  let scanLo = lo - window;
  if (scanLo < minX) scanLo = minX;
  let scanHi = hi + window;
  if (scanHi > hi0) scanHi = hi0;

  let best = evaluate(scanLo);
  for (let x = scanLo + 1n; x <= scanHi; x += 1n) {
    const r = evaluate(x);
    if (r.netProfit > best.netProfit) best = r;
  }
  // Always consider the range endpoints explicitly (best size is at a bound when the optimum
  // lies outside [minAmount, maxAmount]).
  for (const edge of [minX, hi0]) {
    const r = evaluate(edge);
    if (r.netProfit > best.netProfit) best = r;
  }

  if (best.netProfit <= 0n || best.amountIn <= 0n) {
    return { ..._ZERO_RESULT, maxAmount: hi0, profitable: false, searched: evaluations };
  }
  return { ...best, maxAmount: hi0, profitable: true, searched: evaluations };
}

/**
 * Finds the input size that maximises net profit for exactly two legs.
 *
 * Kept as a thin wrapper over optimizeCycle so the two-leg path (the simulator, the pair scanner
 * and its tests) shares one implementation while keeping its original rounding window.
 */
function optimizeTwoSwap({ leg1, leg2, premiumBps, premiumFn, maxAmount, minAmount = 1n }) {
  return optimizeCycle({
    legs: [leg1, leg2],
    premiumBps,
    premiumFn,
    maxAmount,
    minAmount,
    periodLegs: [leg1],
  });
}

/**
 * Builds the two swap legs for an ordered pair of pools.
 * Direction 'X' borrows X: swap X -> Y on `poolA`, then Y -> X on `poolB`.
 * Direction 'Y' borrows Y: swap Y -> X on `poolA`, then X -> Y on `poolB`.
 */
function buildLegs(poolA, poolB, direction = 'X') {
  const dir = String(direction).toUpperCase();
  if (dir !== 'X' && dir !== 'Y') throw new Error(`direction must be "X" or "Y", got "${direction}"`);
  const make = (pool, tokenIn, tokenOut) => {
    if (pool.version === 3) {
      return {
        version: 3,
        pool,
        tokenIn,
        tokenOut,
        feeBps: pool.feeBps,
        fee: pool.fee,
        router: pool.router,
        quoter: pool.quoter,
        // V3 depth is not a constant-product reserve; the async optimiser uses QuoterV2 instead.
        reserveIn: 0n,
        reserveOut: 0n,
      };
    }
    return tokenIn === 'X'
      ? { pool, tokenIn, tokenOut, reserveIn: pool.reserveX, reserveOut: pool.reserveY, feeBps: pool.feeBps }
      : { pool, tokenIn, tokenOut, reserveIn: pool.reserveY, reserveOut: pool.reserveX, feeBps: pool.feeBps };
  };
  const leg1 = make(poolA, dir === 'X' ? 'X' : 'Y', dir === 'X' ? 'Y' : 'X');
  const leg2 = make(poolB, dir === 'X' ? 'Y' : 'X', dir === 'X' ? 'X' : 'Y');
  return { leg1, leg2 };
}

/**
 * Searches every ordered pair of pools for the best flash-loan arbitrage.
 *
 * @param {object}   opts
 * @param {Array}    opts.pools      [{ name, feeBps, reserveX, reserveY, ...meta }] - X is the base token, Y the quote token.
 * @param {'X'|'Y'}  opts.direction  Which token is flash-borrowed: 'X' (base) or 'Y' (quote).
 * @param {number}   opts.premiumBps Flash loan premium in bps (Aave V3: 5).
 * @param {bigint}   opts.maxAmount  Global cap on the borrowed amount (flash liquidity / user limit).
 */
function findBestPlan({ pools, direction = 'X', premiumBps, premiumFn, maxAmount }) {
  if (!Array.isArray(pools) || pools.length < 2) {
    throw new Error('Need at least two pools to look for an arbitrage');
  }
  const dir = String(direction).toUpperCase();
  if (dir !== 'X' && dir !== 'Y') throw new Error(`direction must be "X" or "Y", got "${direction}"`);
  const globalMax = _big(maxAmount, 'maxAmount');

  let best = null;
  let evaluated = 0;

  for (let i = 0; i < pools.length; i += 1) {
    for (let j = 0; j < pools.length; j += 1) {
      if (i === j) continue;
      const poolA = pools[i];
      const poolB = pools[j];
      const { leg1, leg2 } = buildLegs(poolA, poolB, dir);

      if (leg1.reserveIn <= 0n || leg1.reserveOut <= 0n || leg2.reserveIn <= 0n || leg2.reserveOut <= 0n) {
        continue;
      }

      // Borrowing several times the first pool's input reserve is never useful in practice
      // (output saturates while the repayment obligation keeps growing), so cap per plan.
      const planCap = globalMax < leg1.reserveIn * 4n ? globalMax : leg1.reserveIn * 4n;
      const result = optimizeTwoSwap({ leg1, leg2, premiumBps, premiumFn, maxAmount: planCap });
      evaluated += 1;
      if (!result.profitable) continue;

      if (!best || result.netProfit > best.netProfit) {
        best = { ...result, direction: dir, leg1, leg2, poolA, poolB };
      }
    }
  }

  return { plan: best, evaluated };
}

/** Applies an executed plan to a pool list, returning new pool objects (reserves are never mutated in place). */
function applyPlanToPools(pools, plan) {
  return pools.map((pool) => {
    let reserveX = pool.reserveX;
    let reserveY = pool.reserveY;

    if (pool === plan.leg1.pool) {
      if (plan.leg1.tokenIn === 'X') {
        reserveX += plan.amountIn;
        reserveY -= plan.out1;
      } else {
        reserveY += plan.amountIn;
        reserveX -= plan.out1;
      }
    }
    if (pool === plan.leg2.pool) {
      if (plan.leg2.tokenIn === 'X') {
        reserveX += plan.out1;
        reserveY -= plan.out2;
      } else {
        reserveY += plan.out1;
        reserveX -= plan.out2;
      }
    }
    return { ...pool, reserveX, reserveY };
  });
}

/** Marginal price of X in Y on a pool, in human units (float, display only). */
function poolPrice(pool, decimalsX = 18, decimalsY = 18) {
  if (typeof pool.price === 'number' && Number.isFinite(pool.price) && pool.price > 0) return pool.price;
  return (Number(pool.reserveY) / Number(pool.reserveX)) * 10 ** (decimalsX - decimalsY);
}

module.exports = {
  BPS,
  FEE_ONE,
  getAmountOut,
  flashPremium,
  balancerFlashFee,
  evaluateTwoSwap,
  evaluateTwoSwapAsync,
  evaluateCycle,
  evaluateCycleAsync,
  optimizeTwoSwap,
  optimizeTwoSwapAsync,
  optimizeCycle,
  optimizeCycleAsync,
  buildLegs,
  findBestPlan,
  applyPlanToPools,
  poolPrice,
};
