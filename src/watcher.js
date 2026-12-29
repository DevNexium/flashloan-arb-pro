'use strict';

/**
 * Real-time Swap watcher.
 *
 * Streams DEX swap events for the configured pools of one network over plain HTTP RPC
 * (`eth_getLogs` polling - the same transport the scanner already uses, so any RPC that works for
 * `real scan` works here), decodes them per pool into a normalized shape, and optionally watches
 * pending router calls over a WebSocket endpoint when one is configured.
 *
 * Read-only: it never signs, sends, or rebuilds pool state. Swap data can arrive late or be
 * affected by short reorgs, so events are deduplicated by transaction hash + log index and each
 * poll rewinds a few blocks to re-read the recent window.
 */

const { EventEmitter } = require('node:events');
const { ethers } = require('ethers');
const { getNetwork, findPair, enabledDexes, enabledV3Dexes, maskRpcUrl } = require('./config');
const chain = require('./chain');

/** UniswapV2Pair `Swap(sender, amount0In, amount1In, amount0Out, amount1Out, to)`. */
const V2_SWAP_TOPIC = ethers.id('Swap(address,uint256,uint256,uint256,uint256,address)');
/** UniswapV3Pool `Swap(sender, recipient, amount0, amount1, sqrtPriceX96, liquidity, tick)`. */
const V3_SWAP_TOPIC = ethers.id('Swap(address,address,int256,int256,uint160,uint128,int24)');
const SWAP_TOPICS = [V2_SWAP_TOPIC, V3_SWAP_TOPIC];

const V2_SWAP_IFACE = new ethers.Interface([
  'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)',
]);
const V3_SWAP_IFACE = new ethers.Interface([
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)',
]);

/** Common router selectors seen in pending transactions, for labeling only (no decoding). */
const ROUTER_SELECTORS = {
  '0x38ed1739': 'V2 swapExactTokensForTokens',
  '0x7ff36ab5': 'V2 swapExactETHForTokens',
  '0x18cbafe5': 'V2 swapExactTokensForETH',
  '0x8803dbee': 'V2 swapTokensForExactTokens',
  '0xfb3bdb41': 'V2 swapETHForExactTokens',
  '0x04e45aaf': 'V3 exactInputSingle (SwapRouter02)',
  '0xb858183f': 'V3 exactInput (SwapRouter02)',
  '0x4a25d94a': 'V3 exactOutputSingle (SwapRouter02)',
  '0xdb3e2198': 'V3 exactOutput (SwapRouter02)',
  '0x5ae401dc': 'router multicall (wrapped swap)',
};

function _safeMessage(error) {
  const text = String((error && (error.shortMessage || error.message)) || error);
  return text.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => maskRpcUrl(url)).slice(0, 300);
}

function _logIndex(log) {
  const idx = log.logIndex ?? log.index;
  return Number.isInteger(Number(idx)) ? Number(idx) : 0;
}

function _dedupeKey(log) {
  const tx = String(log.transactionHash || '').toLowerCase();
  if (tx) return `${tx}:${_logIndex(log)}`;
  return `${Number(log.blockNumber)}:${_logIndex(log)}`;
}

/** Human-readable label for a 4-byte selector, or null when unknown. */
function describeSelector(data) {
  const selector = String(data || '').slice(0, 10).toLowerCase();
  if (!/^0x[0-9a-f]{8}$/.test(selector)) return null;
  return ROUTER_SELECTORS[selector] || null;
}

/**
 * Decodes one swap log against its pool. Returns a normalized event or null when the topic does
 * not match a swap, the pool is unknown, or the direction/amounts are ambiguous (e.g. a V2
 * flash-swap style call with both sides paid in).
 *
 * @param {object} pool Entry from discoverPools (token0/token1 + decimals/symbols).
 * @param {object} log  Raw log (topics, data, address, blockNumber, transactionHash, logIndex).
 */
