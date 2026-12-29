'use strict';

/**
 * Unit tests for app/testnet.js: the Sepolia state file, P&L accounting derived from on-chain receipts and the
 * history formatting used by the UI table. Pure Node, no network.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getNetwork } = require('../src/config');
const { fmtAmount } = require('../src/format');
const testnet = require('../app/testnet');

const SEPOLIA = getNetwork('sepolia');
const ADDR = '0x7A3f9C2b1D4e5F60718293a4B5c6D7e8F9012345';
const CONTRACT = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const TX1 = `0x${'1'.repeat(64)}`;
const TX2 = `0x${'2'.repeat(64)}`;
const TX3 = `0x${'3'.repeat(64)}`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flashloan-arb-testnet-test-'));
}

// ---------------------------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------------------------

test('state file: missing and corrupt files fall back to a clean state', () => {
  const dir = tempDir();
  const missing = testnet.loadState(dir);
  assert.equal(missing.existed, false);
  assert.equal(missing.file, path.join(dir, 'testnet-sepolia.json'));
  assert.equal(missing.state.contractAddress, null);
  assert.deepEqual(missing.state.history, []);
  assert.equal(missing.state.version, testnet.STATE_VERSION);

  fs.writeFileSync(missing.file, '{not json', 'utf8');
  const corrupt = testnet.loadState(dir);
  assert.equal(corrupt.existed, true);
  assert.equal(corrupt.state.contractAddress, null);
  assert.deepEqual(corrupt.state.history, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('state file: saves atomically and filters invalid entries on load', () => {
  const dir = tempDir();
  const saved = testnet.saveState(dir, {
    contractAddress: CONTRACT,
    history: [
      { id: 'a', type: 'deploy', status: 'success' },
      { id: 'b', type: 'execute', status: 'pending' },
    ],
  });
  assert.equal(saved.version, testnet.STATE_VERSION);
  assert.match(saved.updatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(fs.existsSync(path.join(dir, 'testnet-sepolia.json')));
  assert.equal(fs.existsSync(path.join(dir, 'testnet-sepolia.json.tmp')), false);

  const loaded = testnet.loadState(dir);
  assert.equal(loaded.existed, true);
  assert.equal(loaded.state.contractAddress, CONTRACT);
  assert.deepEqual(
    loaded.state.history.map((h) => h.id),
    ['a', 'b']
  );

  // Hand-edited / corrupted values are ignored instead of crashing the UI.
  fs.writeFileSync(
    loaded.file,
    JSON.stringify({
      contractAddress: 'not-an-address',
      history: [null, 42, { id: 'x' }, { id: 'ok', type: 'wrap' }, { id: 7, type: 'deploy' }],
    }),
    'utf8'
  );
  const filtered = testnet.loadState(dir);
  assert.equal(filtered.state.contractAddress, null);
  assert.deepEqual(
    filtered.state.history.map((h) => h.id),
    ['ok']
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('per-network state files: live networks use live-<id>.json, Sepolia keeps testnet-sepolia.json', () => {
  const dir = tempDir();
  try {
    // Defaults stay on Sepolia for backward compatibility.
    assert.equal(testnet.stateFile(dir), path.join(dir, 'testnet-sepolia.json'));
    assert.equal(testnet.testnetNetwork().id, 'sepolia');
    assert.equal(testnet.stateFile(dir, 'sepolia'), path.join(dir, 'testnet-sepolia.json'));
    assert.equal(testnet.stateFile(dir, 'base'), path.join(dir, 'live-base.json'));
    assert.equal(testnet.stateFile(dir, 'ethereum'), path.join(dir, 'live-ethereum.json'));
    assert.equal(testnet.stateFile(dir, 'arbitrum'), path.join(dir, 'live-arbitrum.json'));
    assert.equal(testnet.testnetNetwork('base').chainId, 8453);
    assert.throws(() => testnet.stateFile(dir, 'unknown-chain'), /Unknown network/);

    // Each network's state is stored and loaded independently.
    testnet.saveState(dir, { contractAddress: CONTRACT, history: [{ id: 'base-deploy', type: 'deploy', status: 'success' }] }, 'base');
    testnet.saveState(dir, { contractAddress: null, history: [{ id: 'eth-deploy', type: 'deploy', status: 'success' }] }, 'ethereum');
    testnet.saveState(dir, { contractAddress: null, history: [{ id: 'sepolia-mint', type: 'faucet', status: 'success' }] });
    testnet.saveState(dir, { contractAddress: null, history: [] }, 'arbitrum');

    assert.ok(fs.existsSync(path.join(dir, 'live-base.json')));
    assert.ok(fs.existsSync(path.join(dir, 'live-ethereum.json')));
    assert.ok(fs.existsSync(path.join(dir, 'live-arbitrum.json')));
    assert.ok(fs.existsSync(path.join(dir, 'testnet-sepolia.json')));

    const base = testnet.loadState(dir, 'base');
    assert.equal(base.file, path.join(dir, 'live-base.json'));
    assert.equal(base.existed, true);
    assert.equal(base.state.contractAddress, CONTRACT);
    assert.deepEqual(base.state.history.map((h) => h.id), ['base-deploy']);

    const eth = testnet.loadState(dir, 'ethereum');
    assert.equal(eth.state.contractAddress, null);
    assert.deepEqual(eth.state.history.map((h) => h.id), ['eth-deploy']);

    const sepolia = testnet.loadState(dir, 'sepolia');
    assert.deepEqual(sepolia.state.history.map((h) => h.id), ['sepolia-mint']);

    // A network with no history for another network's entries never sees them.
    const arb = testnet.loadState(dir, 'arbitrum');
    assert.equal(arb.existed, true);
    assert.deepEqual(arb.state.history, []);

    // Saving Base again never touches the Sepolia file.
    testnet.saveState(dir, { contractAddress: CONTRACT, history: [] }, 'base');
    assert.deepEqual(testnet.loadState(dir, 'sepolia').state.history.map((h) => h.id), ['sepolia-mint']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formatHistoryEntry uses the selected network explorer and P&L is computed per network', () => {
  const BASE = getNetwork('base');
  const base = { account: ADDR, network: 'base', at: '2026-01-02T12:34:56.000Z' };
  const deploy = testnet.formatHistoryEntry(BASE, { ...base, id: 'd', type: 'deploy', status: 'success', txHash: TX1, contractAddress: CONTRACT, feeRaw: fee(21) });
  assert.equal(deploy.explorerUrl, `${BASE.explorerTx}${TX1}`);
  assert.match(deploy.explorerUrl, /^https:\/\/basescan\.org\/tx\/0x/);

  const exec = testnet.formatHistoryEntry(BASE, {
    ...base,
    id: 'a',
    type: 'execute',
    status: 'success',
    txHash: TX2,
    pair: 'WETH/USDC',
    asset: 'USDC',
    assetDecimals: 6,
    amountHuman: '1000',
    route: { first: 'Uniswap V2', second: 'SushiSwap' },
    direction: 'Y',
    profitRaw: '2500000',
    feeRaw: fee(42),
  });
  assert.equal(exec.profitHuman, '2.5');
  assert.equal(exec.explorerUrl, `${BASE.explorerTx}${TX2}`);

  // P&L helpers accept a live network object and report its native gas symbol.
  const pnl = testnet.computePnl(BASE, [{ id: 'a', type: 'execute', status: 'success', asset: 'USDC', assetDecimals: 6, profitRaw: '2500000', feeRaw: fee(42) }]);
  assert.equal(pnl.primary.symbol, 'USDC');
  assert.equal(pnl.primary.totalHuman, '2.5');
  assert.equal(pnl.gasSpent.symbol, BASE.nativeSymbol);
});

test('newId produces unique ids with the requested prefix', () => {
  const ids = new Set(Array.from({ length: 50 }, () => testnet.newId('arb')));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.match(id, /^arb-[a-z0-9]+-[a-z0-9]+$/);
});

// ---------------------------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------------------------

test('fmtSigned marks sign, truncates and shows dust instead of zero', () => {
  assert.equal(testnet.fmtSigned(0n, 18, 8), '0');
  assert.equal(testnet.fmtSigned(1234567890123456789n, 18, 8), '1.23456789');
  assert.equal(testnet.fmtSigned(-1500000000000000000n, 18, 8), '-1.5');
  assert.equal(testnet.fmtSigned(1234n, 18, 8), '<0.00000001');
  assert.equal(testnet.fmtSigned(-1234n, 18, 8), '>-0.00000001');
  assert.equal(testnet.fmtSigned('999999999999999999', 18, 8), '0.99999999');
  // 6-decimal token (USDC): 641.12 and a 9-decimal display
  assert.equal(testnet.fmtSigned(641_120_000n, 6, 8), '641.12');
  assert.equal(testnet.fmtSigned(1n, 6, 8), '0.000001');
  assert.equal(testnet.fmtSigned(13_043_870n, 6, 8), '13.04387');
  assert.equal(testnet.fmtSigned(1n, 6, 9), '0.000001');
  assert.equal(testnet.fmtSigned(-1n, 12, 8), '>-0.00000001');
});

test('shortAddress keeps short strings and abbreviates long ones', () => {
  assert.equal(testnet.shortAddress('0x1234'), '0x1234');
  assert.equal(testnet.shortAddress(ADDR), '0x7A3f\u20262345');
  assert.equal(testnet.shortAddress(ADDR, 8, 6), '0x7A3f9C\u2026012345');
  assert.equal(testnet.shortAddress(null), '');
});

// ---------------------------------------------------------------------------------------------
// P&L accounting
// ---------------------------------------------------------------------------------------------

function fee(n) {
  return (BigInt(n) * 1_000_000_000_000n).toString(); // n * 0.000001 ETH in wei
}

function sampleHistory() {
  return [
    { id: 'd', type: 'deploy', status: 'success', at: '2026-01-01T10:00:00.000Z', feeRaw: fee(21),txHash: TX1, contractAddress: CONTRACT },
    { id: 'f', type: 'faucet', status: 'success', at: '2026-01-01T10:01:00.000Z', feeRaw: fee(22), symbol: 'USDC', amountHuman: '1000' },
    { id: 'a1', type: 'execute', status: 'success', at: '2026-01-01T10:02:00.000Z', feeRaw: fee(42), asset: 'USDC', assetDecimals: 6, profitRaw: '5000000', pair: 'WETH/USDC' },
    { id: 'r', type: 'execute', status: 'reverted', at: '2026-01-01T10:03:00.000Z', feeRaw: fee(30), asset: 'USDC', assetDecimals: 6, pair: 'WETH/USDC' },
    { id: 'p', type: 'execute', status: 'pending', at: '2026-01-01T10:04:00.000Z', asset: 'USDC', assetDecimals: 6, pair: 'WETH/USDC' },
    { id: 'a2', type: 'execute', status: 'success', at: '2026-01-01T10:05:00.000Z', feeRaw: fee(42), asset: 'USDC', assetDecimals: 6, profitRaw: '2500000', pair: 'USDC/DAI' },
    { id: 'w', type: 'execute', status: 'success', at: '2026-01-01T10:06:00.000Z', feeRaw: fee(50), asset: 'WETH', assetDecimals: 18, profitRaw: '1000000000000000', pair: 'WETH/USDC' },
    { id: 'x', type: 'execute', status: 'failed', at: '2026-01-01T10:07:00.000Z', asset: 'USDC', assetDecimals: 6 },
  ];
}

test('computePnl derives realised profit, gas spend and the cumulative series from receipts only', () => {
  const history = sampleHistory();
  const pnl = testnet.computePnl(SEPOLIA, history);

  assert.equal(pnl.tradeCount, 4); // 3 successful + 1 reverted; pending and failed are not trades
  assert.equal(pnl.successCount, 3);
  assert.equal(pnl.winCount, 3);
  assert.equal(pnl.revertedCount, 1);
  assert.equal(pnl.lossCount, 1);
  assert.equal(pnl.pendingCount, 1);
  assert.equal(pnl.historyCount, history.length);

  // Gas includes every confirmed tx (deploy, faucet, trades incl. reverted) with a receipt fee.
  const expectedGas = BigInt(fee(21)) + BigInt(fee(22)) + BigInt(fee(42)) + BigInt(fee(30)) + BigInt(fee(42)) + BigInt(fee(50));
  assert.equal(pnl.gasSpent.raw, expectedGas.toString());
  assert.equal(pnl.gasSpent.human, fmtAmount(expectedGas, 18, { maxFrac: 8 }));
  assert.equal(pnl.gasSpent.symbol, 'ETH');

  // Profit per asset from successful ArbExecuted events only.
  assert.deepEqual(pnl.byAsset, [
    { symbol: 'USDC', decimals: 6, raw: '7500000', human: '7.5', positive: true, count: 2 },
    { symbol: 'WETH', decimals: 18, raw: '1000000000000000', human: '0.001', positive: true, count: 1 },
  ]);

  // Primary asset = the one with the most confirmed executions (USDC, 2 trades).
  assert.equal(pnl.primary.symbol, 'USDC');
  assert.equal(pnl.primary.totalHuman, '7.5');
  assert.equal(pnl.primary.positive, true);
  assert.equal(pnl.primary.series.length, 3); // Start + the two confirmed USDC trades (reverted is skipped)
  assert.deepEqual(
    pnl.primary.series.map((p) => [p.n, p.pnlHuman, p.cumulativeHuman, p.cumulative]),
    [
      [0, '0', '0', 0],
      [1, '5', '5', 5],
      [2, '2.5', '7.5', 7.5],
    ]
  );
  assert.equal(pnl.primary.series[1].pair, 'WETH/USDC');
  assert.equal(pnl.primary.series[2].pair, 'USDC/DAI');
  assert.equal(pnl.primary.series[1].label, '#1');
  assert.equal(pnl.primary.series[0].label, 'Start');

  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(pnl))), JSON.stringify(pnl), 'pnl must be JSON-safe');
});

test('computePnl handles an empty history, zero-profit outcomes and malformed profit values', () => {
  const empty = testnet.computePnl(SEPOLIA, []);
  assert.equal(empty.tradeCount, 0);
  assert.equal(empty.primary, null);
  assert.deepEqual(empty.byAsset, []);
  assert.equal(empty.gasSpent.raw, '0');
  assert.equal(empty.gasSpent.human, '0');
  assert.equal(empty.historyCount, 0);

  const zero = testnet.computePnl(SEPOLIA, [
    { id: 'z', type: 'execute', status: 'success', asset: 'USDC', assetDecimals: 6, profitRaw: '0', feeRaw: fee(21) },
  ]);
  assert.equal(zero.tradeCount, 1);
  assert.equal(zero.winCount, 0);
  assert.equal(zero.byAsset[0].raw, '0');
  assert.equal(zero.byAsset[0].positive, false);
  assert.equal(zero.primary.symbol, 'USDC');
  assert.equal(zero.primary.totalHuman, '0');
  assert.equal(zero.primary.positive, false);
  assert.equal(zero.primary.series.length, 2);

  // ArbExecuted.profit is an unsigned on-chain value: a malformed / negative raw value is treated as 0, never trusted.
  const malformed = testnet.computePnl(SEPOLIA, [
    { id: 'n', type: 'execute', status: 'success', asset: 'USDC', assetDecimals: 6, profitRaw: '-500000' },
  ]);
  assert.equal(malformed.byAsset[0].raw, '0');
  assert.equal(malformed.byAsset[0].positive, false);
  assert.equal(malformed.winCount, 0);
  assert.equal(malformed.primary.totalHuman, '0');
});

test('computePnl picks the first-seen asset on a tie and tolerates junk entries', () => {
  const pnl = testnet.computePnl(SEPOLIA, [
    null,
    { id: '1', type: 'execute', status: 'success', asset: 'DAI', assetDecimals: 18, profitRaw: '1000000000000000000' },
    { id: '2', type: 'execute', status: 'success', asset: 'USDC', assetDecimals: 6, profitRaw: '1000000' },
  ]);
  assert.equal(pnl.primary.symbol, 'DAI');
  assert.equal(pnl.byAsset.length, 2);
});

// ---------------------------------------------------------------------------------------------
// History formatting
// ---------------------------------------------------------------------------------------------

test('formatHistoryEntry turns stored entries into plain display fields', () => {
  const base = { account: ADDR, network: 'sepolia', at: '2026-01-02T12:34:56.000Z' };

  const deploy = testnet.formatHistoryEntry(SEPOLIA, { ...base, id: 'd', type: 'deploy', status: 'success', txHash: TX1, contractAddress: CONTRACT, feeRaw: fee(21), gasUsed: '21000' });
  assert.equal(deploy.title, 'FlashLoanArbitrage deployed');
  assert.equal(deploy.subtitle, `Contract ${testnet.shortAddress(CONTRACT, 8, 6)}`);
  assert.equal(deploy.typeLabel, 'Deploy');
  assert.equal(deploy.statusLabel, 'Confirmed');
  assert.equal(deploy.explorerUrl, `${SEPOLIA.explorerTx}${TX1}`);
  assert.equal(deploy.feeHuman, fmtAmount(BigInt(fee(21)), 18, { maxFrac: 8 }));
  assert.equal(deploy.blockNumber, null);

  const exec = testnet.formatHistoryEntry(SEPOLIA, {
    ...base,
    id: 'a',
    type: 'execute',
    status: 'success',
    txHash: TX2,
    pair: 'WETH/USDC',
    asset: 'USDC',
    assetDecimals: 6,
    amountHuman: '26,087.74',
    route: { first: 'Uniswap V2', second: 'SushiSwap' },
    direction: 'Y',
    profitRaw: '641120000',
    feeRaw: fee(42),
  });
  assert.equal(exec.title, 'WETH/USDC flash-loan arbitrage');
  assert.equal(exec.subtitle, 'Borrow 26,087.74 USDC via Uniswap V2 \u2192 SushiSwap (borrow quote)');
  assert.equal(exec.profitHuman, '641.12');
  assert.equal(exec.profitPositive, true);
  assert.equal(exec.profitSymbol, 'USDC');

  const reverted = testnet.formatHistoryEntry(SEPOLIA, {
    ...base,
    id: 'r',
    type: 'execute',
    status: 'reverted',
    txHash: TX3,
    pair: 'WETH/USDC',
    asset: 'USDC',
    amountHuman: '100',
    route: { first: 'Uniswap V2', second: 'SushiSwap' },
    direction: 'X',
    error: 'Transaction reverted on-chain; only gas was spent.',
    feeRaw: fee(30),
  });
  assert.equal(reverted.statusLabel, 'Reverted');
  assert.equal(reverted.profitHuman, null);
  assert.match(reverted.subtitle, /reverted on-chain, only gas was spent/);
  assert.equal(reverted.feeHuman, fmtAmount(BigInt(fee(30)), 18, { maxFrac: 8 }));

  const pending = testnet.formatHistoryEntry(SEPOLIA, { ...base, id: 'p', type: 'execute', status: 'pending', txHash: TX1, pair: 'WETH/USDC', asset: 'USDC', amountHuman: '100' });
  assert.equal(pending.statusLabel, 'Pending');
  assert.equal(pending.feeHuman, null);
  assert.equal(pending.profitHuman, null);
  assert.equal(pending.explorerUrl, `${SEPOLIA.explorerTx}${TX1}`);

  const failed = testnet.formatHistoryEntry(SEPOLIA, { ...base, id: 'x', type: 'faucet', status: 'failed', error: 'Request rejected in MetaMask. Nothing was sent.', symbol: 'USDC', amountHuman: '1000' });
  assert.equal(failed.statusLabel, 'Not sent');
  assert.equal(failed.title, 'Mint 1000 USDC');
  assert.equal(failed.feeHuman, null);
  assert.equal(failed.explorerUrl, null);
  assert.match(failed.subtitle, /Request rejected in MetaMask/);

  const wrap = testnet.formatHistoryEntry(SEPOLIA, { ...base, id: 'w', type: 'wrap', status: 'success', symbol: 'WETH', amountHuman: '0.05' });
  assert.equal(wrap.title, 'Wrap 0.05 ETH \u2192 WETH');
  assert.equal(wrap.subtitle, 'WETH deposit');

  // A malformed transaction hash never produces an explorer link.
  const badHash = testnet.formatHistoryEntry(SEPOLIA, { ...base, id: 'b', type: 'faucet', status: 'success', txHash: '0x123', symbol: 'USDC', amountHuman: '1' });
  assert.equal(badHash.explorerUrl, null);
});

test('formatHistoryEntry distinguishes a mined-but-unverified deploy from an unsent failure', () => {
  const base = { account: ADDR, network: 'sepolia', at: '2026-01-02T12:34:56.000Z' };

  // Mined deployment whose on-chain verification failed: tx link, distinct label/title and error shown.
  const unverified = testnet.formatHistoryEntry(SEPOLIA, {
    ...base,
    id: 'd-verify',
    type: 'deploy',
    status: 'failed',
    txHash: TX1,
    contractAddress: CONTRACT,
    error: 'No contract code found at the deployed address.',
    feeRaw: fee(21),
  });
  assert.equal(unverified.status, 'failed');
  assert.equal(unverified.statusLabel, 'Verification failed');
  assert.equal(unverified.title, 'Contract deployment not verified');
  assert.match(unverified.subtitle, /No contract code found at the deployed address\./);
  assert.equal(unverified.error, 'No contract code found at the deployed address.');
  assert.equal(unverified.explorerUrl, `${SEPOLIA.explorerTx}${TX1}`);
  assert.equal(unverified.feeHuman, fmtAmount(BigInt(fee(21)), 18, { maxFrac: 8 }));

  // Never sent (e.g. rejected in MetaMask): no tx hash, no explorer link, "Not sent".
  const unsent = testnet.formatHistoryEntry(SEPOLIA, {
    ...base,
    id: 'd-unsent',
    type: 'deploy',
    status: 'failed',
    error: 'Request rejected in MetaMask. Nothing was sent.',
  });
  assert.equal(unsent.statusLabel, 'Not sent');
  assert.equal(unsent.title, 'FlashLoanArbitrage deployed');
  assert.equal(unsent.explorerUrl, null);
  assert.equal(unsent.feeHuman, null);
  assert.match(unsent.subtitle, /Request rejected in MetaMask/);

  // Verification-failed labelling is specific to deployments with a tx hash.
  const execFailed = testnet.formatHistoryEntry(SEPOLIA, {
    ...base,
    id: 'x-failed',
    type: 'execute',
    status: 'failed',
    txHash: TX2,
    pair: 'WETH/USDC',
    asset: 'USDC',
    amountHuman: '100',
  });
  assert.equal(execFailed.statusLabel, 'Not sent');
});

test('formatHistory lists newest first and keeps insertion order for identical timestamps', () => {
  const history = [
    { id: 'first', type: 'faucet', status: 'success', at: '2026-01-01T10:00:00.000Z', symbol: 'USDC', amountHuman: '1' },
    { id: 'second', type: 'faucet', status: 'success', at: '2026-01-01T10:00:00.000Z', symbol: 'USDT', amountHuman: '2' },
    { id: 'third', type: 'wrap', status: 'success', at: '2026-01-01T11:00:00.000Z', symbol: 'WETH', amountHuman: '0.05' },
    { id: 'old', type: 'faucet', status: 'success', at: '2025-12-31T09:00:00.000Z', symbol: 'DAI', amountHuman: '3' },
  ];
  const rows = testnet.formatHistory(SEPOLIA, history);
  assert.deepEqual(
    rows.map((r) => r.id),
    ['third', 'second', 'first', 'old']
  );
  for (const row of rows) {
    assert.equal(typeof row.title, 'string');
    assert.equal(typeof row.statusLabel, 'string');
  }
});
