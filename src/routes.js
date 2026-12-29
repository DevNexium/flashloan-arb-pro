'use strict';

/**
 * Multi-hop cycle route discovery.
 *
 * The pair scanner only ever looks at one X/Y pair at a time, so the only round trip it can find
 * is "borrow X, swap X->Y, swap Y->X" on two pools of that same pair. That structure misses every
 * dislocation that only exists *between* pairs: if USDC is rich on one venue and cbBTC is cheap on
 * another, the profitable trade is WETH -> USDC -> cbBTC -> WETH, and no amount of two-pool
 * searching will ever surface it.
 *
 * This module joins every pool the scanner has already verified into one token graph (tokens are
 * nodes, pools are directed edges in both orientations) and searches for closed cycles of
 * `minHops..maxHops` swaps that return to the borrowed asset.
 *
 * Pure data structure work: no RPC, no config lookups. The caller supplies pools that already
 * passed compatibility and liquidity checks, plus the flash-loan fee model and (for V3 legs) a
 * quoter.
 */

const { optimizeCycle, optimizeCycleAsync } = require('./amm');

const DEFAULT_MIN_HOPS = 3;
const DEFAULT_MAX_HOPS = 4;
const DEFAULT_MAX_POOLS_PER_EDGE = 3;
const DEFAULT_MAX_CYCLES = 400;
const DEFAULT_MAX_COMBOS = 240;
const DEFAULT_MAX_EVALUATIONS = 400;
/** Borrowing more than this multiple of a V2 hop's input reserve never pays (see findBestPlan). */
const RESERVE_CAP_MULTIPLE = 4n;

/** Creates an empty token graph. */
function createGraph() {
  return { tokens: new Map(), edges: new Map() };
}

function _pushEdge(graph, from, edge) {
  let list = graph.edges.get(from);
  if (!list) {
    list = [];
    graph.edges.set(from, list);
  }
  list.push(edge);
}

/**
 * Orients one pool into both directed edges of the graph.
 *
 * `pool.reserveX` always denominated `pair.base` and `pool.reserveY` `pair.quote` (see chain.js),
 * so orientation is a matter of picking the right side. V3 pools carry no constant-product
 * reserve - they are quoted through QuoterV2 - so their edges only carry router/quoter/fee
 * metadata and a zero depth used as a "no cap" signal by the optimiser.
 */
function _orient(pool, fromSymbol, toSymbol, pair) {
  const fromIsBase = fromSymbol === pair.base.symbol;
  const tokenIn = fromIsBase ? pair.base : pair.quote;
  const tokenOut = fromIsBase ? pair.quote : pair.base;

  const common = {
    pool,
    version: pool.version === 3 ? 3 : 2,
    from: fromSymbol,
    to: toSymbol,
    tokenIn: fromSymbol,
    tokenOut: toSymbol,
    tokenInAddress: tokenIn.address,
    tokenOutAddress: tokenOut.address,
    tokenInDecimals: tokenIn.decimals,
    tokenOutDecimals: tokenOut.decimals,
    feeBps: pool.feeBps,
    dexId: pool.dexId,
    dexName: pool.name,
    pairBase: pair.base.symbol,
    pairQuote: pair.quote.symbol,
    // chain.js reports USD depth as a bigint scaled by 1e8; the graph only needs a sortable number.
    liquidityUsd:
      typeof pool.liquidityUsd === 'number'
        ? pool.liquidityUsd
        : typeof pool.liquidityUsd === 'bigint'
          ? Number(pool.liquidityUsd)
          : 0,
  };

  if (common.version === 3) {
    return {
      ...common,
      fee: pool.fee,
      router: pool.router,
      quoter: pool.quoter,
      reserveIn: 0n,
      reserveOut: 0n,
    };
  }
  return {
    ...common,
    router: pool.router,
    reserveIn: fromIsBase ? pool.reserveX : pool.reserveY,
    reserveOut: fromIsBase ? pool.reserveY : pool.reserveX,
  };
}

/**
 * Adds every pool of one configured pair to the graph under both orientations.
 * Pools with no usable V2 depth and no V3 quoter are skipped; empty V2 reserves are skipped
 * because they cannot be swapped through at all.
 */