function decodeSwap(pool, log) {
  if (!pool || !log || !Array.isArray(log.topics) || log.topics.length === 0) return null;
  const topic0 = String(log.topics[0]).toLowerCase();
  let amountIn;
  let amountOut;
  let inIsToken0;

  if (topic0 === V2_SWAP_TOPIC) {
    let parsed;
    try {
      parsed = V2_SWAP_IFACE.parseLog({ topics: log.topics, data: log.data });
    } catch {
      return null;
    }
    if (!parsed) return null;
    const { amount0In, amount1In, amount0Out, amount1Out } = parsed.args;
    if (amount0In > 0n && amount1In === 0n) {
      inIsToken0 = true;
      amountIn = amount0In;
      amountOut = amount1Out;
    } else if (amount1In > 0n && amount0In === 0n) {
      inIsToken0 = false;
      amountIn = amount1In;
      amountOut = amount0Out;
    } else {
      return null; // both sides paid in (flash swap) or zero-value: direction ambiguous
    }
  } else if (topic0 === V3_SWAP_TOPIC) {
    let parsed;
    try {
      parsed = V3_SWAP_IFACE.parseLog({ topics: log.topics, data: log.data });
    } catch {
      return null;
    }
    if (!parsed) return null;
    const { amount0, amount1 } = parsed.args;
    if (amount0 > 0n && amount1 < 0n) {
      inIsToken0 = true;
      amountIn = amount0;
      amountOut = -amount1;
    } else if (amount1 > 0n && amount0 < 0n) {
      inIsToken0 = false;
      amountIn = amount1;
      amountOut = -amount0;
    } else {
      return null; // mint/burn-shaped or zero swap
    }
  } else {
    return null;
  }

  if (!(amountIn > 0n) || !(amountOut > 0n)) return null;
  const decimalsIn = inIsToken0 ? pool.decimals0 : pool.decimals1;
  const decimalsOut = inIsToken0 ? pool.decimals1 : pool.decimals0;
  const symbolIn = inIsToken0 ? pool.symbol0 : pool.symbol1;
  const symbolOut = inIsToken0 ? pool.symbol1 : pool.symbol0;
  const addressIn = inIsToken0 ? pool.token0 : pool.token1;
  const addressOut = inIsToken0 ? pool.token1 : pool.token0;

  return {
    kind: 'swap',
    network: pool.network,
    pool: pool.address,
    pair: pool.pairLabel,
    dexId: pool.dexId,
    dexName: pool.dexName,
    venueId: pool.venueId || pool.dexId,
    version: pool.version,
    feeBps: pool.feeBps,
    tokenIn: { symbol: symbolIn, address: addressIn, decimals: decimalsIn },
    tokenOut: { symbol: symbolOut, address: addressOut, decimals: decimalsOut },
    amountInRaw: amountIn.toString(),
    amountOutRaw: amountOut.toString(),
    amountIn: ethers.formatUnits(amountIn, decimalsIn),
    amountOut: ethers.formatUnits(amountOut, decimalsOut),
    txHash: String(log.transactionHash || ''),
    blockNumber: Number(log.blockNumber),
    logIndex: _logIndex(log),
  };
}

/** Uniswap V2 factories sort tokens by address, so token0 is the lexicographically smaller one. */
function _sortedTokens(pair) {
  const a = pair.base;
  const b = pair.quote;
  return a.address.toLowerCase() < b.address.toLowerCase() ? [a, b] : [b, a];
}

function _v2PoolEntry(pool, net, pair, label) {
  const [t0, t1] = _sortedTokens(pair);
  return {
    address: pool.pair,
    version: 2,
    network: net.id,
    dexId: pool.dexId,
    dexName: pool.name,
    venueId: pool.dexId,
    feeBps: pool.feeBps,
    pairLabel: label,
    token0: t0.address,
    token1: t1.address,
    symbol0: t0.symbol,
    symbol1: t1.symbol,
    decimals0: t0.decimals,
    decimals1: t1.decimals,
  };
}

function _v3PoolEntry(pool, net, pair, label) {
  const tokens = [pair.base, pair.quote];
  const find = (addr) => tokens.find((t) => t.address.toLowerCase() === String(addr).toLowerCase());
  const t0 = find(pool.token0);
  const t1 = find(pool.token1);
  if (!t0 || !t1) return null; // a V3 pool for tokens outside the configured pair: skip
  return {
    address: pool.pool || pool.pair,
    version: 3,
    network: net.id,
    dexId: pool.dexId,
    dexName: pool.name,
    venueId: pool.venueId || `${pool.dexId}:${pool.fee}`,
    feeBps: pool.feeBps,
    pairLabel: label,
    token0: pool.token0,
    token1: pool.token1,
    symbol0: t0.symbol,
    symbol1: t1.symbol,
    decimals0: t0.decimals,
    decimals1: t1.decimals,
  };
}

