'use strict';

/**
 * Opportunity sniper engine (detection layer).
 *
 * Repeatedly runs the live read-only scanner (`src/real.js` -> `scan`) on one network and keeps only
 * the rows that are positive AFTER estimated gas: an executable route plan exists, gas was priced in
 * the borrowed asset, and `netAfterGasWei > 0`. Nothing here signs, approves or broadcasts anything
 * and no private key is ever used. Execution stays manual: the desktop stages an opportunity into the
 * Trade ticket (one MetaMask confirmation per transaction) and the CLI keeps its separate opt-in
 * `real run --execute` path.
 *
 * One engine evaluates one network. It is deliberately dependency-injectable (`scan` + `now`) so the
 * loop, thresholds, dedupe and circuit breaker can be unit-tested without an RPC.
 *
 * Events:
 *   'opportunity'  one JSON-safe opportunity (see describeOpportunity)
 *   'status'       JSON-safe status snapshot after every scan cycle (success or failure)
 *   'failure'      { failures, message, cycle } for a failed scan cycle
 *   'stopped'      { reason } when the engine stops ('user', 'circuit-breaker', 'duration', ...)
 */

const { EventEmitter } = require('node:events');
const { formatUnits } = require('ethers');
const { getNetwork, findPair, findToken } = require('./config');
const { fmtAmount, fmtGwei, parseAmount } = require('./format');

const SNIPER_DEFAULTS = Object.freeze({
  intervalMs: 15000,
  minIntervalMs: 2000,
  maxIntervalMs: 600000,
  scanTimeoutMs: 120000,
  dedupeWindowMs: 30000,
  maxConsecutiveFailures: 3,
  maxOpportunities: 200,
  maxFeed: 100,
});

const DECIMAL_RE = /^\d+(\.\d+)?$/;

