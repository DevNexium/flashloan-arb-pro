'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  STATE_VERSION,
  mulberry32,
  createState,
  serializeState,
  deserializeState,
  applyRandomShock,
  evaluatePlanEconomics,
  runSimulation,
} = require('../src/simulator');
const { loadScenario } = require('../src/scenarios');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flashloan-arb-test-'));
}

function captureLogs(fn) {
  const original = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const result = fn();
    return { result, output: lines.join('\n') };
  } finally {
    console.log = original;
  }
}

test('paper mode: first round trades the built-in dislocation and persists the account', () => {
  const dir = tempDir();
  const { result, output } = captureLogs(() => runSimulation({ networkName: 'ethereum', stateDir: dir }));

  assert.match(output, /PAPER MODE \(not a real network\)/);
  assert.match(output, /PAPER TRADE EXECUTED/);
  assert.equal(result.rounds.length, 1);
  assert.equal(result.rounds[0].traded, true);

  const state = result.state;
  assert.equal(state.round, 1);
  assert.equal(state.trades.length, 1);
  assert.ok(state.baseBalance > 0n);
  assert.equal(state.totalProfitBase, state.baseBalance);
  assert.equal(state.totalProfitBase.toString(), state.trades[0].netProfit);
  // paper gas is deducted in native currency: 450,000 gas * 2 gwei
  assert.equal(state.totalGasSpent, 900_000_000_000_000n);
  assert.equal(state.nativeBalance, 10n * 10n ** 18n - state.totalGasSpent);
  assert.ok(result.summary.netWorthUsd > 0);

  // The state file is written and can be resumed.
  const file = path.join(dir, 'paper-ethereum.json');
  assert.ok(fs.existsSync(file));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, STATE_VERSION);
  assert.equal(saved.round, 1);
  assert.equal(saved.trades.length, 1);
  assert.equal(typeof saved.baseBalance, 'string');
  assert.equal(saved.pools.length, 2);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('quiet mode (used by --json) prints nothing to stdout', () => {
  const dir = tempDir();
  const { result, output } = captureLogs(() => runSimulation({ networkName: 'ethereum', stateDir: dir, quiet: true }));
  assert.equal(output, '', 'quiet run must not print banners, tables or rules');
  assert.equal(result.state.trades.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('paper mode: second round resumes and finds no trade after prices converge; --reset starts over', () => {
  const dir = tempDir();
  const first = runSimulation({ networkName: 'ethereum', stateDir: dir, quiet: true });
  const profit = first.state.baseBalance;

  const second = runSimulation({ networkName: 'ethereum', stateDir: dir, quiet: true });
  assert.equal(second.state.round, 2);
  assert.equal(second.state.trades.length, 1, 'no new trade on the converged pools');
  assert.equal(second.state.baseBalance, profit);
  assert.equal(second.rounds[0].traded, false);
  assert.equal(second.rounds[0].reason, 'no price difference between pools');
  assert.equal(second.rounds[0].plan, null);

  const reset = runSimulation({ networkName: 'ethereum', stateDir: dir, quiet: true, reset: true });
  assert.equal(reset.state.round, 1);
  assert.equal(reset.state.trades.length, 1);
  assert.equal(reset.state.baseBalance, profit, 'same deterministic scenario yields the same profit');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('paper mode: --random --seed is reproducible and every executed trade is net positive', () => {
  const dirA = tempDir();
  const dirB = tempDir();

  const runA = runSimulation({ networkName: 'ethereum', stateDir: dirA, rounds: 10, random: true, seed: 42, quiet: true });
  const runB = runSimulation({ networkName: 'ethereum', stateDir: dirB, rounds: 10, random: true, seed: 42, quiet: true });

  assert.equal(runA.state.round, 10);
  assert.equal(runA.state.trades.length, runB.state.trades.length);
  assert.ok(runA.state.trades.length >= 1, 'at least one of ten rounds should offer an opportunity');
  // Trades carry a wall-clock `at` timestamp; everything else must be identical for the same seed.
  const stripAt = (trades) => trades.map(({ at, ...rest }) => rest);
  assert.deepEqual(stripAt(runA.state.trades), stripAt(runB.state.trades), 'same seed -> identical paper trades');
  assert.deepEqual(
    runA.rounds.map((r) => r.shock),
    runB.rounds.map((r) => r.shock)
  );

  for (const t of runA.state.trades) {
    assert.ok(BigInt(t.netProfit) > 0n);
    assert.ok(t.netUsd > 0);
    assert.ok(BigInt(t.borrow) > 0n);
    assert.ok(BigInt(t.premium) > 0n);
  }
  assert.equal(
    runA.state.trades.reduce((sum, t) => sum + BigInt(t.netProfit), 0n),
    runA.state.totalProfitBase
  );
  // Native balance equals starting bankroll minus all paper gas.
  assert.equal(runA.state.nativeBalance, 10n * 10n ** 18n - runA.state.totalGasSpent);
  assert.equal(runA.state.totalGasSpent, BigInt(runA.state.trades.length) * 900_000_000_000_000n);

  // A different seed produces a different sequence.
  const dirC = tempDir();
  const runC = runSimulation({ networkName: 'ethereum', stateDir: dirC, rounds: 10, random: true, seed: 43, quiet: true });
  assert.notDeepEqual(runC.rounds.map((r) => r.shock), runA.rounds.map((r) => r.shock));

  for (const d of [dirA, dirB, dirC]) fs.rmSync(d, { recursive: true, force: true });
});

test('applyRandomShock moves exactly one pool reserve within the configured bound', () => {
  const pools = [
    { name: 'A', feeBps: 30, reserveX: 1000n * 10n ** 18n, reserveY: 3_000_000n * 10n ** 6n },
    { name: 'B', feeBps: 30, reserveX: 1000n * 10n ** 18n, reserveY: 3_000_000n * 10n ** 6n },
  ];
  const rng = mulberry32(7);
  for (let i = 0; i < 50; i += 1) {
    const { pools: next, shock } = applyRandomShock(pools, 200, rng);
    assert.ok(shock);
    assert.ok(shock.deltaBps !== 0 && Math.abs(shock.deltaBps) <= 200);
    const changed = next.filter((p, idx) => p.reserveY !== pools[idx].reserveY || p.reserveX !== pools[idx].reserveX);
    assert.equal(changed.length, 1);
    const index = next.findIndex((p) => p.name === shock.pool);
    assert.equal(next[index].reserveX, pools[index].reserveX);
    assert.equal(next[index].reserveY, (pools[index].reserveY * BigInt(10000 + shock.deltaBps)) / 10000n);
    // Original pool objects are never mutated.
    assert.equal(pools[0].reserveY, 3_000_000n * 10n ** 6n);
  }
  const off = applyRandomShock(pools, 0, rng);
  assert.equal(off.shock, null);
  assert.equal(off.pools, pools);
});

test('evaluatePlanEconomics converts token amounts and gas into USD', () => {
  const scenario = loadScenario('ethereum');
  const gasWei = 900_000_000_000_000n; // 450,000 * 2 gwei

  const econ = evaluatePlanEconomics(
    {
      grossProfit: 10n ** 18n, // 1 WETH gross
      premium: 5n * 10n ** 14n, // 0.0005 WETH
      netProfit: 10n ** 18n - 5n * 10n ** 14n,
    },
    scenario
  );
  assert.ok(Math.abs(econ.grossUsd - 3000) < 1e-6);
  assert.ok(Math.abs(econ.premiumUsd - 1.5) < 1e-9);
  assert.ok(Math.abs(econ.netBeforeGasUsd - 2998.5) < 1e-6);
  assert.equal(econ.gasWei, gasWei);
  assert.ok(Math.abs(econ.gasUsd - 2.7) < 1e-9);
  assert.ok(Math.abs(econ.netUsd - 2995.8) < 1e-6);

  const none = evaluatePlanEconomics(null, scenario);
  assert.equal(none.grossUsd, 0);
  assert.equal(none.netUsd, -none.gasUsd);
});

test('state serialisation round-trips BigInt values', () => {
  const scenario = loadScenario('bsc');
  const state = createState(scenario);
  state.round = 3;
  state.baseBalance = 12345678901234567890n;
  state.nativeBalance = 9n * 10n ** 18n;
  state.trades.push({ round: 1, netProfit: '1', note: 'x' });

  const json = JSON.stringify(serializeState(state));
  const restored = deserializeState(JSON.parse(json));
  assert.equal(restored.round, 3);
  assert.equal(restored.baseBalance, state.baseBalance);
  assert.equal(restored.nativeBalance, state.nativeBalance);
  assert.equal(restored.totalProfitBase, 0n);
  assert.deepEqual(restored.pools, state.pools);
  assert.deepEqual(restored.trades, state.trades);

  // The serialised form contains only JSON-safe types.
  const raw = JSON.parse(json);
  assert.equal(typeof raw.pools[0].reserveX, 'string');
  assert.equal(typeof raw.baseBalance, 'string');
});

test('custom scenario files: aligned pools produce no trades; invalid scenarios are rejected', () => {
  const dir = tempDir();
  const alignedFile = path.join(dir, 'aligned.json');
  fs.writeFileSync(
    alignedFile,
    JSON.stringify({
      name: 'aligned-test',
      tokenX: 'WETH',
      tokenY: 'USDC',
      pools: [
        { name: 'Pool One', feeBps: 30, reserveX: '1000', reserveY: '3000000' },
        { name: 'Pool Two', feeBps: 30, reserveX: '500', reserveY: '1500000' },
      ],
    })
  );
  const res = runSimulation({ networkName: 'ethereum', scenarioFile: alignedFile, stateDir: dir, quiet: true });
  assert.equal(res.state.trades.length, 0);
  assert.equal(res.state.baseBalance, 0n);
  assert.equal(res.rounds[0].traded, false);
  assert.equal(res.rounds[0].reason, 'no price difference between pools');

  // Changing the scenario resets the saved state.
  const otherFile = path.join(dir, 'other.json');
  fs.writeFileSync(
    otherFile,
    JSON.stringify({
      name: 'wide-test',
      pools: [
        { name: 'Pool One', feeBps: 30, reserveX: '1000', reserveY: '3000000' },
        { name: 'Pool Two', feeBps: 30, reserveX: '1000', reserveY: '3600000' },
      ],
    })
  );
  const res2 = runSimulation({ networkName: 'ethereum', scenarioFile: otherFile, stateDir: dir, quiet: true });
  assert.equal(res2.scenario.name, 'wide-test');
  assert.equal(res2.state.round, 1, 'new scenario starts a fresh paper account');
  assert.ok(res2.state.trades.length === 1 && res2.state.baseBalance > 0n);

  // Scenario that exists but cannot cover gas: gap is tiny and gas price is huge.
  const tinyFile = path.join(dir, 'tiny.json');
  fs.writeFileSync(
    tinyFile,
    JSON.stringify({
      name: 'tiny-test',
      gasPriceGwei: 5000,
      pools: [
        { name: 'Pool One', feeBps: 30, reserveX: '1000', reserveY: '3000000' },
        { name: 'Pool Two', feeBps: 30, reserveX: '1000', reserveY: '3005000' },
      ],
    })
  );
  const res3 = runSimulation({ networkName: 'ethereum', scenarioFile: tinyFile, stateDir: dir, quiet: true });
  assert.equal(res3.state.trades.length, 0);
  assert.equal(res3.rounds[0].traded, false);
  if (res3.rounds[0].plan) assert.equal(res3.rounds[0].reason, 'opportunity smaller than flash premium + gas');

  // Missing file, unknown token and malformed pools all throw clear errors.
  assert.throws(() => runSimulation({ networkName: 'ethereum', scenarioFile: path.join(dir, 'nope.json'), stateDir: dir, quiet: true }), /Cannot read scenario file/);
  const badTokenFile = path.join(dir, 'bad-token.json');
  fs.writeFileSync(badTokenFile, JSON.stringify({ tokenX: 'NOPE' }));
  assert.throws(() => runSimulation({ networkName: 'ethereum', scenarioFile: badTokenFile, stateDir: dir, quiet: true }), /not configured/);
  const badPoolsFile = path.join(dir, 'bad-pools.json');
  fs.writeFileSync(badPoolsFile, JSON.stringify({ name: 'bad', pools: [{ name: 'only', feeBps: 30, reserveX: '1', reserveY: '1' }] }));
  assert.throws(() => runSimulation({ networkName: 'ethereum', scenarioFile: badPoolsFile, stateDir: dir, quiet: true }), /at least two pools/);
  assert.throws(() => runSimulation({ networkName: 'ethereum', stateDir: dir, rounds: 0, quiet: true }), /rounds/);
  assert.throws(() => runSimulation({ networkName: 'nowhere', stateDir: dir, quiet: true }), /Unknown network/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('every built-in network scenario produces a profitable first paper trade', () => {
  for (const networkName of ['ethereum', 'bsc', 'polygon', 'arbitrum']) {
    const dir = tempDir();
    const res = runSimulation({ networkName, stateDir: dir, quiet: true });
    assert.equal(res.rounds[0].traded, true, `${networkName}: first round should trade`);
    assert.ok(res.state.baseBalance > 0n, `${networkName}: profit must be positive`);
    assert.ok(res.state.trades[0].netUsd > 0, `${networkName}: USD net result must be positive`);
    assert.equal(res.state.nativeBalance, res.scenario.paperNative - res.state.totalGasSpent);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