/**
 * Resolves the live pool set to watch for a network: every enabled V2 and V3 venue of every
 * selected pair (default: all configured pairs). Pools with no code/reserves/liquidity come back
 * as null from the chain helpers and are skipped; venue failures are collected instead of
 * aborting the whole discovery, so one flaky venue cannot hide the rest.
 *
 * The liquidity floor is deliberately NOT applied: the watcher reports what exists, not what is
 * deep enough to arbitrage.
 *
 * @param {object} opts
 * @param {object} opts.provider  Ethers provider (HTTP is enough).
 * @param {string|object} opts.network Network id or config object.
 * @param {string[]} [opts.pairs] Pair labels, e.g. ['WETH/USDC']; defaults to all configured.
 * @param {object}  [opts.chainImpl] Injection seam for tests (defaults to src/chain).
 */
async function discoverPools({ provider, network, pairs, chainImpl = chain }) {
  const net = typeof network === 'string' ? getNetwork(network) : network;
  if (!net || !net.id) throw new Error(`Unknown network: ${network}`);
  const specs = Array.isArray(pairs) && pairs.length > 0 ? pairs : net.pairs;
  const factoryCache = new Map();
  const pools = [];
  const errors = [];
  const seen = new Set();

  const push = (entry) => {
    if (!entry || !entry.address) return;
    const key = String(entry.address).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    pools.push(entry);
  };

  for (const spec of specs) {
    let pair;
    try {
      pair = findPair(net, spec);
    } catch (error) {
      errors.push({ pair: String(spec), error: _safeMessage(error) });
      continue;
    }
    const label = `${pair.base.symbol}/${pair.quote.symbol}`;
    for (const dex of enabledDexes(net)) {
      try {
        const pool = await chainImpl.fetchPoolReserves(provider, dex, pair.base, pair.quote, factoryCache);
        if (pool) push(_v2PoolEntry(pool, net, pair, label));
      } catch (error) {
        errors.push({ pair: label, venue: dex.id, error: _safeMessage(error) });
      }
    }
    for (const dex of enabledV3Dexes(net)) {
      try {
        const list = await chainImpl.fetchV3Pools(provider, dex, pair.base, pair.quote, factoryCache);
        for (const pool of list || []) push(_v3PoolEntry(pool, net, pair, label));
      } catch (error) {
        errors.push({ pair: label, venue: dex.id, error: _safeMessage(error) });
      }
    }
  }

  return { network: net.id, pairs: specs.map(String), pools, errors };
}

/**
 * Polls `eth_getLogs` for the watched pools and emits normalized `swap` events.
 *
 * Events:
 *   'swap'     normalized swap (see decodeSwap)
 *   'failure'  one poll failed (RPC error); emitted with { failures, message }
 *   'stopped'  the watcher stopped, with { reason }
 *   'status'   after every successful poll
 */
class SwapWatcher extends EventEmitter {
  constructor({
    provider,
    pools,
    intervalMs = 4000,
    maxBlockRange = 2000,
    maxAddressesPerRequest = 10,
    maxFailures = 5,
    reorgDepth = 12,
    maxSeen = 4096,
    now = () => Date.now(),
  }) {
    super();
    if (!provider || typeof provider.getBlockNumber !== 'function' || typeof provider.getLogs !== 'function') {
      throw new TypeError('SwapWatcher needs a provider with getBlockNumber() and getLogs()');
    }
    if (!Array.isArray(pools) || pools.length === 0) throw new TypeError('SwapWatcher needs at least one pool');
    for (const pool of pools) {
      if (!pool || !pool.address || !Number.isInteger(Number(pool.version))) {
        throw new TypeError('SwapWatcher pool entries need address and version');
      }
    }
    this.provider = provider;
    this.pools = pools;
    this.intervalMs = Math.max(250, Number(intervalMs) || 4000);
    this.maxBlockRange = Math.max(1, Number(maxBlockRange) || 2000);
    // Some public RPCs reject eth_getLogs filters with too many addresses (publicnode: max 10),
    // so watch pools in batches and merge the resulting logs.
    this.maxAddressesPerRequest = Math.max(1, Math.floor(Number(maxAddressesPerRequest) || 10));
    this.maxFailures = Math.max(1, Number(maxFailures) || 5);
    this.reorgDepth = Math.max(0, Number(reorgDepth) || 0);
    this.maxSeen = Math.max(16, Number(maxSeen) || 4096);
    this.now = now;

    this.byAddress = new Map(pools.map((p) => [String(p.address).toLowerCase(), p]));
    this.running = false;
    this.lastBlock = null;
    this.swaps = 0;
    this.failures = 0;
    this.lastError = null;
    this.lastScanAt = null;
    this.startedAt = null;
    this.stopReason = null;
    this._seen = new Set();
    this._seenOrder = [];
    this._timer = null;
    this._sleepResolve = null;
    this._loopPromise = null;
  }