function addPairPools(graph, pair, pools) {
  if (!graph || !pair || !Array.isArray(pools)) return graph;
  const base = pair.base.symbol;
  const quote = pair.quote.symbol;
  graph.tokens.set(base, pair.base);
  graph.tokens.set(quote, pair.quote);

  for (const pool of pools) {
    if (!pool) continue;
    if (pool.version === 3) {
      if (!pool.quoter || !pool.router) continue;
    } else if (!(pool.reserveX > 0n) || !(pool.reserveY > 0n)) {
      continue;
    }
    _pushEdge(graph, base, _orient(pool, base, quote, pair));
    _pushEdge(graph, quote, _orient(pool, quote, base, pair));
  }
  return graph;
}

/** Distinct neighbouring tokens of `symbol`, best-liquidity pool first. */
function _neighbours(graph, symbol, limit) {
  const list = graph.edges.get(symbol) || [];
  const sorted = list.slice().sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  const seen = new Set();
  const out = [];
  for (const edge of sorted) {
    if (seen.has(edge.to)) continue;
    seen.add(edge.to);
    out.push(edge);
    if (limit && out.length >= limit) break;
  }
  return out;
}

/**
 * Enumerates simple cycles that start and end on `startSymbol`.
 *
 * Returns arrays of token symbols, e.g. ['WETH','USDC','cbBTC','WETH'] for a triangle. The start
 * token is never repeated in the middle, so no token is swapped through twice (which would make
 * the balance-delta accounting ambiguous and the route strictly worse anyway).
 *
 * @param {object} graph               Result of createGraph/addPairPools.
 * @param {string} startSymbol         Borrowed asset; the cycle must return to it.
 * @param {object} [opts]
 * @param {number} [opts.minHops]      Shortest cycle to return (default 3 - two hops are the
 *                                     pair scanner's own territory).
 * @param {number} [opts.maxHops]      Longest cycle (default 4).
 * @param {number} [opts.maxCycles]    Hard stop on returned paths (default 400).
 */
function findCycles(graph, startSymbol, opts = {}) {
  const minHops = Math.max(2, Number(opts.minHops) || DEFAULT_MIN_HOPS);
  const maxHops = Math.max(minHops, Number(opts.maxHops) || DEFAULT_MAX_HOPS);
  const maxCycles = Math.max(1, Number(opts.maxCycles) || DEFAULT_MAX_CYCLES);

  const cycles = [];
  const path = [startSymbol];
  const used = new Set([startSymbol]);

  const walk = (current, hops) => {
    if (cycles.length >= maxCycles) return;
    if (hops >= maxHops) return;
    for (const edge of _neighbours(graph, current)) {
      const next = edge.to;
      if (next === startSymbol) {
        if (hops + 1 >= minHops) {
          path.push(startSymbol);
          cycles.push(path.slice());
          path.pop();
        }
        continue;
      }
      if (used.has(next)) continue;
      used.add(next);
      path.push(next);
      walk(next, hops + 1);
      path.pop();
      used.delete(next);
      if (cycles.length >= maxCycles) return;
    }
  };

  walk(startSymbol, 0);
  return cycles;
}

/** Picks at most `limit` pool edges for one directed hop, deepest first. */
function _edgesForHop(graph, from, to, limit) {
  const list = graph.edges.get(from) || [];
  return list
    .filter((e) => e.to === to)
    .sort((a, b) => b.liquidityUsd - a.liquidityUsd)
    .slice(0, limit);
}

/** Marginal from->to exchange rate of one directed edge in human units, or null if unknown. */
function _edgeRate(edge) {
  if (edge.version === 3) {
    const price = edge.pool && edge.pool.price;
    if (!(Number(price) > 0)) return null;
    if (edge.from === edge.pairBase) return Number(price);
    if (edge.from === edge.pairQuote) return 1 / Number(price);
    return null;
  }
  const rIn = Number(edge.reserveIn) / 10 ** Number(edge.tokenInDecimals);
  const rOut = Number(edge.reserveOut) / 10 ** Number(edge.tokenOutDecimals);
  if (!(rIn > 0) || !(rOut > 0) || !Number.isFinite(rIn) || !Number.isFinite(rOut)) return null;
  return rOut / rIn;
}

