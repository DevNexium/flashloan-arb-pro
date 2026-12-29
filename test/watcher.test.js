'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const {
  V2_SWAP_TOPIC,
  V3_SWAP_TOPIC,
  describeSelector,
  decodeSwap,
  discoverPools,
  SwapWatcher,
  PendingRouterWatcher,
} = require('../src/watcher');

const V2_IFACE = new ethers.Interface([
  'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)',
]);
const V3_IFACE = new ethers.Interface([
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)',
]);

const WETH = { address: '0x1111111111111111111111111111111111111111', symbol: 'WETH', decimals: 18 };
const USDC = { address: '0x2222222222222222222222222222222222222222', symbol: 'USDC', decimals: 6 };
const POOL_ADDR = '0x3333333333333333333333333333333333333333';
const SENDER = '0x4444444444444444444444444444444444444444';
const TX = `0x${'ab'.repeat(32)}`;

function v2Pool() {
  return {
    address: POOL_ADDR,
    version: 2,
    network: 'ethereum',
    dexId: 'uniswap-v2',
    dexName: 'Uniswap V2',
    venueId: 'uniswap-v2',
    feeBps: 30,
    pairLabel: 'WETH/USDC',
    token0: WETH.address, // '0x11…' < '0x22…' so token0 is WETH
    token1: USDC.address,
    symbol0: 'WETH',
    symbol1: 'USDC',
    decimals0: 18,
    decimals1: 6,
  };
}

function v3Pool() {
  return { ...v2Pool(), version: 3, dexId: 'uniswap-v3', dexName: 'Uniswap V3', venueId: 'uniswap-v3:3000', feeBps: 30 };
}

function logFrom(iface, name, args, { address = POOL_ADDR, blockNumber = 100, logIndex = 0, txHash = TX } = {}) {
  const encoded = iface.encodeEventLog(name, args);
  return { address, topics: encoded.topics, data: encoded.data, blockNumber, transactionHash: txHash, logIndex };
}

// ---------------------------------------------------------------------------------------------
// decodeSwap

test('decodeSwap decodes a V2 Swap in both directions with human units', () => {
  const pool = v2Pool();
  // token0 (WETH) in -> USDC out
  const wethIn = decodeSwap(pool, logFrom(V2_IFACE, 'Swap', [SENDER, 10n ** 18n, 0n, 0n, 3_000_000_000n, SENDER]));
  assert.ok(wethIn);
  assert.equal(wethIn.kind, 'swap');
  assert.equal(wethIn.pair, 'WETH/USDC');
  assert.equal(wethIn.tokenIn.symbol, 'WETH');
  assert.equal(wethIn.tokenOut.symbol, 'USDC');
  assert.equal(wethIn.amountIn, '1.0');
  assert.equal(wethIn.amountOut, '3000.0');
  assert.equal(wethIn.amountInRaw, (10n ** 18n).toString());
  assert.equal(wethIn.version, 2);
  assert.equal(wethIn.txHash, TX);
  assert.equal(wethIn.blockNumber, 100);

  // token1 (USDC) in -> WETH out
  const usdcIn = decodeSwap(pool, logFrom(V2_IFACE, 'Swap', [SENDER, 0n, 25_000_000n, 8n * 10n ** 15n, 0n, SENDER]));
  assert.ok(usdcIn);
  assert.equal(usdcIn.tokenIn.symbol, 'USDC');
  assert.equal(usdcIn.tokenOut.symbol, 'WETH');
  assert.equal(usdcIn.amountIn, '25.0');
  assert.equal(usdcIn.amountOut, '0.008');
});

test('decodeSwap decodes a V3 Swap from signed amounts', () => {
  const pool = v3Pool();
  const zeroForOne = decodeSwap(
    pool,
    logFrom(V3_IFACE, 'Swap', [SENDER, SENDER, 10n ** 18n, -3_000_000_000n, 0n, 0n, 0])
  );
  assert.ok(zeroForOne);
  assert.equal(zeroForOne.tokenIn.symbol, 'WETH');
  assert.equal(zeroForOne.tokenOut.symbol, 'USDC');
  assert.equal(zeroForOne.amountOut, '3000.0');
  assert.equal(zeroForOne.version, 3);
  assert.equal(zeroForOne.venueId, 'uniswap-v3:3000');

  const oneForZero = decodeSwap(
    pool,
    logFrom(V3_IFACE, 'Swap', [SENDER, SENDER, -5n * 10n ** 17n, 1_500_000_000n, 0n, 0n, 0])
  );
  assert.ok(oneForZero);
  assert.equal(oneForZero.tokenIn.symbol, 'USDC');
  assert.equal(oneForZero.tokenOut.symbol, 'WETH');
  assert.equal(oneForZero.amountIn, '1500.0');
  assert.equal(oneForZero.amountOut, '0.5');
});

