'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  getAmountOut,
  flashPremium,
  balancerFlashFee,
  evaluateTwoSwap,
  evaluateTwoSwapAsync,
  optimizeTwoSwap,
  optimizeTwoSwapAsync,
  buildLegs,
  findBestPlan,
  applyPlanToPools,
  poolPrice,
} = require('../src/amm');

const E18 = 10n ** 18n;
const E6 = 10n ** 6n;

/** Deterministic PRNG for property-style tests. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('getAmountOut matches the Uniswap V2 formula', () => {
  // in=1000, reserves 10000/20000, 0.30% fee -> 1813 (floor)
  assert.equal(getAmountOut(1000n, 10000n, 20000n, 30), 1813n);
  // Zero/empty inputs return zero instead of throwing.
  assert.equal(getAmountOut(0n, 10000n, 20000n, 30), 0n);
  assert.equal(getAmountOut(1000n, 0n, 20000n, 30), 0n);
  assert.equal(getAmountOut(1000n, 10000n, 0n, 30), 0n);
  // A zero fee yields the pure constant-product output.
  assert.equal(getAmountOut(100n, 1000n, 1000n, 0), (100n * 1000n) / (1000n + 100n));
  // Fee bounds are validated.
  assert.throws(() => getAmountOut(1n, 1n, 1n, 10000), RangeError);
  assert.throws(() => getAmountOut(1n, 1n, 1n, -1), RangeError);
  // Output is always strictly below the output reserve.
  assert.ok(getAmountOut(10n ** 30n, 1000n, 1000n, 30) < 1000n);
});

test('flashPremium rounds up like Aave V3', () => {
  assert.equal(flashPremium(0n, 5), 0n);
  assert.equal(flashPremium(1n, 5), 1n); // 0.0005 -> 1
  assert.equal(flashPremium(10000n, 5), 5n); // exact
  assert.equal(flashPremium(10001n, 5), 6n); // 5.0005 -> 6
  assert.equal(flashPremium(10n ** 18n, 5), 5n * 10n ** 14n);
  assert.equal(flashPremium(1000n, 0), 0n);
});

test('evaluateTwoSwap computes legs, gross and net profit', () => {
  const leg1 = { reserveIn: 1200n * E18, reserveOut: 3_780_000n * E6, feeBps: 30 };
  const leg2 = { reserveIn: 3_000_000n * E6, reserveOut: 1000n * E18, feeBps: 30 };
  const r = evaluateTwoSwap(10n * E18, leg1, leg2, 5);
  assert.equal(r.out1, getAmountOut(r.amountIn, leg1.reserveIn, leg1.reserveOut, 30));
  assert.equal(r.out2, getAmountOut(r.out1, leg2.reserveIn, leg2.reserveOut, 30));
  assert.equal(r.grossProfit, r.out2 - r.amountIn);
  assert.equal(r.netProfit, r.grossProfit - r.premium);
  assert.ok(r.netProfit > 0n);
});

test('optimizeTwoSwap finds the true optimum (matches brute force on small pools)', () => {
  const rng = mulberry32(12345);
  for (let trial = 0; trial < 25; trial += 1) {
    const r1in = BigInt(500 + Math.floor(rng() * 5000));
    const r1out = BigInt(500 + Math.floor(rng() * 5000));
    const r2in = BigInt(500 + Math.floor(rng() * 5000));
    const r2out = BigInt(500 + Math.floor(rng() * 5000));
    const fee1 = Math.floor(rng() * 100);
    const fee2 = Math.floor(rng() * 100);
    const premiumBps = Math.floor(rng() * 20);
    const maxAmount = BigInt(200 + Math.floor(rng() * 4000));

    const leg1 = { reserveIn: r1in, reserveOut: r1out, feeBps: fee1 };
    const leg2 = { reserveIn: r2in, reserveOut: r2out, feeBps: fee2 };

    // Brute force over every integer size.
    let bruteBest = { netProfit: 0n, amountIn: 0n };
    for (let x = 1n; x <= maxAmount; x += 1n) {
      const r = evaluateTwoSwap(x, leg1, leg2, premiumBps);
      if (r.netProfit > bruteBest.netProfit) bruteBest = { netProfit: r.netProfit, amountIn: x };
    }

    const opt = optimizeTwoSwap({ leg1, leg2, premiumBps, maxAmount });
    assert.equal(opt.netProfit, bruteBest.netProfit, `trial ${trial}: optimal profit must match brute force`);
    assert.equal(opt.amountIn, bruteBest.amountIn, `trial ${trial}: optimal size must match brute force`);
    assert.equal(opt.profitable, bruteBest.netProfit > 0n);
    if (opt.profitable) {
      // Any perturbation of the optimal size must not be better.
      for (const delta of [-100n, -1n, 1n, 100n]) {
        const x = opt.amountIn + delta;
        if (x > 0n && x <= maxAmount) {
          assert.ok(evaluateTwoSwap(x, leg1, leg2, premiumBps).netProfit <= opt.netProfit);
        }
      }
    }
  }
});

test('optimizeTwoSwap respects maxAmount and returns non-profitable for aligned pools', () => {
  const leg1 = { reserveIn: 1200n * E18, reserveOut: 3_780_000n * E6, feeBps: 30 };
  const leg2 = { reserveIn: 3_000_000n * E6, reserveOut: 1000n * E18, feeBps: 30 };
  const full = optimizeTwoSwap({ leg1, leg2, premiumBps: 5, maxAmount: 500n * E18 });
  assert.ok(full.profitable);
  assert.ok(full.amountIn <= 500n * E18);

  const cap = 1n * E18;
  const capped = optimizeTwoSwap({ leg1, leg2, premiumBps: 5, maxAmount: cap });
  assert.ok(capped.profitable);
  assert.ok(capped.amountIn <= cap, 'never exceeds the cap');
  // The cap is far below the unconstrained optimum, so the best size sits at/next to the cap
  // (integer rounding can move it a few billionths of a token below the cap).
  assert.ok(capped.amountIn > cap - cap / 100n, `expected near-cap size, got ${capped.amountIn}`);
  assert.ok(capped.netProfit >= evaluateTwoSwap(cap, leg1, leg2, 5).netProfit, 'at least as good as borrowing exactly the cap');
  assert.ok(capped.netProfit <= full.netProfit, 'never better than the unconstrained optimum');

  // Two pools at the same price: no size can overcome the round-trip fees.
  const flat1 = { reserveIn: 1000n * E18, reserveOut: 3_000_000n * E6, feeBps: 30 };
  const flat2 = { reserveIn: 3_000_000n * E6, reserveOut: 1000n * E18, feeBps: 30 };
  const none = optimizeTwoSwap({ leg1: flat1, leg2: flat2, premiumBps: 5, maxAmount: 100n * E18 });
  assert.equal(none.profitable, false);
  assert.equal(none.amountIn, 0n);
  assert.equal(none.netProfit, 0n);

  // maxAmount = 0 is handled gracefully.
  const zero = optimizeTwoSwap({ leg1, leg2, premiumBps: 5, maxAmount: 0n });
  assert.equal(zero.profitable, false);
  assert.equal(zero.amountIn, 0n);
});

test('findBestPlan selects the right route and direction', () => {
  const pools = [
    { name: 'Uniswap V2', feeBps: 30, reserveX: 1000n * E18, reserveY: 3_000_000n * E6 },
    { name: 'SushiSwap', feeBps: 30, reserveX: 1200n * E18, reserveY: 3_780_000n * E6 },
  ];
  const maxX = 200n * E18;

  // Borrow X (WETH): sell WETH on the expensive pool (SushiSwap), buy back on Uniswap V2.
  const x = findBestPlan({ pools, direction: 'X', premiumBps: 5, maxAmount: maxX });
  assert.equal(x.evaluated, 2);
  assert.ok(x.plan);
  assert.equal(x.plan.leg1.pool.name, 'SushiSwap');
  assert.equal(x.plan.leg2.pool.name, 'Uniswap V2');
  assert.equal(x.plan.leg1.tokenIn, 'X');
  assert.equal(x.plan.leg2.tokenOut, 'X');
  assert.equal(x.plan.netProfit, evaluateTwoSwap(x.plan.amountIn, x.plan.leg1, x.plan.leg2, 5).netProfit);

  // Borrow Y (USDC): buy WETH on the cheap pool (Uniswap V2), sell on SushiSwap.
  const y = findBestPlan({ pools, direction: 'Y', premiumBps: 5, maxAmount: 600_000n * E6 });
  assert.ok(y.plan);
  assert.equal(y.plan.leg1.pool.name, 'Uniswap V2');
  assert.equal(y.plan.leg2.pool.name, 'SushiSwap');
  assert.equal(y.plan.leg1.tokenIn, 'Y');
  assert.equal(y.plan.leg2.tokenOut, 'Y');
  assert.ok(y.plan.netProfit > 0n);

  // Both directions are in the same economic ballpark, but they are NOT equivalent: fee-on-input
  // and price impact make the optimal round trip depend on which token is borrowed (here borrowing
  // USDC earns ~2.7% more than borrowing WETH), which is why the scanner checks both directions.
  const profitXinUsd = Number(x.plan.netProfit) * 3000 / 1e18;
  const profitYinUsd = Number(y.plan.netProfit) / 1e6;
  assert.ok(Math.abs(profitXinUsd - profitYinUsd) / profitYinUsd < 0.05, `X=${profitXinUsd} Y=${profitYinUsd}`);
  assert.ok(y.plan.netProfit > 0n);

  assert.throws(() => findBestPlan({ pools, direction: 'Z', premiumBps: 5, maxAmount: maxX }), /direction/);
  assert.throws(() => findBestPlan({ pools: [pools[0]], direction: 'X', premiumBps: 5, maxAmount: maxX }), /at least two pools/);
});

test('findBestPlan reports no plan when pools are aligned or liquidity is empty', () => {
  const aligned = [
    { name: 'A', feeBps: 30, reserveX: 1000n * E18, reserveY: 3_000_000n * E6 },
    { name: 'B', feeBps: 30, reserveX: 500n * E18, reserveY: 1_500_000n * E6 },
  ];
  const res = findBestPlan({ pools: aligned, direction: 'X', premiumBps: 5, maxAmount: 100n * E18 });
  assert.equal(res.plan, null);
  assert.equal(res.evaluated, 2);

  const withEmpty = [
    { name: 'A', feeBps: 30, reserveX: 1000n * E18, reserveY: 3_000_000n * E6 },
    { name: 'B', feeBps: 30, reserveX: 0n, reserveY: 0n },
  ];
  const res2 = findBestPlan({ pools: withEmpty, direction: 'X', premiumBps: 5, maxAmount: 100n * E18 });
  assert.equal(res2.plan, null);
  assert.equal(res2.evaluated, 0, 'empty pools are skipped');
});

test('buildLegs and applyPlanToPools keep the AMM model self-consistent', () => {
  const pools = [
    { name: 'Cheap', feeBps: 30, reserveX: 1000n * E18, reserveY: 3_000_000n * E6 },
    { name: 'Expensive', feeBps: 25, reserveX: 1200n * E18, reserveY: 3_780_000n * E6 },
  ];
  const { leg1, leg2 } = buildLegs(pools[1], pools[0], 'X');
  assert.equal(leg1.reserveIn, pools[1].reserveX);
  assert.equal(leg1.reserveOut, pools[1].reserveY);
  assert.equal(leg2.reserveIn, pools[0].reserveY);
  assert.equal(leg2.reserveOut, pools[0].reserveX);

  const plan = findBestPlan({ pools, direction: 'X', premiumBps: 5, maxAmount: 200n * E18 }).plan;
  assert.ok(plan);
  const snapshot = pools.map((p) => ({ ...p }));
  const next = applyPlanToPools(pools, plan);

  // Inputs are untouched (pure update).
  assert.deepEqual(pools, snapshot);
  assert.notEqual(next[0], pools[0]);

  // Router-style token deltas equal the modelled swap outputs.
  const expensiveAfter = next.find((p) => p.name === 'Expensive');
  const cheapAfter = next.find((p) => p.name === 'Cheap');
  assert.equal(expensiveAfter.reserveX, pools[1].reserveX + plan.amountIn);
  assert.equal(expensiveAfter.reserveY, pools[1].reserveY - plan.out1);
  assert.equal(cheapAfter.reserveY, pools[0].reserveY + plan.out1);
  assert.equal(cheapAfter.reserveX, pools[0].reserveX - plan.out2);

  // Total reserves are conserved apart from fees, and the pool prices converge.
  const gapBefore = Math.abs(poolPrice(pools[1], 18, 6) / poolPrice(pools[0], 18, 6) - 1);
  const gapAfter = Math.abs(poolPrice(expensiveAfter, 18, 6) / poolPrice(cheapAfter, 18, 6) - 1);
  assert.ok(gapAfter < gapBefore, 'arbitrage must move prices closer together');

  // The same trade is no longer profitable on the updated pools.
  const again = findBestPlan({ pools: next, direction: 'X', premiumBps: 5, maxAmount: 200n * E18 });
  assert.equal(again.plan, null);
});

test('poolPrice converts raw reserves into human-unit prices', () => {
  const pool = { reserveX: 1000n * E18, reserveY: 3_000_000n * E6 };
  assert.ok(Math.abs(poolPrice(pool, 18, 6) - 3000) < 1e-9);
  const pool2 = { reserveX: 2000n * E18, reserveY: 50n * 10n ** 8n }; // WETH/WBTC (8 decimals)
  assert.ok(Math.abs(poolPrice(pool2, 18, 8) - 0.025) < 1e-12);
  assert.ok(Math.abs(poolPrice(pool2) - 0.025e-10) < 1e-16); // default 18/18 decimals = raw ratio
});

test('V3 legs, async evaluation and mixed-venue optimisation use exact BigInt maths', async () => {
  const v2Pool = {
    name: 'V2 cheap',
    dexId: 'uniswap-v2',
    feeBps: 30,
    reserveX: 1000n * E18,
    reserveY: 3_000_000n * E6,
  };
  const v3Pool = {
    version: 3,
    name: 'V3 0.30% expensive',
    dexId: 'uniswap-v3',
    fee: 3000,
    feeBps: 30,
    router: '0x0000000000000000000000000000000000000001',
    quoter: '0x0000000000000000000000000000000000000002',
    v3ReserveX: 1200n * E18,
    v3ReserveY: 3_780_000n * E6,
  };

  const { leg1, leg2 } = buildLegs(v3Pool, v2Pool, 'X');
  assert.equal(leg1.version, 3);
  assert.equal(leg1.fee, 3000);
  assert.equal(leg1.reserveIn, 0n);
  assert.equal(leg2.version, undefined);
  assert.equal(leg2.reserveIn, v2Pool.reserveY);

  const quoteOut = async (leg, amountIn) => {
    if (leg.version === 3) {
      const reserveIn = leg.tokenIn === 'X' ? leg.pool.v3ReserveX : leg.pool.v3ReserveY;
      const reserveOut = leg.tokenIn === 'X' ? leg.pool.v3ReserveY : leg.pool.v3ReserveX;
      return getAmountOut(amountIn, reserveIn, reserveOut, leg.feeBps);
    }
    return getAmountOut(amountIn, leg.reserveIn, leg.reserveOut, leg.feeBps);
  };

  const amountIn = 10n * E18;
  const evaluated = await evaluateTwoSwapAsync(amountIn, leg1, leg2, 5, quoteOut);
  const out1 = getAmountOut(amountIn, v3Pool.v3ReserveX, v3Pool.v3ReserveY, 30);
  const out2 = getAmountOut(out1, v2Pool.reserveY, v2Pool.reserveX, 30);
  assert.equal(evaluated.out1, out1);
  assert.equal(evaluated.out2, out2);
  assert.equal(evaluated.premium, flashPremium(amountIn, 5));
  assert.equal(evaluated.netProfit, out2 - amountIn - evaluated.premium);
  assert.equal(evaluated.grossProfit, out2 - amountIn);

  const asyncOpt = await optimizeTwoSwapAsync({
    leg1,
    leg2,
    premiumBps: 5,
    maxAmount: 200n * E18,
    quoteOut,
    samples: 10,
    refine: 10,
  });
  const syncOpt = optimizeTwoSwap({
    leg1: { reserveIn: v3Pool.v3ReserveX, reserveOut: v3Pool.v3ReserveY, feeBps: 30 },
    leg2: { reserveIn: v2Pool.reserveY, reserveOut: v2Pool.reserveX, feeBps: 30 },
    premiumBps: 5,
    maxAmount: 200n * E18,
  });
  assert.equal(asyncOpt.profitable, true);
  assert.ok(asyncOpt.netProfit > 0n);
  assert.ok(asyncOpt.searched > 0);
  // The async grid/refinement is approximate, but must find a trade near the exact optimum.
  assert.ok(asyncOpt.netProfit >= (syncOpt.netProfit * 99n) / 100n, `${asyncOpt.netProfit} vs ${syncOpt.netProfit}`);

  // V3->V3 across fee tiers: same router, two fee tiers with different prices.
  const v3Cheap = { ...v3Pool, fee: 500, feeBps: 5, name: 'V3 0.05% cheap', v3ReserveX: 1000n * E18, v3ReserveY: 3_000_000n * E6 };
  const legs = buildLegs(v3Pool, v3Cheap, 'X');
  const v3Quote = async (leg, x) => {
    const reserveIn = leg.tokenIn === 'X' ? leg.pool.v3ReserveX : leg.pool.v3ReserveY;
    const reserveOut = leg.tokenIn === 'X' ? leg.pool.v3ReserveY : leg.pool.v3ReserveX;
    return getAmountOut(x, reserveIn, reserveOut, leg.feeBps);
  };
  const cross = await optimizeTwoSwapAsync({
    leg1: legs.leg1,
    leg2: legs.leg2,
    premiumBps: 5,
    maxAmount: 100n * E18,
    quoteOut: v3Quote,
    samples: 8,
    refine: 8,
  });
  assert.equal(cross.profitable, true);
  assert.equal(legs.leg1.fee, 3000);
  assert.equal(legs.leg2.fee, 500);

  // Zero/empty inputs never throw and never report a profit.
  const empty = await optimizeTwoSwapAsync({
    leg1,
    leg2,
    premiumBps: 5,
    maxAmount: 0n,
    quoteOut,
  });
  assert.equal(empty.profitable, false);
  assert.equal(empty.netProfit, 0n);
});

test('balancerFlashFee matches Balancer FixedPoint.mulUp rounding and bounds', () => {
  const E = 10n ** 18n;
  assert.equal(balancerFlashFee(0n, 10n ** 14n), 0n);
  assert.equal(balancerFlashFee(E, 0n), 0n);
  assert.equal(balancerFlashFee(1n, 1n), 1n); // 1 wei * 1e-18 rounds up to 1 wei
  assert.equal(balancerFlashFee(E, 10n ** 14n), 10n ** 14n); // 0.01% exact
  assert.equal(balancerFlashFee(10001n, 5n * 10n ** 14n), 6n); // ceil(5.0005) = 6
  assert.equal(balancerFlashFee(10_000n, 5n * 10n ** 14n), 5n); // exact 5
  assert.equal(balancerFlashFee(E, 10n ** 16n), 10n ** 16n); // 1% protocol cap
  assert.throws(() => balancerFlashFee(1n, -1n), RangeError);
  assert.throws(() => balancerFlashFee(1n, E + 1n), RangeError);
});

test('optimizer accepts provider-specific flash fees and cheapest provider unlocks marginal routes', () => {
  const E = 10n ** 18n;
  const maxAmount = 200n * E;
  const pools = [
    { name: 'A', feeBps: 30, reserveX: 1200n * E, reserveY: 3_780_000n * E6 },
    { name: 'B', feeBps: 30, reserveX: 1000n * E, reserveY: 3_000_000n * E6 },
  ];
  const aave = findBestPlan({ pools, direction: 'X', premiumBps: 5, maxAmount }).plan;
  const zeroFee = findBestPlan({
    pools,
    direction: 'X',
    premiumBps: 5,
    premiumFn: (x) => balancerFlashFee(x, 0n),
    maxAmount,
  }).plan;
  assert.ok(aave && zeroFee);
  assert.equal(zeroFee.premium, 0n);
  assert.equal(zeroFee.netProfit, zeroFee.out2 - zeroFee.amountIn);
  assert.ok(zeroFee.netProfit > aave.netProfit, 'zero-fee provider beats Aave 5 bps');
  // Re-optimising under the cheaper fee can also pick a slightly different size.
  assert.equal(aave.premium, flashPremium(aave.amountIn, 5));

  const pct = 3n * 10n ** 14n; // 0.03% (Balancer 18-decimal fixed point)
  const bal = findBestPlan({
    pools,
    direction: 'X',
    premiumBps: 5,
    premiumFn: (x) => balancerFlashFee(x, pct),
    maxAmount,
  }).plan;
  assert.ok(bal);
  assert.equal(bal.premium, balancerFlashFee(bal.amountIn, pct));
  assert.equal(bal.netProfit, bal.out2 - bal.amountIn - bal.premium);
  assert.ok(bal.premium > 0n);

  // Marginal 3 bps price gap (zero DEX fees): unprofitable at Aave's 5 bps, profitable at Balancer 0%.
  const tight = [
    { name: 'A', feeBps: 0, reserveX: 1000n * E, reserveY: 3_000_000n * E6 },
    { name: 'B', feeBps: 0, reserveX: 1000n * E, reserveY: 3_000_900n * E6 },
  ];
  const aaveTight = findBestPlan({ pools: tight, direction: 'X', premiumBps: 5, maxAmount });
  assert.equal(aaveTight.plan, null, 'Aave 5 bps wipes out the marginal route');
  const balTight = findBestPlan({
    pools: tight,
    direction: 'X',
    premiumBps: 5,
    premiumFn: (x) => balancerFlashFee(x, 0n),
    maxAmount,
  });
  assert.ok(balTight.plan && balTight.plan.netProfit > 0n, 'zero-fee Balancer provider unlocks it');
  assert.equal(balTight.plan.premium, 0n);
});

test('async V3 optimizer threads premiumFn through evaluation and refinement', async () => {
  const E = 10n ** 18n;
  const leg1 = { version: 3, reserveIn: 0n, reserveOut: 0n, feeBps: 30 };
  const leg2 = { version: 3, reserveIn: 0n, reserveOut: 0n, feeBps: 30 };
  const quoteOut = (_leg, amountIn) => (amountIn * 105n) / 100n; // deterministic 5% leg output
  const pct = 5n * 10n ** 14n; // 0.05%
  const maxAmount = 100n * E;
  const premiumFn = (x) => balancerFlashFee(x, pct);
  const short = await evaluateTwoSwapAsync(10n * E, leg1, leg2, undefined, quoteOut, premiumFn);
  assert.equal(short.premium, balancerFlashFee(10n * E, pct));
  assert.equal(short.netProfit, short.out2 - short.amountIn - short.premium);
  const opt = await optimizeTwoSwapAsync({
    leg1,
    leg2,
    premiumFn,
    maxAmount,
    quoteOut,
    samples: 8,
    refine: 8,
  });
  assert.equal(opt.profitable, true);
  assert.equal(opt.premium, premiumFn(opt.amountIn));
  assert.equal(opt.netProfit, opt.out2 - opt.amountIn - opt.premium);
});
