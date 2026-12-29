'use strict';

/**
 * On-chain trading state + accounting helpers for the desktop app.
 *
 * Everything here is pure / filesystem-only (no RPC, no Electron) so it can be unit-tested in plain Node.
 * Each tradable network keeps its own state file (`testnet-sepolia.json` for Sepolia, `live-<network>.json`
 * for Base / Ethereum / Arbitrum) holding the deployed contract address and the history of every transaction
 * the user approved in MetaMask (deploy, faucet mints, ETH wraps, arbitrage executions). The P&L shown in
 * the UI is derived only from those on-chain receipts / ArbExecuted events - never from simulated numbers.
 */

const fs = require('node:fs');
const path = require('node:path');
const { getNetwork } = require('../src/config');
const { fmtAmount, toFloat } = require('../src/format');

const TESTNET_ID = 'sepolia';
const STATE_VERSION = 1;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

function testnetNetwork(networkId = TESTNET_ID) {
  return getNetwork(networkId);
}

/**
 * State file for one network. Testnets keep the historical `testnet-<id>.json` name (Sepolia is the
 * default so existing callers are unchanged); mainnet ("live") networks get `live-<id>.json`.
 */
function stateFile(stateDir, networkId = TESTNET_ID) {
  const network = getNetwork(networkId);
  const prefix = network.testnet ? 'testnet' : 'live';
  return path.join(stateDir, `${prefix}-${network.id}.json`);
}

function _defaultState() {
  return {
    version: STATE_VERSION,
    contractAddress: null,
    history: [],
    createdAt: new Date().toISOString(),
    updatedAt: null,
  };
}

/** Loads the saved state for one network; corrupt or missing files fall back to a clean state. */
function loadState(stateDir, networkId = TESTNET_ID) {
  const file = stateFile(stateDir, networkId);
  const state = _defaultState();
  let existed = false;
  try {
    if (fs.existsSync(file)) {
      existed = true;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (typeof raw.contractAddress === 'string' && ADDRESS_RE.test(raw.contractAddress)) {
          state.contractAddress = raw.contractAddress;
        }
        if (Array.isArray(raw.history)) {
          state.history = raw.history.filter((e) => e && typeof e === 'object' && typeof e.id === 'string' && typeof e.type === 'string');
        }
        if (typeof raw.createdAt === 'string') state.createdAt = raw.createdAt;
        if (typeof raw.updatedAt === 'string') state.updatedAt = raw.updatedAt;
      }
    }
  } catch {
    // unreadable state file: start clean (the next save overwrites it)
  }
  return { state, file, existed };
}