test('decodeSwap rejects unknown topics, ambiguous flash swaps and zero amounts', () => {
  const pool = v2Pool();
  // Unrelated topic (V2 Sync)
  const syncTopic = ethers.id('Sync(uint112,uint112)');
  const syncLog = logFrom(V2_IFACE, 'Swap', [SENDER, 1n, 0n, 0n, 1n, SENDER]);
  syncLog.topics = [syncTopic, ...syncLog.topics.slice(1)];
  assert.equal(decodeSwap(pool, syncLog), null);

  // Both sides paid in: direction ambiguous
  assert.equal(decodeSwap(pool, logFrom(V2_IFACE, 'Swap', [SENDER, 1n, 1n, 0n, 0n, SENDER])), null);
  // Zero-value swap
  assert.equal(decodeSwap(pool, logFrom(V2_IFACE, 'Swap', [SENDER, 0n, 0n, 0n, 0n, SENDER])), null);
  // V3 mint-shaped event (both amounts same sign)
  assert.equal(decodeSwap(pool, logFrom(V3_IFACE, 'Swap', [SENDER, SENDER, 1n, 1n, 0n, 0n, 0])), null);
  // Garbage input
  assert.equal(decodeSwap(null, logFrom(V2_IFACE, 'Swap', [SENDER, 1n, 0n, 0n, 1n, SENDER])), null);
  assert.equal(decodeSwap(pool, { topics: [], data: '0x' }), null);
});

test('topics match the canonical Swap event hashes', () => {
  assert.equal(V2_SWAP_TOPIC, ethers.id('Swap(address,uint256,uint256,uint256,uint256,address)'));
  assert.equal(V3_SWAP_TOPIC, ethers.id('Swap(address,address,int256,int256,uint160,uint128,int24)'));
  assert.notEqual(V2_SWAP_TOPIC, V3_SWAP_TOPIC);
});

// ---------------------------------------------------------------------------------------------
// describeSelector

test('describeSelector labels known router selectors and rejects garbage', () => {
  assert.equal(describeSelector('0x38ed1739deadbeef'), 'V2 swapExactTokensForTokens');
  assert.equal(describeSelector('0X04E45AAFC0FFEE'), 'V3 exactInputSingle (SwapRouter02)');
  assert.equal(describeSelector('0x12345678'), null);
  assert.equal(describeSelector('0xnope'), null);
  assert.equal(describeSelector(''), null);
  assert.equal(describeSelector(null), null);
});

// ---------------------------------------------------------------------------------------------
// discoverPools