  status() {
    return {
      running: this.running,
      pools: this.pools.length,
      swaps: this.swaps,
      lastBlock: this.lastBlock,
      failures: this.failures,
      lastError: this.lastError,
      startedAt: this.startedAt,
      lastScanAt: this.lastScanAt,
      stopReason: this.stopReason,
      intervalMs: this.intervalMs,
      maxAddressesPerRequest: this.maxAddressesPerRequest,
    };
  }

  /** Starts the poll loop. Resolves once the loop is scheduled; the first tick happens next. */
  async start({ fromBlock } = {}) {
    if (this.running) return this.status();
    const latest = await this.provider.getBlockNumber();
    this.running = true;
    this.stopReason = null;
    this.startedAt = new Date(this.now()).toISOString();
    this.lastBlock = Number.isInteger(Number(fromBlock)) ? Number(fromBlock) : Number(latest);
    this._loopPromise = this._loop();
    return this.status();
  }

  async stop(reason = 'requested') {
    if (!this.running && !this._loopPromise) {
      this.stopReason = this.stopReason || reason;
      return this.status();
    }
    this.running = false;
    this.stopReason = reason;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    if (this._sleepResolve) this._sleepResolve();
    this._sleepResolve = null;
    if (this._loopPromise) {
      try {
        await this._loopPromise;
      } catch {
        /* loop errors are reported through 'failure' */
      }
      this._loopPromise = null;
    }
    this.emit('stopped', { reason });
    return this.status();
  }

