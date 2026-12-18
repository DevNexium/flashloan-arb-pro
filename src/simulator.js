'use strict';

/**
 * "Not real" mode: a self-contained paper-trading simulator.
 *
 * - Uses the exact same AMM + flash-loan maths as the real-network scanner.
 * - Maintains a persistent simulated market (pool reserves) and paper account in state/paper-<chain>.json.
 * - NEVER needs a private key and NEVER sends a transaction.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseUnits } = require('ethers');
const { getNetwork } = require('./config');
const { findBestPlan, applyPlanToPools, poolPrice } = require('./amm');
const { fmtAmount, fmtUsd, fmtPrice, toFloat, pad } = require('./format');
const { c, rule, title } = require('./logger');
const { loadScenario } = require('./scenarios');

const STATE_VERSION = 1;
const MAX_TRADES_KEPT = 200;

/** Deterministic PRNG so `--seed` reproduces the same sequence of market shocks. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stateFilePath(stateDir, networkId) {
  return path.join(stateDir, `paper-${networkId}.json`);
}

function createState(scenario) {
  const now = new Date().toISOString();
  return {
    version: STATE_VERSION,
    network: scenario.networkId,
    scenarioName: scenario.name,
    tokenX: scenario.tokenX,
    tokenY: scenario.tokenY,
    createdAt: now,
    updatedAt: now,
    round: 0,
    baseBalance: 0n,
    nativeBalance: scenario.paperNative,
    totalGasSpent: 0n,
    totalProfitBase: 0n,
    trades: [],
    pools: scenario.pools.map((p) => ({ ...p })),
  };
}

function serializeState(state) {
  return {
    version: state.version,
    network: state.network,
    scenarioName: state.scenarioName,
    tokenX: state.tokenX,
    tokenY: state.tokenY,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    round: state.round,
    baseBalance: state.baseBalance.toString(),
    nativeBalance: state.nativeBalance.toString(),
    totalGasSpent: state.totalGasSpent.toString(),
    totalProfitBase: state.totalProfitBase.toString(),
    trades: state.trades,
    pools: state.pools.map((p) => ({
      name: p.name,
      feeBps: p.feeBps,
      reserveX: p.reserveX.toString(),
      reserveY: p.reserveY.toString(),
    })),
  };
}

function deserializeState(json) {
  return {
    ...json,
    baseBalance: BigInt(json.baseBalance),
    nativeBalance: BigInt(json.nativeBalance),
    totalGasSpent: BigInt(json.totalGasSpent),
    totalProfitBase: BigInt(json.totalProfitBase),
    pools: json.pools.map((p) => ({
      name: p.name,
      feeBps: Number(p.feeBps),
      reserveX: BigInt(p.reserveX),
      reserveY: BigInt(p.reserveY),
    })),
  };
}

function scenarioMatchesState(state, scenario) {
  if (state.version !== STATE_VERSION) return false;
  if (state.network !== scenario.networkId || state.scenarioName !== scenario.name) return false;
  if (state.tokenX.symbol !== scenario.tokenX.symbol || state.tokenY.symbol !== scenario.tokenY.symbol) return false;
  if (state.pools.length !== scenario.pools.length) return false;
  return scenario.pools.every(
    (p, i) => state.pools[i].name === p.name && state.pools[i].feeBps === p.feeBps
  );
}

/** Loads the saved paper state, or starts a new one when missing / reset / scenario changed. */
function loadOrCreateState({ scenario, stateDir, reset = false }) {
  const dir = stateDir || path.join(__dirname, '..', 'state');
  const file = stateFilePath(dir, scenario.networkId);

  if (!reset && fs.existsSync(file)) {
    try {
      const saved = deserializeState(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (scenarioMatchesState(saved, scenario)) return { state: saved, file, reset: false, reason: 'resumed' };
      return { state: createState(scenario), file, reset: true, reason: 'scenario changed' };
    } catch (err) {
      return { state: createState(scenario), file, reset: true, reason: 'state file unreadable' };
    }
  }
  return { state: createState(scenario), file, reset: true, reason: reset ? 'reset requested' : 'new paper account' };
}

function saveState(file, state) {
  state.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(serializeState(state), null, 2));
}