test('discoverPools collects V2 and V3 pools, skips empty venues and records per-venue errors', async () => {
  const { getNetwork, findPair } = require('../src/config');
  const realPair = findPair(getNetwork('ethereum'), 'WETH/USDC');
  const [t0, t1] =
    realPair.base.address.toLowerCase() < realPair.quote.address.toLowerCase()
      ? [realPair.base, realPair.quote]
      : [realPair.quote, realPair.base];
  const V2_ADDR = ethers.getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  const V3_ADDR = ethers.getAddress('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  const chainImpl = {
    async fetchPoolReserves(_provider, dex) {
      if (dex.id === 'sushiswap') throw new Error('rpc exploded');
      if (dex.id === 'uniswap-v2') {
        return { pair: V2_ADDR, dexId: dex.id, name: dex.name, feeBps: dex.feeBps };
      }
      return null; // venue has no pair for this token pair
    },
    async fetchV3Pools(_provider, dex) {
      if (dex.id !== 'uniswap-v3' && dex.id !== 'pancakeswap-v3') return [];
      // Both V3 venues claim the same pool address: discovery must deduplicate it.
      return [
        {
          version: 3,
          pool: V3_ADDR,
          dexId: dex.id,
          name: dex.name,
          fee: 3000,
          feeBps: 30,
          venueId: `${dex.id}:3000`,
          token0: t0.address,
          token1: t1.address,
        },
      ];
    },
  };

  const result = await discoverPools({ provider: {}, network: 'ethereum', pairs: ['WETH/USDC'], chainImpl });
  assert.equal(result.network, 'ethereum');
  assert.deepEqual(result.pairs, ['WETH/USDC']);
  assert.equal(result.pools.length, 2, 'one V2 pool + one deduplicated V3 pool');
  const v2 = result.pools.find((p) => p.version === 2);
  const v3 = result.pools.find((p) => p.version === 3);
  assert.equal(v2.address, V2_ADDR);
  assert.equal(v2.symbol0, t0.symbol, 'token0 is the lexicographically smaller address');
  assert.equal(v2.symbol1, t1.symbol);
  assert.equal(v3.pairLabel, 'WETH/USDC');
  assert.equal(v3.symbol0, t0.symbol);
  assert.equal(v3.decimals0, t0.decimals);
  assert.equal(v3.decimals1, t1.decimals);

  const sushiswapError = result.errors.find((e) => e.venue === 'sushiswap');
  assert.ok(sushiswapError, 'venue failures are recorded, not fatal');
  assert.match(sushiswapError.error, /rpc exploded/);

  const badPair = await discoverPools({ provider: {}, network: 'ethereum', pairs: ['WETH/NOPE'], chainImpl });
  assert.equal(badPair.pools.length, 0);
  assert.ok(badPair.errors.some((e) => /Unknown token|Invalid pair/.test(e.error)));
});

// ---------------------------------------------------------------------------------------------
// SwapWatcher polling

function scriptProvider({ blocks, logs }) {
  const state = { blockCalls: 0, logCalls: 0, filters: [] };
  return {
    state,
    async getBlockNumber() {
      const i = state.blockCalls++;
      const value = blocks[Math.min(i, Math.max(0, blocks.length - 1))];
      if (value instanceof Error) throw value;
      return value;
    },
    async getLogs(filter) {
      state.filters.push(filter);
      const i = state.logCalls++;
      const resp = logs[Math.min(i, Math.max(0, logs.length - 1))];
      if (resp instanceof Error) throw resp;
      return resp || [];
    },
  };
}

test('SwapWatcher pollOnce fetches, decodes, deduplicates and advances the window', async () => {
  const pool = v2Pool();
  const swapA = logFrom(V2_IFACE, 'Swap', [SENDER, 10n ** 18n, 0n, 0n, 3_000_000_000n, SENDER], { blockNumber: 102, logIndex: 1 });
  const swapB = logFrom(V2_IFACE, 'Swap', [SENDER, 0n, 5_000_000n, 1n * 10n ** 15n, 0n, SENDER], {
    blockNumber: 103,
    logIndex: 2,
    txHash: `0x${'cd'.repeat(32)}`,
  });
  const provider = scriptProvider({ blocks: [102, 103], logs: [[swapA], [swapA, swapB]] });
  const watcher = new SwapWatcher({ provider, pools: [pool], reorgDepth: 2, intervalMs: 10_000 });
  watcher.lastBlock = 100; // as if started at block 100

  const seen = [];
  watcher.on('swap', (s) => seen.push(s));

  const first = await watcher.pollOnce();
  assert.equal(first, 1, 'one swap in the fetched window');
  assert.equal(watcher.lastBlock, 102);
  // The first poll already rewinds reorgDepth blocks behind the start block.
  assert.equal(provider.state.filters[0].fromBlock, 99);

  const second = await watcher.pollOnce();
  assert.equal(second, 1, 'the duplicated log from the reorg rewind is deduplicated');
  assert.equal(seen.length, 2);
  assert.equal(seen[1].tokenIn.symbol, 'USDC');
  assert.equal(watcher.lastBlock, 103);
  // Rewind: second poll starts 2 blocks before the previous head.
  assert.equal(provider.state.filters[1].fromBlock, 101);
  assert.equal(provider.state.filters[1].toBlock, 103);
  // Address filter carries every pool, topic filter both Swap topics.
  assert.deepEqual(provider.state.filters[1].address, [POOL_ADDR.toLowerCase()]);
  assert.equal(provider.state.filters[1].topics[0].length, 2);

  const status = watcher.status();
  assert.equal(status.swaps, 2);
  assert.equal(status.failures, 0);
  assert.equal(status.pools, 1);
  assert.ok(status.lastScanAt);
});