/**
 * Spot-price gate mirroring `_spotRouteCanBeatFees` for a whole cycle: the zero-size product of
 * the marginal rates (each reduced by its DEX fee) must exceed 1 + flash-loan fee, otherwise
 * price impact can only shrink the return and no size can become profitable. Unknown prices or
 * an unknown flash fee pass the gate - the optimiser remains the authority.
 */
function _cycleSpotBeatsFees(edges, flashFee) {
  if (flashFee === null || flashFee === undefined) return true;
  let product = 1;
  for (const edge of edges) {
    const rate = _edgeRate(edge);
    if (rate === null || !Number.isFinite(rate)) return true;
    product *= rate * (1 - Number(edge.feeBps || 0) / 10000);
  }
  if (!Number.isFinite(product)) return true;
  return product > 1 + flashFee;
}

/** Approximates the flash-loan fee fraction from an absolute-fee callback (Balancer V2). */
function _flashFeeFraction(premiumBps, premiumFn) {
  if (typeof premiumFn !== 'function') return Number(premiumBps || 0) / 10000;
  try {
    const fee = Number(premiumFn(10n ** 18n));
    return Number.isFinite(fee) && fee >= 0 ? fee / 1e18 : null;
  } catch {
    return null;
  }
}

/**
 * Expands a token path into concrete pool combinations, newest hop varying fastest.
 * Stops once `maxCombos` combinations have been produced so a dense hub (a token paired with
 * many venues) cannot explode into thousands of optimiser runs.
 */
function _enumerateCombos(perHop, maxCombos) {
  const out = [];
  const stack = [[]];
  while (stack.length > 0 && out.length < maxCombos) {
    const partial = stack.pop();
    const hop = partial.length;
    if (hop === perHop.length) {
      out.push(partial);
      continue;
    }
    for (const edge of perHop[hop]) {
      stack.push([...partial, edge]);
      if (out.length >= maxCombos) break;
    }
  }
  return out;
}

/**
 * Searches every closed cycle of `minHops..maxHops` swaps for the most profitable route.
 *
 * The returned plan uses the same field names as a two-leg plan (`amountIn`, `out1`, `out2`,
 * `premium`, `netProfit`, `leg1`, `leg2`) so every existing consumer keeps working, plus:
 *   - `legs`     : the full ordered leg list (this is what gets encoded for the contract)
 *   - `hops`     : legs.length
 *   - `path`     : the token symbols walked, first and last equal to `borrowSymbol`
 *   - `cycle`    : true, to tell it apart from a two-pool pair plan
 * `leg1`/`leg2` are the first and last legs, which for a two-leg route is exactly the old meaning.
 *
 * @param {object}   opts
 * @param {object}   opts.graph          Token graph (createGraph + addPairPools).
 * @param {string}   opts.borrowSymbol   Asset to flash-borrow; the cycle must return to it.
 * @param {bigint}   opts.maxAmount      Flash-loan capacity cap in borrowed-asset raw units.
 * @param {number}   [opts.premiumBps]   Aave premium in bps (ignored when premiumFn is given).
 * @param {function} [opts.premiumFn]    Provider-specific fee, e.g. Balancer V2.
 * @param {function} [opts.quoteOut]     Required when any candidate leg is V3.
 */