/** Randomly perturbs one pool's quote reserve, moving its price by +/- shockBps basis points. */
function applyRandomShock(pools, shockBps, rng) {
  if (shockBps <= 0) return { pools, shock: null };
  const index = Math.floor(rng() * pools.length);
  const pool = pools[index];
  let deltaBps = Math.round((rng() * 2 - 1) * shockBps);
  if (deltaBps === 0) deltaBps = 1;
  const factorBps = 10000 + deltaBps;
  if (factorBps <= 0) return { pools, shock: null };
  const reserveY = (pool.reserveY * BigInt(factorBps)) / 10000n;
  if (reserveY <= 0n) return { pools, shock: null };
  return {
    pools: pools.map((p, i) => (i === index ? { ...p, reserveY } : p)),
    shock: { pool: pool.name, deltaBps },
  };
}

/** Converts a plan's token amounts into USD figures and estimates gas in native currency. */
function evaluatePlanEconomics(plan, scenario) {
  const decX = scenario.tokenX.decimals;
  const gasPriceWei = parseUnits(scenario.gasPriceGwei.toFixed(9), 9);
  const gasWei = gasPriceWei * BigInt(Math.round(scenario.gasUnits));

  if (!plan) {
    const gasUsd = toFloat(gasWei, 18) * scenario.nativeUsd;
    return {
      grossUsd: 0,
      premiumUsd: 0,
      netBeforeGasUsd: 0,
      gasWei,
      gasUsd,
      netUsd: -gasUsd,
    };
  }

  const x = (v) => toFloat(v, decX);
  const grossUsd = x(plan.grossProfit) * scenario.priceXUsd;
  const premiumUsd = x(plan.premium) * scenario.priceXUsd;
  const netBeforeGasUsd = x(plan.netProfit) * scenario.priceXUsd;
  const gasUsd = toFloat(gasWei, 18) * scenario.nativeUsd;
  return {
    grossUsd,
    premiumUsd,
    netBeforeGasUsd,
    gasWei,
    gasUsd,
    netUsd: netBeforeGasUsd - gasUsd,
  };
}

function _printPools(pools, scenario, log = console.log) {
  const nameWidth = Math.max(12, ...pools.map((p) => p.name.length + 2));
  for (const pool of pools) {
    const rx = fmtAmount(pool.reserveX, scenario.tokenX.decimals, { maxFrac: 2 });
    const ry = fmtAmount(pool.reserveY, scenario.tokenY.decimals, { maxFrac: 2 });
    const price = fmtPrice(poolPrice(pool, scenario.tokenX.decimals, scenario.tokenY.decimals));
    log(
      `  ${pad(pool.name, nameWidth)} ${pad(`${rx} ${scenario.tokenX.symbol} / ${ry} ${scenario.tokenY.symbol}`, 44)} ` +
        `price ${pad(`${price} ${scenario.tokenY.symbol}`, 16)} fee ${(pool.feeBps / 100).toFixed(2)}%`
    );
  }
}

/**
 * Runs paper trading rounds.
 *
 * @returns {{ state: object, rounds: Array, summary: object }}
 */