test('SwapWatcher batches eth_getLogs addresses and merges Swap logs across batches', async () => {
  // 12 watched pools used to exceed publicnode's 10-address limit and surface as HTTP 403.
  const pools = Array.from({ length: 12 }, (_, i) => {
    const suffix = (i + 1).toString(16).padStart(2, '0');
    return { ...v2Pool(), address: `0x${suffix.repeat(20)}` };
  });
  const swapLogs = pools.map((pool, i) =>
    logFrom(V2_IFACE, 'Swap', [SENDER, 10n ** 18n, 0n, 0n, 3_000_000_000n, SENDER], {
      address: pool.address,
      blockNumber: 102,
      logIndex: i,
      txHash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
    })
  );
  const provider = scriptProvider({ blocks: [102], logs: [swapLogs.slice(0, 7), swapLogs.slice(7)] });
  const watcher = new SwapWatcher({ provider, pools, maxBlockRange: 10, reorgDepth: 0 });
  watcher.lastBlock = 100;
  const seen = [];
  watcher.on('swap', (s) => seen.push(s));

  const count = await watcher.pollOnce();
  assert.equal(count, 12, 'all swaps across batches are emitted');
  assert.equal(seen.length, 12);
  assert.equal(provider.state.filters.length, 2, '12 pools split into 10 + 2');
  assert.deepEqual(provider.state.filters.map((f) => f.address.length), [10, 2]);
  for (const filter of provider.state.filters) {
    assert.equal(filter.fromBlock, 101);
    assert.equal(filter.toBlock, 102);
    assert.equal(filter.topics[0].length, 2);
  }
  assert.equal(watcher.status().failures, 0);
  assert.equal(watcher.lastBlock, 102);
});

test('SwapWatcher keeps the window when any address batch fails', async () => {
  const pools = Array.from({ length: 11 }, (_, i) => {
    const suffix = (i + 1).toString(16).padStart(2, '0');
    return { ...v2Pool(), address: `0x${suffix.repeat(20)}` };
  });
  const okLog = logFrom(V2_IFACE, 'Swap', [SENDER, 10n ** 18n, 0n, 0n, 3_000_000_000n, SENDER], {
    address: pools[0].address,
    blockNumber: 102,
    logIndex: 0,
  });
  const provider = scriptProvider({ blocks: [102], logs: [[okLog], new Error('429 rate limited')] });
  const watcher = new SwapWatcher({ provider, pools, reorgDepth: 0, maxFailures: 5 });
  watcher.lastBlock = 100;
  let emitted = 0;
  watcher.on('swap', () => { emitted += 1; });

  const count = await watcher.pollOnce();
  assert.equal(count, 0);
  assert.equal(emitted, 0, 'no partial batch is emitted when a later batch fails');
  assert.equal(watcher.lastBlock, 100, 'window does not advance on a partial failure');
  assert.equal(watcher.status().failures, 1);
  assert.match(watcher.status().lastError, /429 rate limited/);
});

test('SwapWatcher caps the block range per poll', async () => {
  const provider = scriptProvider({ blocks: [500], logs: [[]] });
  const watcher = new SwapWatcher({ provider, pools: [v2Pool()], maxBlockRange: 5, reorgDepth: 0 });
  watcher.lastBlock = 100;
  await watcher.pollOnce();
  assert.equal(watcher.lastBlock, 105, 'only maxBlockRange blocks are read per poll');
  assert.equal(provider.state.filters[0].toBlock, 105);
});