async function findBestCycle(opts) {
  const {
    graph,
    borrowSymbol,
    premiumBps,
    premiumFn,
    maxAmount,
    quoteOut,
    minHops = DEFAULT_MIN_HOPS,
    maxHops = DEFAULT_MAX_HOPS,
    maxPoolsPerEdge = DEFAULT_MAX_POOLS_PER_EDGE,
    maxCycles = DEFAULT_MAX_CYCLES,
    maxCombos = DEFAULT_MAX_COMBOS,
    samples = 8,
    refine = 8,
    maxRounds = 3,
  } = opts || {};

  if (!graph || !graph.edges) throw new Error('findBestCycle needs a token graph');
  const borrow = String(borrowSymbol || '');
  if (!borrow) throw new Error('findBestCycle needs a borrowSymbol');

  // An explicit route (run --route WETH>USDC>CBBTC) restricts the search to that one cycle.
  const forcedPath = Array.isArray(opts.path) && opts.path.length >= 3 ? opts.path.map(String) : null;
  if (forcedPath && (forcedPath[0] !== borrow || forcedPath[forcedPath.length - 1] !== borrow)) {
    throw new Error(`route ${forcedPath.join(' -> ')} must start and end on the borrowed asset ${borrow}`);
  }
  const paths = forcedPath ? [forcedPath] : findCycles(graph, borrow, { minHops, maxHops, maxCycles });
  if (paths.length === 0) return { plan: null, evaluated: 0, cycles: 0, combos: 0 };

  const cap = typeof maxAmount === 'bigint' ? maxAmount : 0n;
  if (cap <= 0n) return { plan: null, evaluated: 0, cycles: paths.length, combos: 0 };

  const flashFee = _flashFeeFraction(premiumBps, premiumFn);
  const maxEvaluations = Math.max(1, Number(opts.maxEvaluations) || DEFAULT_MAX_EVALUATIONS);

  let best = null;
  let evaluated = 0;
  let combos = 0;

  paths: for (const path of paths) {
    const perHop = [];
    for (let i = 0; i + 1 < path.length; i += 1) {
      const edges = _edgesForHop(graph, path[i], path[i + 1], maxPoolsPerEdge);
      if (edges.length === 0) break;
      perHop.push(edges);
    }
    if (perHop.length !== path.length - 1) continue;

    for (const legs of _enumerateCombos(perHop, maxCombos)) {
      combos += 1;
      if (legs.length < 2) continue;
      // Cheap spot gate first: a cycle whose zero-size rates cannot cover DEX + flash fees is
      // never profitable at any size, so it never reaches the optimiser (or the quoter).
      if (!_cycleSpotBeatsFees(legs, flashFee)) continue;

      // Cap the size by the borrowed-asset hop: pushing more than a few times that hop's input
      // reserve into it saturates the output while the repayment keeps growing (same rule as
      // findBestPlan). Intermediate hops are denominated in other tokens, so their reserves
      // cannot be compared against `amountIn`; their saturation only lowers profit, which the
      // optimiser already accounts for.
      let needsQuoter = false;
      for (const leg of legs) {
        if (leg.version === 3) needsQuoter = true;
      }
      let planCap = cap;
      const first = legs[0];
      if (first.version !== 3 && first.reserveIn > 0n) {
        const hopCap = first.reserveIn * RESERVE_CAP_MULTIPLE;
        if (hopCap < planCap) planCap = hopCap;
      }
      if (planCap <= 0n) continue;
      if (needsQuoter && typeof quoteOut !== 'function') continue;
      if (evaluated >= maxEvaluations) break paths;

      const result = needsQuoter
        ? await optimizeCycleAsync({ legs, premiumBps, premiumFn, maxAmount: planCap, quoteOut, samples, refine, maxRounds })
        : optimizeCycle({ legs, premiumBps, premiumFn, maxAmount: planCap });

      evaluated += 1;
      if (!result.profitable) continue;
      if (best && result.netProfit <= best.netProfit) continue;

      best = {
        ...result,
        cycle: true,
        hops: legs.length,
        path: path.slice(),
        borrowSymbol: borrow,
        direction: borrow,
        legs,
        leg1: legs[0],
        leg2: legs[legs.length - 1],
        poolA: legs[0].pool,
        poolB: legs[legs.length - 1].pool,
      };
    }
  }

  return { plan: best, evaluated, cycles: paths.length, combos };
}

/** Human route label, e.g. "Uniswap V3 0.05% -> PancakeSwap V3 0.01% -> Uniswap V3 0.30%". */
function cycleRouteLabel(legs) {
  if (!Array.isArray(legs) || legs.length === 0) return '';
  return legs.map((leg) => (leg.dexName || (leg.pool && leg.pool.name) || 'unknown')).join(' -> ');
}

module.exports = {
  createGraph,
  addPairPools,
  findCycles,
  findBestCycle,
  cycleRouteLabel,
  DEFAULT_MIN_HOPS,
  DEFAULT_MAX_HOPS,
};