function runSimulation(options = {}) {
  const {
    networkName,
    scenarioFile,
    rounds = 1,
    random = false,
    shockBps = 200,
    seed,
    reset = false,
    stateDir,
    quiet = false,
  } = options;

  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10000) {
    throw new Error('rounds must be an integer between 1 and 10000');
  }
  if (!Number.isInteger(shockBps) || shockBps < 0 || shockBps > 9000) {
    throw new Error('shockBps must be an integer between 0 and 9000');
  }

  const scenario = loadScenario(networkName, scenarioFile);
  const network = getNetwork(scenario.networkId);
  const { state, file, reset: wasReset, reason } = loadOrCreateState({ scenario, stateDir, reset });

  const actualSeed = seed === undefined || seed === null ? crypto.randomInt(0, 2 ** 31 - 1) : Number(seed) >>> 0;
  const rng = mulberry32(actualSeed);

  const log = quiet ? () => {} : (...args) => console.log(...args);

  log('');
  log(c.bold(c.magenta('  PAPER MODE (not a real network) - simulated market, simulated money, nothing is broadcast')));
  if (!quiet) rule();
  log(`  Network   : ${network.label} (simulated)   Scenario: ${scenario.name}${scenario.fromFile ? ' (file)' : ''}`);
  log(`  Pair      : ${scenario.tokenX.symbol}/${scenario.tokenY.symbol}   Flash lender: Aave V3 (premium ${(scenario.premiumBps / 100).toFixed(2)}%)`);
  log(`  Account   : ${wasReset ? `new (${reason})` : `resumed (${state.round} previous rounds, ${state.trades.length} trades)`}`);
  if (random) log(`  Shocks    : on, up to +/-${(shockBps / 100).toFixed(2)}% per round, seed ${actualSeed}`);
  log(`  State file: ${file}`);
  log('');
  log(c.bold('  Current simulated pools'));
  _printPools(state.pools, scenario, log);

  const roundReports = [];

  for (let i = 0; i < rounds; i += 1) {
    let shock = null;
    if (random) {
      const shocked = applyRandomShock(state.pools, shockBps, rng);
      state.pools = shocked.pools;
      shock = shocked.shock;
    }

    const roundNumber = state.round + 1;
    const { plan } = findBestPlan({
      pools: state.pools,
      direction: 'X',
      premiumBps: scenario.premiumBps,
      maxAmount: scenario.maxFlash,
    });
    const econ = evaluatePlanEconomics(plan, scenario);
    const gasPriceWei = parseUnits(scenario.gasPriceGwei.toFixed(9), 9);

    log('');
    let roundTitle = `  Round ${roundNumber}`;
    if (shock) {
      const sign = shock.deltaBps >= 0 ? '+' : '';
      roundTitle += `   [shock: ${shock.pool} price ${sign}${(shock.deltaBps / 100).toFixed(2)}%]`;
    }
    log(c.bold(roundTitle));

    const report = {
      round: roundNumber,
      shock,
      plan: null,
      economics: econ,
      traded: false,
      reason: null,
    };

    const tradeable = Boolean(plan && plan.profitable && econ.netUsd > 0);

    if (plan) {
      const leg1 = plan.leg1;
      const leg2 = plan.leg2;
      const symX = scenario.tokenX.symbol;
      const symY = scenario.tokenY.symbol;
      const decX = scenario.tokenX.decimals;
      const decY = scenario.tokenY.decimals;
      log(`  Flash loan : ${fmtAmount(plan.amountIn, decX)} ${symX} (premium ${fmtAmount(plan.premium, decX, { maxFrac: 6 })} ${symX})`);
      log(`  Leg 1      : swap ${fmtAmount(plan.amountIn, decX)} ${symX} -> ${fmtAmount(plan.out1, decY, { maxFrac: 2 })} ${symY} on ${leg1.pool.name}`);
      log(`  Leg 2      : swap ${fmtAmount(plan.out1, decY, { maxFrac: 2 })} ${symY} -> ${fmtAmount(plan.out2, decX, { maxFrac: 6 })} ${symX} on ${leg2.pool.name}`);
      log(`  Gross P&L  : ${c.green(fmtUsd(econ.grossUsd))} before flash premium and gas`);
      log(`  Flash fee  : ${fmtUsd(-econ.premiumUsd)}   Gas est.: ${scenario.gasUnits.toLocaleString('en-US')} gas @ ${scenario.gasPriceGwei} gwei = ${fmtAmount(econ.gasWei, 18, { maxFrac: 6 })} ${network.nativeSymbol} (${fmtUsd(-econ.gasUsd)})`);
      log(`  Net P&L    : ${econ.netUsd > 0 ? c.green('+' + fmtUsd(econ.netUsd)) : c.red(fmtUsd(econ.netUsd))} after gas`);
      report.plan = {
        borrow: plan.amountIn.toString(),
        route: `${leg1.pool.name} -> ${leg2.pool.name}`,
        leg1Pool: leg1.pool.name,
        leg2Pool: leg2.pool.name,
        leg1TokenIn: leg1.tokenIn,
        amountOut1: plan.out1.toString(),
        amountOut2: plan.out2.toString(),
        premium: plan.premium.toString(),
        netProfit: plan.netProfit.toString(),
      };
    }

    if (tradeable) {
      const nextPools = applyPlanToPools(state.pools, plan);
      state.baseBalance += plan.netProfit;
      state.totalProfitBase += plan.netProfit;
      state.nativeBalance -= econ.gasWei;
      state.totalGasSpent += econ.gasWei;

      const trade = {
        round: roundNumber,
        at: new Date().toISOString(),
        asset: scenario.tokenX.symbol,
        borrow: plan.amountIn.toString(),
        route: `${plan.leg1.pool.name} -> ${plan.leg2.pool.name}`,
        out1: plan.out1.toString(),
        out2: plan.out2.toString(),
        premium: plan.premium.toString(),
        netProfit: plan.netProfit.toString(),
        gasNative: econ.gasWei.toString(),
        netUsd: Number(econ.netUsd.toFixed(2)),
      };
      state.trades.push(trade);
      if (state.trades.length > MAX_TRADES_KEPT) state.trades = state.trades.slice(-MAX_TRADES_KEPT);
      state.pools = nextPools;

      report.traded = true;
      report.trade = trade;
      log(c.green(`  Result     : PAPER TRADE EXECUTED - profit ${fmtAmount(plan.netProfit, scenario.tokenX.decimals)} ${scenario.tokenX.symbol} (${fmtUsd(econ.netUsd)}), reserves updated`));
      log(c.dim('               (simulation only - no transaction was created or sent)'));
    } else if (!plan) {
      report.reason = 'no price difference between pools';
      log(c.yellow('  Result     : no trade - the pools are priced consistently (no two-pool arbitrage exists)'));
    } else {
      report.reason = 'opportunity smaller than flash premium + gas';
      log(c.yellow('  Result     : no trade - the gap exists but does not cover the flash premium and gas'));
    }

    state.round = roundNumber;
    roundReports.push(report);
  }

  saveState(file, state);

  // Paper account summary.
  const decX = scenario.tokenX.decimals;
  const gasUsd = toFloat(state.totalGasSpent, 18) * scenario.nativeUsd;
  const netWorthUsd =
    toFloat(state.baseBalance, decX) * scenario.priceXUsd +
    (toFloat(state.nativeBalance, 18) - toFloat(scenario.paperNative, 18)) * scenario.nativeUsd;

  log('');
  log(c.bold('  Paper account'));
  if (!quiet) rule();
  log(`  Realised trading P&L : ${fmtAmount(state.totalProfitBase, decX)} ${scenario.tokenX.symbol} (${fmtUsd(toFloat(state.totalProfitBase, decX) * scenario.priceXUsd)})`);
  log(`  Paper gas spent      : ${fmtAmount(state.totalGasSpent, 18, { maxFrac: 6 })} ${network.nativeSymbol} (${fmtUsd(gasUsd)})`);
  log(`  Paper balances       : ${fmtAmount(state.baseBalance, decX)} ${scenario.tokenX.symbol} + ${fmtAmount(state.nativeBalance, 18, { maxFrac: 6 })} ${network.nativeSymbol}`);
  log(`  Net paper result     : ${netWorthUsd >= 0 ? c.green(fmtUsd(netWorthUsd)) : c.red(fmtUsd(netWorthUsd))}`);
  log(`  Total rounds / trades: ${state.round} / ${state.trades.length}`);
  log(c.dim(`  Saved to ${file}`));
  log('');

  return { state, rounds: roundReports, summary: { netWorthUsd, trades: state.trades.length, rounds: state.round }, scenario };
}

module.exports = {
  STATE_VERSION,
  mulberry32,
  createState,
  serializeState,
  deserializeState,
  loadOrCreateState,
  applyRandomShock,
  evaluatePlanEconomics,
  runSimulation,
};