function saveState(stateDir, state, networkId = TESTNET_ID) {
  const file = stateFile(stateDir, networkId);
  fs.mkdirSync(stateDir, { recursive: true });
  const next = { ...state, version: STATE_VERSION, updatedAt: new Date().toISOString() };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

function newId(prefix = 'tx') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Formats a signed integer amount; dust that would truncate to zero is shown as "<0.00000001" / ">-0.00000001". */
function fmtSigned(value, decimals = 18, maxFrac = 8) {
  const v = typeof value === 'bigint' ? value : BigInt(value);
  const negative = v < 0n;
  const abs = negative ? -v : v;
  let s = fmtAmount(abs, decimals, { maxFrac });
  if (abs !== 0n && !/[1-9]/.test(s)) s = `<0.${'0'.repeat(maxFrac - 1)}1`;
  if (!negative) return s;
  return s.startsWith('<') ? `>-${s.slice(1)}` : `-${s}`;
}

function shortAddress(address, head = 6, tail = 4) {
  const s = String(address || '');
  if (s.length <= head + tail + 2) return s;
  return `${s.slice(0, head)}\u2026${s.slice(-tail)}`;
}

/**
 * Realised P&L derived from the on-chain history.
 *
 *  - `byAsset`: realised profit per profit token (from ArbExecuted events of confirmed executions)
 *  - `gasSpent`: total gas paid in the native coin (all confirmed transactions: deploy, mints, trades)
 *  - `primary.series`: cumulative profit of the most-traded profit asset (for the P&L chart)
 */
function computePnl(network, history) {
  const gasRaw = 0n;
  const byAsset = new Map();
  let tradeCount = 0;
  let winCount = 0;
  let revertedCount = 0;
  let pendingCount = 0;
  const profitEvents = [];

  let gasTotal = gasRaw;
  for (const e of history) {
    if (!e || typeof e !== 'object') continue;
    if (typeof e.feeRaw === 'string' && /^\d+$/.test(e.feeRaw)) gasTotal += BigInt(e.feeRaw);
    if (e.type !== 'execute') continue;
    if (e.status === 'pending') {
      pendingCount += 1;
      continue;
    }
    if (e.status === 'reverted') {
      tradeCount += 1;
      revertedCount += 1;
      profitEvents.push({ entry: e, reverted: true, profit: 0n });
      continue;
    }
    if (e.status !== 'success') continue; // rejected / never broadcast
    tradeCount += 1;
    const raw = typeof e.profitRaw === 'string' && /^\d+$/.test(e.profitRaw) ? BigInt(e.profitRaw) : 0n;
    if (raw > 0n) winCount += 1;
    const symbol = e.asset || '?';
    const decimals = Number.isInteger(e.assetDecimals) ? e.assetDecimals : 18;
    const cur = byAsset.get(symbol) || { symbol, decimals, raw: 0n, count: 0 };
    cur.raw += raw;
    cur.count += 1;
    byAsset.set(symbol, cur);
    profitEvents.push({ entry: e, reverted: false, profit: raw, symbol, decimals });
  }

  const assets = [...byAsset.values()].map((a) => ({
    symbol: a.symbol,
    decimals: a.decimals,
    raw: a.raw.toString(),
    human: fmtSigned(a.raw, a.decimals, 8),
    positive: a.raw > 0n,
    count: a.count,
  }));

  // Primary asset = the profit token with the most confirmed executions (ties: first seen).
  let primarySymbol = null;
  let primaryCount = -1;
  for (const a of byAsset.values()) {
    if (a.count > primaryCount) {
      primarySymbol = a.symbol;
      primaryCount = a.count;
    }
  }

  let primary = null;
  if (primarySymbol) {
    const info = byAsset.get(primarySymbol);
    const dec = info.decimals;
    let cum = 0n;
    let n = 0;
    const series = [
      { label: 'Start', n: 0, pnl: 0, pnlHuman: '0', cumulative: 0, cumulativeHuman: '0', cumulativeRaw: '0', pair: null, at: null },
    ];
    for (const ev of profitEvents) {
      if (ev.reverted || ev.symbol !== primarySymbol) continue;
      n += 1;
      cum += ev.profit;
      series.push({
        label: `#${n}`,
        n,
        pnl: toFloat(ev.profit, dec),
        pnlHuman: fmtSigned(ev.profit, dec, 8),
        cumulative: toFloat(cum, dec),
        cumulativeHuman: fmtSigned(cum, dec, 8),
        cumulativeRaw: cum.toString(),
        pair: ev.entry.pair || null,
        at: ev.entry.at || null,
      });
    }
    primary = {
      symbol: info.symbol,
      decimals: info.decimals,
      raw: info.raw.toString(),
      totalHuman: fmtSigned(info.raw, info.decimals, 8),
      positive: info.raw > 0n,
      series,
    };
  }

  return {
    tradeCount,
    successCount: winCount,
    winCount,
    lossCount: revertedCount,
    revertedCount,
    pendingCount,
    gasSpent: {
      raw: gasTotal.toString(),
      human: fmtAmount(gasTotal, 18, { maxFrac: 8 }),
      symbol: network.nativeSymbol,
    },
    byAsset: assets,
    primary,
    historyCount: history.length,
  };
}

const TYPE_LABELS = { deploy: 'Deploy', execute: 'Arbitrage', faucet: 'Faucet mint', wrap: 'Wrap ETH' };
const STATUS_LABELS = { success: 'Confirmed', reverted: 'Reverted', pending: 'Pending', failed: 'Not sent' };

/** Turns a stored history entry into plain display fields (no BigInt). */
function formatHistoryEntry(network, e) {
  const status = ['success', 'reverted', 'pending', 'failed'].includes(e.status) ? e.status : 'failed';
  // A failed entry with a tx hash was mined but could not be verified on-chain; without a hash it was never sent.
  const verificationFailed = e.type === 'deploy' && status === 'failed' && Boolean(e.txHash);
  const fee = typeof e.feeRaw === 'string' && /^\d+$/.test(e.feeRaw) ? BigInt(e.feeRaw) : null;
  const explorerUrl = e.txHash && TX_HASH_RE.test(e.txHash) && network.explorerTx ? `${network.explorerTx}${e.txHash}` : null;

  let title = TYPE_LABELS[e.type] || e.type;
  let subtitle = '';
  let profitHuman = null;
  let profitPositive = null;
  let profitSymbol = null;

  if (e.type === 'deploy') {
    title = verificationFailed ? 'Contract deployment not verified' : 'FlashLoanArbitrage deployed';
    subtitle = e.contractAddress ? `Contract ${shortAddress(e.contractAddress, 8, 6)}` : 'Contract deployment';
  } else if (e.type === 'execute') {
    title = `${e.pair || 'Arbitrage'} flash-loan arbitrage`;
    const route = e.route ? ` via ${e.route.first} \u2192 ${e.route.second}` : '';
    const direction = e.direction ? ` (${e.direction === 'X' ? 'borrow base' : 'borrow quote'})` : '';
    subtitle = `Borrow ${e.amountHuman || '?'} ${e.asset || '?'}${route}${direction}`;
    if (status === 'success' && typeof e.profitRaw === 'string' && /^\d+$/.test(e.profitRaw)) {
      const raw = BigInt(e.profitRaw);
      const decimals = Number.isInteger(e.assetDecimals) ? e.assetDecimals : 18;
      profitHuman = fmtSigned(raw, decimals, 8);
      profitPositive = raw > 0n;
      profitSymbol = e.asset || null;
    } else if (status === 'reverted') {
      subtitle = `${subtitle} \u2014 reverted on-chain, only gas was spent`;
    }
  } else if (e.type === 'faucet') {
    title = `Mint ${e.amountHuman || '?'} ${e.symbol || 'tokens'}`;
    subtitle = 'Aave testnet faucet';
  } else if (e.type === 'wrap') {
    title = `Wrap ${e.amountHuman || '?'} ${network.nativeSymbol} \u2192 WETH`;
    subtitle = 'WETH deposit';
  }

  return {
    id: e.id,
    type: e.type,
    typeLabel: TYPE_LABELS[e.type] || e.type,
    status,
    statusLabel: verificationFailed ? 'Verification failed' : STATUS_LABELS[status],
    at: e.at || null,
    txHash: e.txHash || null,
    explorerUrl,
    title,
    subtitle: e.error && status === 'failed' ? `${subtitle}${subtitle ? ' \u2014 ' : ''}${e.error}` : subtitle,
    error: status === 'failed' ? e.error || null : null,
    profitHuman,
    profitPositive,
    profitSymbol,
    amountHuman: e.amountHuman || null,
    amountSymbol: e.asset || e.symbol || null,
    pair: e.pair || null,
    contractAddress: e.contractAddress || null,
    gasUsed: e.gasUsed || null,
    feeHuman: fee === null ? null : fmtAmount(fee, 18, { maxFrac: 8 }),
    blockNumber: Number.isInteger(e.blockNumber) ? e.blockNumber : null,
  };
}

/** History formatted newest-first for the UI table. */
function formatHistory(network, history) {
  return history
    .map((e, index) => ({ entry: e, index }))
    .sort((a, b) => {
      const ta = Date.parse(a.entry.at || '') || 0;
      const tb = Date.parse(b.entry.at || '') || 0;
      if (ta !== tb) return tb - ta;
      return b.index - a.index;
    })
    .map(({ entry }) => formatHistoryEntry(network, entry));
}

module.exports = {
  TESTNET_ID,
  STATE_VERSION,
  ADDRESS_RE,
  TX_HASH_RE,
  testnetNetwork,
  stateFile,
  loadState,
  saveState,
  newId,
  fmtSigned,
  shortAddress,
  computePnl,
  formatHistoryEntry,
  formatHistory,
};