function _clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Error text without RPC URLs (they may contain API keys). */
function safeMessage(error) {
  const text = String((error && (error.shortMessage || error.message)) || error);
  return text
    .replace(/https?:\/\/[^\s"'<>)\]]+/gi, (url) => {
      try {
        const u = new URL(url);
        return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}/***`;
      } catch {
        return '***';
      }
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/** The configured `BASE/QUOTE` label of a pair regardless of the order the caller wrote it in. */
function canonicalPairLabel(network, spec) {
  const pair = findPair(network, spec);
  const configured = (network.pairs || []).find(
    ([a, b]) => (a === pair.base.symbol && b === pair.quote.symbol) || (a === pair.quote.symbol && b === pair.base.symbol)
  );
  return configured ? `${configured[0]}/${configured[1]}` : `${pair.base.symbol}/${pair.quote.symbol}`;
}

function _iso(nowMs) {
  return new Date(nowMs).toISOString();
}

/** Plain decimal token amount (no thousands separators) suitable for prefilling a form input. */
function plainAmount(raw, decimals) {
  const s = formatUnits(BigInt(raw), Number(decimals) || 18);
  if (!s.includes('.')) return s;
  return s.replace(/0+$/, '').replace(/\.$/, '') || '0';
}

function _tokenDecimals(network, symbol, fallback = 18) {
  try {
    return findToken(network, symbol).decimals;
  } catch {
    return fallback;
  }
}

function _toBig(value) {
  if (value === null || value === undefined || value === '') return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/**
 * Converts one raw `real.scan` row into a JSON-safe opportunity, or returns null when the row is not
 * profitable after estimated gas (failed, no plan, gas not priced in the borrowed asset, or net <= 0).
 * Pure: no I/O.
 */
function describeOpportunity(network, row, { atMs = Date.now() } = {}) {
  if (!row || row.failed || !row.plan) return null;
  if (row.gasNetted === false || row.profitableAfterGas === false) return null;
  const netRaw = _toBig(row.netAfterGasWei);
  if (netRaw === null || netRaw <= 0n) return null;

  const plan = row.plan;
  const decimals = _tokenDecimals(network, row.flashAsset);
  const amountIn = _toBig(plan.amountIn);
  const netProfit = _toBig(plan.netProfit);
  const premium = _toBig(plan.premium);
  const grossProfit = _toBig(plan.grossProfit);
  const gasCostWei = _toBig(row.gasCostWei);
  const gasCostAsset = _toBig(row.gasCostAsset);
  const gasPriceWei = _toBig(row.gasPriceWei);
  const cycle = Boolean(row.cycle || plan.cycle);
  const path = Array.isArray(plan.path) && plan.path.length
    ? plan.path.slice()
    : (Array.isArray(row.path) && row.path.length ? row.path.slice() : null);
  const hops = Number(row.hops || plan.hops) || (path ? path.length - 1 : 2);

  // Net edge in basis points of the flash-loan size; two decimals via integer maths.
  let netAfterGasBps = 0;
  if (amountIn && amountIn > 0n) {
    netAfterGasBps = Number((netRaw * 10000n * 100n) / amountIn) / 100;
  }

  // A positive minimum-profit floor for the Trade ticket: half of the detected pre-gas net profit
  // (at least one raw unit), leaving room for small pool moves between detection and preview.
  const pairLabel = cycle ? row.pair : canonicalPairLabel(network, row.pair);
  let stage = null;
  if (!cycle) {
    try {
      if (netProfit !== null && netProfit > 0n && amountIn !== null && amountIn > 0n) {
        const floor = netProfit / 2n > 0n ? netProfit / 2n : 1n;
        stage = {
          network: network.id,
          pair: pairLabel,
          assetSymbol: row.flashAsset,
          amountHuman: plainAmount(amountIn, decimals),
          minProfitHuman: plainAmount(floor, decimals),
          minProfitRaw: floor.toString(),
        };
      }
    } catch {
      // An unknown pair label (bad scan row) simply cannot be staged in the Trade ticket.
      stage = null;
    }
  }

  const routeLabel = plan.routeLabel || `${plan.firstDex} \u2192 ${plan.secondDex}`;
  const dedupeKey = [
    network.id,
    cycle ? `cycle:${(path || [row.pair]).join('>')}` : `pair:${pairLabel}`,
    row.direction || plan.direction || '',
    row.flashAsset,
    plan.firstDexId || plan.firstDex || '',
    plan.secondDexId || plan.secondDex || '',
  ].join('|');

  // The raw net value is an internal string; keep the public shape strictly JSON-safe scalars.
  return {
    network: network.id,
    networkLabel: network.label,
    chainId: network.chainId,
    nativeSymbol: network.nativeSymbol,
    pair: pairLabel,
    base: row.base || null,
    quote: row.quote || null,
    cycle,
    path,
    hops,
    direction: row.direction || plan.direction || null,
    flashAsset: row.flashAsset,
    flashProvider: row.flashProvider || 'aave',
    flashProviderLabel: row.flashProviderLabel || 'Aave V3',
    routeLabel,
    firstDex: plan.firstDex || null,
    secondDex: plan.secondDex || null,
    amountInRaw: amountIn === null ? null : amountIn.toString(),
    amountInHuman: amountIn === null ? null : fmtAmount(amountIn, decimals, { maxFrac: 6 }),
    premiumHuman: premium === null ? null : fmtAmount(premium, decimals, { maxFrac: 8 }),
    grossProfitHuman: grossProfit === null ? null : fmtAmount(grossProfit, decimals, { maxFrac: 8 }),
    netProfitRaw: netProfit === null ? null : netProfit.toString(),
    netProfitHuman: netProfit === null ? null : fmtAmount(netProfit, decimals, { maxFrac: 8 }),
    gasCostNativeHuman: gasCostWei === null ? null : fmtAmount(gasCostWei, 18, { maxFrac: 8 }),
    gasCostAssetHuman: gasCostAsset === null ? null : fmtAmount(gasCostAsset, decimals, { maxFrac: 8 }),
    gasCostAssetSource: row.gasCostAssetSource || null,
    gasPriceText: gasPriceWei === null ? null : fmtGwei(gasPriceWei),
    gasNetted: true,
    netAfterGasRaw: netRaw.toString(),
    netAfterGasHuman: fmtAmount(netRaw, decimals, { maxFrac: 8 }),
    netAfterGasBps,
    netAfterGasBpsText: `${netAfterGasBps.toFixed(2)} bps`,
    blockNumber: row.blockNumber === undefined || row.blockNumber === null ? null : Number(row.blockNumber),
    priceGapPct: row.priceGapPct === null || row.priceGapPct === undefined ? null : Number(row.priceGapPct),
    poolsCount: Array.isArray(row.pools) ? row.pools.length : 0,
    dedupeKey,
    stage,
    at: _iso(atMs),
    readOnly: true,
    note: 'Detected from a live snapshot; an estimate, not a guarantee and not a transaction.',
  };
}

/**
 * Poll loop + filtering engine for one network.
 *
 * @param {object} opts
 * @param {string}  [opts.networkName] Network id (default: configured default).
 * @param {string[]|string} [opts.pairs] Pair labels to scan (default: every configured pair).
 * @param {string}  [opts.assetSymbol] Pin the flash-borrowed token (default: both directions).
 * @param {string}  [opts.maxAmountHuman] Cap the flash-loan size in borrowed-token units.
 * @param {number|string} [opts.minLiquidityUsd] Pool TVL floor in USD (default: network config).
 * @param {number}  [opts.minNetBps=0] Minimum net-after-gas edge in basis points of the loan size.
 * @param {string}  [opts.minNetHuman] Minimum net-after-gas profit in borrowed-token units.
 * @param {number}  [opts.intervalMs=15000] Delay between scan cycles (clamped 2000..600000).
 * @param {number}  [opts.scanTimeoutMs=120000] Per-pair scan timeout.
 * @param {number}  [opts.dedupeWindowMs=30000] Do not re-emit the same edge within this window.
 * @param {number}  [opts.maxConsecutiveFailures=3] Circuit breaker: stop after this many failed cycles.
 * @param {number}  [opts.maxOpportunities=200] Feed capacity kept in memory.
 * @param {number}  [opts.maxFeed=100] Maximum feed entries returned by status().
 * @param {string}  [opts.rpcUrl] RPC override.
 * @param {string}  [opts.contractAddress] Contract used for eth_estimateGas in the scan (read-only).
 * @param {Function} [opts.scan] Injection seam for tests (defaults to src/real.js scan).
 * @param {Function} [opts.now] Clock injection seam for tests.
 */
class SniperEngine extends EventEmitter {
  constructor({
    networkName,
    pairs,
    assetSymbol,
    maxAmountHuman,
    minLiquidityUsd,
    minNetBps = 0,
    minNetHuman,
    intervalMs = SNIPER_DEFAULTS.intervalMs,
    scanTimeoutMs = SNIPER_DEFAULTS.scanTimeoutMs,
    dedupeWindowMs = SNIPER_DEFAULTS.dedupeWindowMs,
    maxConsecutiveFailures = SNIPER_DEFAULTS.maxConsecutiveFailures,
    maxOpportunities = SNIPER_DEFAULTS.maxOpportunities,
    maxFeed = SNIPER_DEFAULTS.maxFeed,
    rpcUrl,
    contractAddress,
    scan: scanFn,
    now = () => Date.now(),
    idPrefix = '',
  } = {}) {
    super();
    this.network = getNetwork(networkName);
    this.pairs = (Array.isArray(pairs) ? pairs : String(pairs || '').split(','))
      .map((s) => String(s).trim())
      .filter(Boolean);
    if (this.pairs.length === 0) this.pairs = this.network.pairs.map(([a, b]) => `${a}/${b}`);
    // Fail fast on bad labels and normalise every label to the configured BASE/QUOTE order.
    this.pairs = this.pairs.map((spec) => canonicalPairLabel(this.network, spec));
    const pairSpecs = this.pairs.map((spec) => findPair(this.network, spec));

    const allowedAssets = new Set();
    for (const pair of pairSpecs) {
      allowedAssets.add(pair.base.symbol);
      allowedAssets.add(pair.quote.symbol);
    }
    if (assetSymbol !== undefined && assetSymbol !== null && String(assetSymbol).trim() !== '') {
      const symbol = findToken(this.network, String(assetSymbol).trim()).symbol;
      if (!allowedAssets.has(symbol)) {
        throw new Error(`Asset ${symbol} is not part of the selected pairs (${this.pairs.join(', ')}).`);
      }
      this.assetSymbol = symbol;
    } else {
      this.assetSymbol = null;
    }

    const bps = Number(minNetBps);
    if (minNetBps !== undefined && minNetBps !== null && minNetBps !== '' && (!Number.isFinite(bps) || bps < 0)) {
      throw new Error('minNetBps must be a non-negative number.');
    }
    this.minNetBps = Number.isFinite(bps) && bps > 0 ? bps : 0;

    const minHuman = minNetHuman === undefined || minNetHuman === null ? '' : String(minNetHuman).trim();
    if (minHuman !== '' && !DECIMAL_RE.test(minHuman)) {
      throw new Error('minNetHuman must be a non-negative decimal number in borrowed-token units.');
    }
    this.minNetHuman = minHuman === '' ? null : minHuman;

    const maxHuman = maxAmountHuman === undefined || maxAmountHuman === null ? '' : String(maxAmountHuman).trim();
    if (maxHuman !== '' && !DECIMAL_RE.test(maxHuman)) {
      throw new Error('maxAmountHuman must be a non-negative decimal number in borrowed-token units.');
    }
    this.maxAmountHuman = maxHuman === '' ? null : maxHuman;

    const liquidity = minLiquidityUsd === undefined || minLiquidityUsd === null || String(minLiquidityUsd).trim() === ''
      ? null
      : Number(minLiquidityUsd);
    if (liquidity !== null && (!Number.isFinite(liquidity) || liquidity < 0)) {
      throw new Error('minLiquidityUsd must be a non-negative number.');
    }
    this.minLiquidityUsd = liquidity;

    this.intervalMs = _clampInt(intervalMs, SNIPER_DEFAULTS.intervalMs, SNIPER_DEFAULTS.minIntervalMs, SNIPER_DEFAULTS.maxIntervalMs);
    this.scanTimeoutMs = _clampInt(scanTimeoutMs, SNIPER_DEFAULTS.scanTimeoutMs, 1000, 600000);
    this.dedupeWindowMs = _clampInt(dedupeWindowMs, SNIPER_DEFAULTS.dedupeWindowMs, 0, 3600000);
    this.maxConsecutiveFailures = _clampInt(maxConsecutiveFailures, SNIPER_DEFAULTS.maxConsecutiveFailures, 1, 100);
    this.maxOpportunities = _clampInt(maxOpportunities, SNIPER_DEFAULTS.maxOpportunities, 1, 1000);
    this.maxFeed = Math.min(this.maxOpportunities, _clampInt(maxFeed, SNIPER_DEFAULTS.maxFeed, 1, 500));
    this.rpcUrl = rpcUrl || undefined;
    this.contractAddress = contractAddress || undefined;
    this._scanFn = typeof scanFn === 'function' ? scanFn : null;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this._idPrefix = idPrefix;

    this.running = false;
    this.startedAt = null;
    this.stoppedAt = null;
    this.stopReason = null;
    this.cycles = 0;
    this.scansOk = 0;
    this.scansFailed = 0;
    this.consecutiveFailures = 0;
    this.opportunities = 0;
    this.lastBlock = null;
    this.lastCycleAt = null;
    this.lastScanMs = null;
    this.lastError = null;
    this.lastSummary = null;
    this.feed = [];
    this._seq = 0;
    this._dedupe = new Map();
    this._timer = null;
    this._sleepResolve = null;
    this._loopPromise = null;
    this._cancelled = false;
    this._stopEmitted = false;
  }

  _scan(options) {
    if (this._scanFn) return this._scanFn(options);
    // Lazy require keeps CLI start-up fast and avoids loading the scanner in tests that inject scan.
    return require('./real').scan(options);
  }

  status() {
    return {
      running: this.running,
      network: this.network.id,
      networkLabel: this.network.label,
      chainId: this.network.chainId,
      nativeSymbol: this.network.nativeSymbol,
      pairs: this.pairs.slice(),
      assetSymbol: this.assetSymbol,
      minNetBps: this.minNetBps,
      minNetHuman: this.minNetHuman,
      maxAmountHuman: this.maxAmountHuman,
      minLiquidityUsd: this.minLiquidityUsd,
      intervalMs: this.intervalMs,
      scanTimeoutMs: this.scanTimeoutMs,
      dedupeWindowMs: this.dedupeWindowMs,
      maxConsecutiveFailures: this.maxConsecutiveFailures,
      cycles: this.cycles,
      scansOk: this.scansOk,
      scansFailed: this.scansFailed,
      consecutiveFailures: this.consecutiveFailures,
      opportunities: this.opportunities,
      lastBlock: this.lastBlock,
      lastCycleAt: this.lastCycleAt,
      lastScanMs: this.lastScanMs,
      lastError: this.lastError,
      lastSummary: this.lastSummary,
      startedAt: this.startedAt,
      stoppedAt: this.stoppedAt,
      stopReason: this.stopReason,
      feed: this.feed.slice(0, this.maxFeed).map((entry) => ({ ...entry })),
      readOnly: true,
    };
  }

  /** Starts the poll loop; the first scan cycle runs immediately. */
  async start() {
    if (this.running) return this.status();
    this.running = true;
    this._cancelled = false;
    this._stopEmitted = false;
    this.stopReason = null;
    this.stoppedAt = null;
    this.startedAt = _iso(this.now());
    this._loopPromise = this._loop();
    return this.status();
  }

  /** Requests a stop and resolves once the in-flight cycle (if any) has finished. */
  async stop(reason = 'requested') {
    if (this.running) {
      this.running = false;
      this._cancelled = true;
      this.stopReason = reason;
      this.stoppedAt = _iso(this.now());
      this._wake();
    }
    if (this._loopPromise) {
      try {
        await this._loopPromise;
      } catch {
        /* cycle errors are reported through 'failure' */
      }
      this._loopPromise = null;
    }
    this._notifyStop(this.stopReason || reason);
    return this.status();
  }

  _wake() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this._sleepResolve) {
      const wake = this._sleepResolve;
      this._sleepResolve = null;
      wake();
    }
  }

  _notifyStop(reason) {
    if (this._stopEmitted) return;
    this._stopEmitted = true;
    this.emit('stopped', { reason });
  }

  /** Circuit breaker: flips running=false so the loop exits after the current cycle returns. */
  _trip(reason) {
    if (!this.running) return;
    this.running = false;
    this._cancelled = true;
    this.stopReason = reason;
    this.stoppedAt = _iso(this.now());
    this._wake();
    this._notifyStop(reason);
  }

  async _loop() {
    while (this.running) {
      try {
        await this.runOnce();
      } catch (error) {
        // runOnce is designed not to throw; this is a last-resort guard so the loop never dies silently.
        this._fail(error, this.cycles);
      }
      if (!this.running) break;
      await this._sleep(this.intervalMs);
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      this._sleepResolve = resolve;
      this._timer = setTimeout(() => {
        this._timer = null;
        this._sleepResolve = null;
        resolve();
      }, ms);
    });
  }

  _passesThresholds(opp, netRaw) {
    if (opp.netAfterGasBps < this.minNetBps) return false;
    if (this.minNetHuman !== null) {
      const decimals = _tokenDecimals(this.network, opp.flashAsset);
      if (netRaw < parseAmount(this.minNetHuman, decimals)) return false;
    }
    return true;
  }

  /** Records a failed cycle, emits 'failure' + 'status' and trips the circuit breaker when needed. */
  _fail(error, cycle) {
    this.scansFailed += 1;
    this.consecutiveFailures += 1;
    this.lastError = safeMessage(error);
    this.lastCycleAt = _iso(this.now());
    this.emit('failure', { failures: this.consecutiveFailures, message: this.lastError, cycle });
    // Trip before the status snapshot so the last 'status' already shows running=false and the reason.
    if (this.running && this.consecutiveFailures >= this.maxConsecutiveFailures) this._trip('circuit-breaker');
    this.emit('status', this.status());
  }

  _pruneDedupe(nowMs) {
    if (this._dedupe.size <= 500) return;
    const cutoff = nowMs - Math.max(this.dedupeWindowMs * 4, 300000);
    for (const [key, rec] of this._dedupe) {
      if (rec.lastEmittedAt < cutoff) this._dedupe.delete(key);
    }
  }

  /**
   * One scan cycle: run the scan, filter to positive-after-gas rows, apply thresholds + dedupe, emit
   * 'opportunity' for each new edge and 'status' at the end. Never throws.
   *
   * @returns {Promise<{cycle:number, ok:boolean, opportunities:object[]}>}
   */
  async runOnce() {
    const startedMs = this.now();
    const cycle = ++this.cycles;
    const scanOpts = {
      networkName: this.network.id,
      rpcUrl: this.rpcUrl,
      pairs: this.pairs.slice(),
      scanTimeoutMs: this.scanTimeoutMs,
      silent: true,
      shouldCancel: () => this._cancelled,
    };
    if (this.assetSymbol) scanOpts.assetSymbol = this.assetSymbol;
    if (this.maxAmountHuman) scanOpts.maxAmountHuman = this.maxAmountHuman;
    if (this.minLiquidityUsd !== null) scanOpts.minLiquidityUsd = this.minLiquidityUsd;
    if (this.contractAddress) scanOpts.contractAddress = this.contractAddress;

    let rows;
    try {
      const raw = await this._scan(scanOpts);
      if (this._cancelled) return { cycle, ok: false, opportunities: [] };
      rows = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.results) ? raw.results : []);
      if (rows.length === 0) throw new Error('Scan returned no rows.');
    } catch (error) {
      if (this._cancelled) return { cycle, ok: false, opportunities: [] };
      this._fail(error, cycle);
      return { cycle, ok: false, opportunities: [] };
    }

    const failedRows = rows.filter((r) => r && r.failed);
    const usable = rows.filter((r) => r && !r.failed);
    if (usable.length === 0) {
      // Every pair failed: count it as a failed cycle so the circuit breaker can protect the RPC.
      const reason = (failedRows[0] && (failedRows[0].failureReason || (failedRows[0].errors && failedRows[0].errors[0]))) || 'Every pair failed.';
      this.lastSummary = {
        pairs: rows.length,
        failedPairs: failedRows.length,
        plans: 0,
        profitableRows: 0,
        eligible: 0,
        emitted: 0,
        skippedDedupe: 0,
        skippedThreshold: 0,
      };
      this._fail(reason, cycle);
      return { cycle, ok: false, opportunities: [] };
    }

    const nowMs = this.now();
    const candidates = [];
    let profitableRows = 0;
    let skippedThreshold = 0;
    for (const row of usable) {
      const opp = describeOpportunity(this.network, row, { atMs: nowMs });
      if (!opp) continue;
      profitableRows += 1;
      const netRaw = BigInt(opp.netAfterGasRaw);
      if (!this._passesThresholds(opp, netRaw)) {
        skippedThreshold += 1;
        continue;
      }
      candidates.push({ opp, netRaw });
    }
    candidates.sort((a, b) => b.opp.netAfterGasBps - a.opp.netAfterGasBps || (b.netRaw > a.netRaw ? 1 : b.netRaw < a.netRaw ? -1 : 0));

    const emitted = [];
    let skippedDedupe = 0;
    for (const { opp, netRaw } of candidates) {
      const prev = this._dedupe.get(opp.dedupeKey);
      const prevBest = prev && prev.bestNetRaw ? _toBig(prev.bestNetRaw) : null;
      if (prev && nowMs - prev.lastEmittedAt < this.dedupeWindowMs) {
        skippedDedupe += 1;
        prev.lastSeenAt = nowMs;
        prev.bestBps = Math.max(prev.bestBps, opp.netAfterGasBps);
        if (prevBest === null || netRaw > prevBest) prev.bestNetRaw = netRaw.toString();
        continue;
      }
      const firstSeenAt = prev ? prev.firstSeenAt : _iso(nowMs);
      const record = {
        ...opp,
        id: `${this._idPrefix}${cycle}-${++this._seq}`,
        cycleNumber: cycle,
        firstSeenAt,
        repeatCount: prev ? prev.count + 1 : 1,
      };
      this._dedupe.set(opp.dedupeKey, {
        firstSeenAt,
        lastEmittedAt: nowMs,
        lastSeenAt: nowMs,
        count: prev ? prev.count + 1 : 1,
        bestBps: prev ? Math.max(prev.bestBps, opp.netAfterGasBps) : opp.netAfterGasBps,
        bestNetRaw: prevBest !== null && prevBest > netRaw ? prevBest.toString() : netRaw.toString(),
      });
      this.opportunities += 1;
      this.feed.unshift(record);
      if (this.feed.length > this.maxOpportunities) this.feed.length = this.maxOpportunities;
      emitted.push(record);
      this.emit('opportunity', record);
    }
    this._pruneDedupe(nowMs);

    const firstBlock = usable.find((r) => r.blockNumber !== undefined && r.blockNumber !== null);
    if (firstBlock) this.lastBlock = Number(firstBlock.blockNumber);
    this.scansOk += 1;
    this.consecutiveFailures = 0;
    this.lastError = null;
    this.lastCycleAt = _iso(nowMs);
    this.lastScanMs = Math.max(0, this.now() - startedMs);
    this.lastSummary = {
      pairs: rows.filter((r) => r && !r.cycle).length,
      failedPairs: failedRows.length,
      plans: usable.filter((r) => r.plan).length,
      profitableRows,
      eligible: candidates.length,
      emitted: emitted.length,
      skippedDedupe,
      skippedThreshold,
    };
    this.emit('status', this.status());
    return { cycle, ok: true, opportunities: emitted };
  }
}

module.exports = {
  SNIPER_DEFAULTS,
  DECIMAL_RE,
  plainAmount,
  safeMessage,
  canonicalPairLabel,
  describeOpportunity,
  SniperEngine,
};