test('SwapWatcher trips the circuit breaker after maxFailures consecutive RPC errors', async () => {
  const provider = scriptProvider({ blocks: [new Error('rpc down')], logs: [[]] });
  const watcher = new SwapWatcher({ provider, pools: [v2Pool()], maxFailures: 2, reorgDepth: 0 });
  watcher.running = true;
  watcher.lastBlock = 1;

  const failures = [];
  watcher.on('failure', (f) => failures.push(f));
  const stops = [];
  watcher.on('stopped', (s) => stops.push(s));

  await watcher.pollOnce();
  assert.equal(watcher.running, true, 'first failure alone does not stop the watcher');
  await watcher.pollOnce();
  assert.equal(watcher.running, false, 'second failure reaches maxFailures');
  assert.equal(watcher.stopReason, 'circuit-breaker');
  assert.equal(watcher.status().failures, 2);
  assert.match(watcher.status().lastError, /rpc down/);
  assert.equal(failures.length, 2);
  assert.deepEqual(stops, [{ reason: 'circuit-breaker' }]);

  // A later successful poll would reset the counter, but the watcher is stopped.
  assert.equal(await watcher.pollOnce(), 0);
});

test('SwapWatcher validates its inputs', () => {
  assert.throws(() => new SwapWatcher({ provider: {}, pools: [v2Pool()] }), /getBlockNumber/);
  assert.throws(() => new SwapWatcher({ provider: { getBlockNumber() {}, getLogs() {} }, pools: [] }), /at least one pool/);
  assert.throws(() => new SwapWatcher({ provider: { getBlockNumber() {}, getLogs() {} }, pools: [{ address: '0x1' }] }), /address and version/);
});

// ---------------------------------------------------------------------------------------------
// PendingRouterWatcher

class FakeWsProvider {
  constructor() {
    this.handlers = new Map();
    this.txs = new Map();
    this.destroyed = false;
  }
  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(fn);
  }
  off(event, fn) {
    this.handlers.set(event, (this.handlers.get(event) || []).filter((f) => f !== fn));
  }
  async getBlockNumber() {
    return 1;
  }
  async getTransaction(hash) {
    return this.txs.get(hash) || null;
  }
  emitPending(hash) {
    for (const fn of this.handlers.get('pending') || []) fn(hash);
  }
  pendingCount() {
    return (this.handlers.get('pending') || []).length;
  }
  async destroy() {
    this.destroyed = true;
  }
}

test('PendingRouterWatcher reports pending transactions that target configured routers', async () => {
  const fake = new FakeWsProvider();
  const router = '0x5555555555555555555555555555555555555555';
  const other = '0x6666666666666666666666666666666666666666';
  fake.txs.set('0xhash1', { hash: '0xhash1', to: router, data: '0x38ed1739cafebabe', from: '0x7777777777777777777777777777777777777777' });
  fake.txs.set('0xhash2', { hash: '0xhash2', to: other, data: '0x38ed1739cafebabe' }); // wrong target
  fake.txs.set('0xhash3', { hash: '0xhash3', to: router, data: '0xdeadbeefcafebabe' }); // unknown selector
  fake.txs.set('0xhash4', null); // already dropped

  const watcher = new PendingRouterWatcher({
    wsUrl: 'wss://example.invalid/ws',
    routers: [router],
    providerFactory: () => fake,
    intervalMs: 50,
  });
  const candidates = [];
  watcher.on('candidate', (c) => candidates.push(c));

  await watcher.start();
  assert.equal(watcher.running, true);
  assert.equal(fake.pendingCount(), 1);

  fake.emitPending('0xhash1');
  fake.emitPending('0xhash1'); // duplicate hash is ignored
  fake.emitPending('0xhash2');
  fake.emitPending('0xhash3');
  fake.emitPending('0xhash4');
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].txHash, '0xhash1');
  assert.equal(candidates[0].method, 'V2 swapExactTokensForTokens');
  assert.equal(candidates[0].selector, '0x38ed1739');
  assert.equal(watcher.status().candidates, 1);

  await watcher.stop('test');
  assert.equal(watcher.running, false);
  assert.equal(fake.destroyed, true);
  assert.equal(fake.pendingCount(), 0, 'pending subscription removed on stop');
});

test('PendingRouterWatcher rejects missing configuration', () => {
  assert.throws(() => new PendingRouterWatcher({ routers: ['0x1'] }), /WebSocket URL/);
  assert.throws(() => new PendingRouterWatcher({ wsUrl: 'wss://x', routers: [] }), /router addresses/);
});