  async _loop() {
    while (this.running) {
      await this.pollOnce();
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

  _remember(key) {
    this._seen.add(key);
    this._seenOrder.push(key);
    while (this._seenOrder.length > this.maxSeen) {
      this._seen.delete(this._seenOrder.shift());
    }
  }

  /**
   * One poll cycle: read the latest block, fetch Swap logs for the watched pools over a window
   * that rewinds `reorgDepth` blocks (deduplicated), decode and emit. Pool addresses are fetched
   * in batches of at most `maxAddressesPerRequest` (default 10) because some public RPCs reject
   * larger eth_getLogs address lists. Returns the number of new swaps. Never throws: RPC errors
   * increment the failure counter and trip the circuit breaker after `maxFailures` consecutive
   * failures.
   */
  async pollOnce() {
    if (this.pools.length === 0) return 0;
    try {
      const latest = Number(await this.provider.getBlockNumber());
      const from = Math.max(1, this.lastBlock + 1 - this.reorgDepth);
      const to = Math.min(latest, from + this.maxBlockRange - 1);
      let emitted = 0;
      if (to >= from) {
        const addresses = [...this.byAddress.keys()];
        const chunks = [];
        for (let i = 0; i < addresses.length; i += this.maxAddressesPerRequest) {
          chunks.push(addresses.slice(i, i + this.maxAddressesPerRequest));
        }
        // Fetch every batch before emitting or advancing the window: if any batch fails, the poll
        // fails and the whole range is retried on the next tick (dedupe handles already-seen logs).
        const batches = await Promise.all(
          chunks.map((address) =>
            this.provider.getLogs({
              address,
              topics: [SWAP_TOPICS],
              fromBlock: from,
              toBlock: to,
            })
          )
        );
        const logs = batches.flatMap((batch) => batch || []);
        for (const log of logs) {
          const key = _dedupeKey(log);
          if (this._seen.has(key)) continue;
          this._remember(key);
          const pool = this.byAddress.get(String(log.address || '').toLowerCase());
          if (!pool) continue;
          const swap = decodeSwap(pool, log);
          if (!swap) continue;
          this.swaps += 1;
          emitted += 1;
          this.emit('swap', swap);
        }
        if (to > this.lastBlock) this.lastBlock = to;
      }
      this.failures = 0;
      this.lastError = null;
      this.lastScanAt = new Date(this.now()).toISOString();
      this.emit('status', this.status());
      return emitted;
    } catch (error) {
      this.failures += 1;
      this.lastError = _safeMessage(error);
      this.emit('failure', { failures: this.failures, message: this.lastError });
      if (this.failures >= this.maxFailures && this.running) {
        await this.stop('circuit-breaker');
      }
      return 0;
    }
  }
}

/**
 * Optional mempool feed: subscribes to `newPendingTransactions` on a WebSocket endpoint and
 * reports transactions sent to the configured routers, labeled by selector. This is a candidate
 * feed for research - it does not decode amounts, does not see private transactions, and cannot
 * guarantee a transaction will be mined.
 */
class PendingRouterWatcher extends EventEmitter {
  constructor({
    wsUrl,
    routers,
    providerFactory = (url) => new ethers.WebSocketProvider(url),
    maxQueue = 500,
    batchSize = 20,
    intervalMs = 250,
  }) {
    super();
    if (!wsUrl) throw new TypeError('PendingRouterWatcher needs a WebSocket URL');
    if (!Array.isArray(routers) || routers.length === 0) throw new TypeError('PendingRouterWatcher needs router addresses');
    this.wsUrl = String(wsUrl);
    this.routers = new Set(routers.map((r) => String(r).toLowerCase()));
    this.providerFactory = providerFactory;
    this.maxQueue = Math.max(1, Number(maxQueue) || 500);
    this.batchSize = Math.max(1, Number(batchSize) || 20);
    this.intervalMs = Math.max(50, Number(intervalMs) || 250);
    this.provider = null;
    this.queue = [];
    this.seen = new Set();
    this.candidates = 0;
    this.running = false;
    this.lastError = null;
    this._drainTimer = null;
    this._stopped = false;
  }

  async start() {
    if (this.running) return this.status();
    this.provider = this.providerFactory(this.wsUrl);
    await this.provider.getBlockNumber(); // fail fast on a bad endpoint
    this.running = true;
    this._stopped = false;
    this._onPending = (hash) => {
      if (this.queue.length >= this.maxQueue || this.seen.has(hash)) return;
      this.seen.add(hash);
      this.queue.push(hash);
    };
    this.provider.on('pending', this._onPending);
    this._scheduleDrain();
    return this.status();
  }

  async stop(reason = 'requested') {
    if (!this.running) return this.status();
    this.running = false;
    this._stopped = true;
    if (this._drainTimer) clearTimeout(this._drainTimer);
    this._drainTimer = null;
    if (this.provider && this._onPending) {
      try {
        this.provider.off('pending', this._onPending);
      } catch {
        /* provider may already be closed */
      }
    }
    try {
      if (this.provider && typeof this.provider.destroy === 'function') await this.provider.destroy();
    } catch {
      /* closing a dead socket is fine */
    }
    this.emit('stopped', { reason });
    return this.status();
  }

  status() {
    return {
      running: this.running,
      routers: this.routers.size,
      queued: this.queue.length,
      candidates: this.candidates,
      lastError: this.lastError,
    };
  }

  _scheduleDrain() {
    if (!this.running) return;
    this._drainTimer = setTimeout(() => {
      this._drainTimer = null;
      this._drain().finally(() => this._scheduleDrain());
    }, this.intervalMs);
  }

  async _drain() {
    const batch = this.queue.splice(0, this.batchSize);
    for (const hash of batch) {
      if (!this.running) return;
      try {
        const tx = await this.provider.getTransaction(hash);
        if (!tx || !tx.to) continue;
        if (!this.routers.has(String(tx.to).toLowerCase())) continue;
        const method = describeSelector(tx.data || '');
        if (!method) continue;
        this.candidates += 1;
        this.emit('candidate', {
          kind: 'pending-router-call',
          txHash: tx.hash,
          to: tx.to,
          method,
          selector: String(tx.data || '').slice(0, 10).toLowerCase(),
          from: tx.from || null,
        });
      } catch (error) {
        this.lastError = _safeMessage(error);
        this.emit('failure', { message: this.lastError });
      }
    }
  }
}

module.exports = {
  V2_SWAP_TOPIC,
  V3_SWAP_TOPIC,
  SWAP_TOPICS,
  ROUTER_SELECTORS,
  describeSelector,
  decodeSwap,
  discoverPools,
  SwapWatcher,
  PendingRouterWatcher,
};
