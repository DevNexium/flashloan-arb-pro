'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  NETWORKS,
  DEFAULT_NETWORK,
  getNetwork,
  resolveRpc,
  maskRpcUrl,
  findDex,
  allDexes,
  enabledDexes,
  enabledV3Dexes,
  enabledVenues,
  assertDexEnabled,
  findToken,
  findPair,
} = require('../src/config');
const chain = require('../src/chain');
const real = require('../src/real');
const { DEFAULT_SCENARIOS, loadScenario } = require('../src/scenarios');
const { parseAmount, fmtAmount } = require('../src/format');
const { getAmountOut, flashPremium, findBestPlan, poolPrice } = require('../src/amm');

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

test('network configuration is internally consistent', () => {
  // Base is the default live target for the CLI and the desktop live-trading flow.
  assert.equal(DEFAULT_NETWORK, 'base');
  assert.ok(Object.keys(NETWORKS).length >= 4);

  // Verified live: Biswap and ApeSwap charge 20 bps (0.20%), PancakeSwap V2 25 bps, standard V2 forks 30 bps.
  const validDexFees = new Set([20, 25, 30]);
  for (const [key, net] of Object.entries(NETWORKS)) {
    assert.equal(net.id, key);
    assert.ok(Number.isInteger(net.chainId) && net.chainId > 0, `${key}: chainId`);
    assert.match(net.defaultRpc, /^https:\/\//, `${key}: defaultRpc must be https`);
    assert.match(net.explorerTx, /^https:\/\//);
    assert.match(net.explorerAddress, /^https:\/\/.+\/$/, `${key}: explorerAddress`);
    assert.match(net.explorerBlock, /^https:\/\/.+\/$/, `${key}: explorerBlock`);
    assert.ok(typeof net.explorerName === 'string' && net.explorerName.length > 0, `${key}: explorerName`);
    assert.ok(net.nativeSymbol.length > 0);
    assert.match(net.wrappedNative, ADDRESS_RE, `${key}: wrappedNative`);
    assert.notEqual(net.wrappedNative.toLowerCase(), ZERO_ADDRESS);

    // Aave
    assert.match(net.aave.pool, ADDRESS_RE, `${key}: aave.pool`);
    assert.match(net.aave.addressesProvider, ADDRESS_RE, `${key}: aave provider`);
    assert.notEqual(net.aave.pool.toLowerCase(), net.aave.addressesProvider.toLowerCase());
    assert.equal(net.aave.premiumBps, 5, `${key}: Aave V3 flash premium is 5 bps`);

    // Tokens: unique symbols, unique addresses per network, sane decimals, wrapped native configured.
    const tokenSymbols = Object.keys(net.tokens);
    const tokenAddresses = tokenSymbols.map((s) => net.tokens[s].address.toLowerCase());
    assert.equal(new Set(tokenAddresses).size, tokenAddresses.length, `${key}: duplicate token address`);
    for (const symbol of tokenSymbols) {
      const t = net.tokens[symbol];
      assert.match(t.address, ADDRESS_RE, `${key}/${symbol}: address`);
      assert.notEqual(t.address.toLowerCase(), ZERO_ADDRESS);
      assert.ok(Number.isInteger(t.decimals) && t.decimals >= 0 && t.decimals <= 18, `${key}/${symbol}: decimals`);
    }
    const wrappedSymbol = tokenSymbols.find((s) => net.tokens[s].address.toLowerCase() === net.wrappedNative.toLowerCase());
    assert.ok(wrappedSymbol, `${key}: wrappedNative must be one of the configured tokens`);
    assert.equal(net.tokens[wrappedSymbol].decimals, 18, `${key}: wrapped native must have 18 decimals`);

    // DEXes: unique ids/names/routers, known fee values.
    const dexIds = net.dexes.map((d) => d.id);
    const dexNames = net.dexes.map((d) => d.name.toLowerCase());
    const routers = net.dexes.map((d) => d.router.toLowerCase());
    assert.equal(new Set(dexIds).size, dexIds.length, `${key}: duplicate dex id`);
    assert.equal(new Set(dexNames).size, dexNames.length, `${key}: duplicate dex name`);
    assert.equal(new Set(routers).size, routers.length, `${key}: duplicate router`);
    assert.ok(allDexes(net).length >= 2, `${key}: at least two venues (V2 or V3) needed for two-pool arbitrage`);
    for (const dex of net.dexes) {
      assert.match(dex.router, ADDRESS_RE, `${key}/${dex.id}: router`);
      assert.notEqual(dex.router.toLowerCase(), ZERO_ADDRESS);
      assert.match(dex.factory, ADDRESS_RE, `${key}/${dex.id}: factory`);
      assert.notEqual(dex.factory.toLowerCase(), ZERO_ADDRESS);
      assert.ok(validDexFees.has(dex.feeBps), `${key}/${dex.id}: unexpected fee ${dex.feeBps}`);
      if (dex.enabled === false) {
        assert.ok(typeof dex.disabledReason === 'string' && dex.disabledReason.length > 20, `${key}/${dex.id}: disabledReason`);
      } else {
        assert.equal(typeof dex.enabled, 'undefined', `${key}/${dex.id}: enabled is only present when false`);
        assert.equal(typeof dex.disabledReason, 'undefined', `${key}/${dex.id}: disabledReason only on disabled DEXes`);
      }
    }
    // Every pair has at least one enabled DEX, and every disabled DEX records a reason.
    assert.ok(enabledDexes(net).length >= 1, `${key}: needs at least one enabled DEX`);
    for (const dex of net.dexes.filter((d) => d.enabled === false)) {
      assert.ok(typeof dex.disabledReason === 'string' && dex.disabledReason.length > 20, `${key}/${dex.id}: disabledReason`);
    }
    assert.ok(Number.isFinite(net.minPoolLiquidityUsd) && net.minPoolLiquidityUsd >= 0, `${key}: minPoolLiquidityUsd`);

    // Pairs: every configured pair resolves, has distinct tokens and enough DEXes to trade.
    assert.ok(net.pairs.length >= 1, `${key}: needs at least one pair`);
    for (const [base, quote] of net.pairs) {
      assert.ok(net.tokens[base], `${key}: pair base ${base} not in tokens`);
      assert.ok(net.tokens[quote], `${key}: pair quote ${quote} not in tokens`);
      assert.notEqual(base, quote);
    }
  }
});

test('V3 configuration is internally consistent and exposed through the DEX helpers', () => {
  const validTiers = new Set([100, 500, 2500, 3000, 10000]);
  for (const [key, net] of Object.entries(NETWORKS)) {
    assert.ok(net.v3 && Array.isArray(net.v3.dexes) && net.v3.dexes.length >= 1, `${key}: missing V3 config`);
    const v3Ids = net.v3.dexes.map((d) => d.id);
    assert.equal(new Set(v3Ids).size, v3Ids.length, `${key}: duplicate V3 id`);
    for (const dex of net.v3.dexes) {
      assert.equal(dex.version, 3, `${key}/${dex.id}: version`);
      assert.match(dex.router, ADDRESS_RE, `${key}/${dex.id}: router`);
      assert.match(dex.factory, ADDRESS_RE, `${key}/${dex.id}: factory`);
      assert.match(dex.quoter, ADDRESS_RE, `${key}/${dex.id}: quoter`);
      assert.ok(Array.isArray(dex.feeTiers) && dex.feeTiers.length > 0, `${key}/${dex.id}: feeTiers`);
      assert.equal(new Set(dex.feeTiers).size, dex.feeTiers.length, `${key}/${dex.id}: duplicate fee tier`);
      for (const fee of dex.feeTiers) {
        assert.ok(Number.isInteger(fee) && fee > 0 && fee < 1_000_000, `${key}/${dex.id}: fee ${fee}`);
        // The contract only accepts whole-bps V3 fees (fee / 100 = bps).
        assert.equal(fee % 100, 0, `${key}/${dex.id}: fee ${fee} is not a whole number of bps`);
        assert.ok(validTiers.has(fee), `${key}/${dex.id}: unverified fee tier ${fee}`);
      }
      if (dex.enabled === false) {
        assert.ok(typeof dex.disabledReason === 'string' && dex.disabledReason.length > 20, `${key}/${dex.id}: disabledReason`);
      }
    }
    assert.ok(enabledV3Dexes(net).length >= 1, `${key}: no enabled V3 DEX`);
    assert.equal(allDexes(net).length, net.dexes.length + net.v3.dexes.length);
    assert.equal(enabledVenues(net).length, enabledDexes(net).length + enabledV3Dexes(net).length);
    for (const dex of net.v3.dexes) {
      assert.equal(findDex(net, dex.id), dex, `${key}: findDex must expose ${dex.id}`);
    }
  }
  // The V2-only helper stays stable for the existing scanner/simulator.
  assert.deepEqual(enabledDexes(getNetwork('ethereum')).map((d) => d.id), ['uniswap-v2', 'sushiswap']);
  assert.deepEqual(enabledV3Dexes(getNetwork('ethereum')).map((d) => d.id), ['uniswap-v3', 'pancakeswap-v3']);
  assert.deepEqual(enabledVenues(getNetwork('ethereum')).map((d) => d.id), [
    'uniswap-v2',
    'sushiswap',
    'uniswap-v3',
    'pancakeswap-v3',
  ]);
  // Additional verified venues added for deeper multi-pool coverage.
  assert.equal(findDex(getNetwork('bsc'), 'pancakeswap-v3').feeTiers.includes(2500), true);
  assert.equal(findDex(getNetwork('bsc'), 'uniswap-v3').feeTiers.includes(3000), true);
  assert.equal(findDex(getNetwork('bsc'), 'sushiswap').feeBps, 30);
  assert.equal(findDex(getNetwork('bsc'), 'apeswap').feeBps, 20);
  assert.equal(findDex(getNetwork('polygon'), 'apeswap').feeBps, 20);
  assert.equal(findDex(getNetwork('arbitrum'), 'pancakeswap-v3').feeTiers.includes(2500), true);
  // New pairs resolve against verified Aave-listed tokens.
  assert.equal(findToken(getNetwork('ethereum'), 'LINK').decimals, 18);
  assert.equal(findToken(getNetwork('ethereum'), 'UNI').decimals, 18);
  assert.equal(findToken(getNetwork('ethereum'), 'CRV').decimals, 18);
  assert.equal(findToken(getNetwork('bsc'), 'CAKE').decimals, 18);
  assert.equal(findToken(getNetwork('arbitrum'), 'ARB').decimals, 18);
  assert.equal(findToken(getNetwork('arbitrum'), 'LINK').decimals, 18);
});

test('Balancer V2 configuration uses the verified canonical Vault and collector on every network', () => {
  const EXPECTED_VAULT = '0xba12222222228d8ba445958a75a0704d566bf2c8';
  const EXPECTED_COLLECTOR = '0xce88686553686da562ce7cea497ce749da109f9f';
  const seen = [];
  for (const [key, net] of Object.entries(NETWORKS)) {
    // Every configured network, including Base, uses the canonical Balancer V2 Vault.
    assert.ok(net.balancer, `${key}: missing balancer config`);
    assert.match(net.balancer.vault, ADDRESS_RE, `${key}: balancer.vault`);
    assert.match(net.balancer.protocolFeesCollector, ADDRESS_RE, `${key}: balancer.protocolFeesCollector`);
    assert.equal(net.balancer.vault.toLowerCase(), EXPECTED_VAULT, `${key}: unexpected Balancer Vault`);
    assert.equal(
      net.balancer.protocolFeesCollector.toLowerCase(),
      EXPECTED_COLLECTOR,
      `${key}: unexpected Balancer ProtocolFeesCollector`
    );
    assert.notEqual(
      net.balancer.vault.toLowerCase(),
      net.balancer.protocolFeesCollector.toLowerCase(),
      `${key}: Vault and collector must be distinct`
    );
    // Spread copies keep each network config independent.
    seen.push(net.balancer);
  }
  assert.equal(new Set(seen).size, seen.length);
  assert.notEqual(seen[0], seen[1]);
});

test('getNetwork normalises names and rejects unknown networks', () => {
  assert.equal(getNetwork('ethereum').chainId, 1);
  assert.equal(getNetwork('BSC').chainId, 56);
  assert.equal(getNetwork('Polygon').chainId, 137);
  assert.equal(getNetwork('arbitrum').chainId, 42161);
  assert.equal(getNetwork(undefined).id, DEFAULT_NETWORK);
  assert.equal(getNetwork('').id, DEFAULT_NETWORK);
  assert.throws(() => getNetwork('solana'), /Unknown network "solana".*ethereum, bsc, polygon, arbitrum/);
});

test('resolveRpc precedence: explicit override > RPC_URL > RPC_URL_<CHAIN> > default', () => {
  const saved = {};
  for (const k of ['RPC_URL', 'RPC_URL_ETHEREUM', 'RPC_URL_BSC']) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    const net = getNetwork('ethereum');
    assert.equal(resolveRpc(net), 'https://ethereum-rpc.publicnode.com');
    assert.equal(resolveRpc('bsc'), 'https://bsc-rpc.publicnode.com');
    assert.equal(resolveRpc('arbitrum'), 'https://arbitrum-one-rpc.publicnode.com');
    assert.equal(resolveRpc('polygon'), 'https://polygon-bor-rpc.publicnode.com');

    process.env.RPC_URL_ETHEREUM = 'https://eth.example';
    assert.equal(resolveRpc(net), 'https://eth.example');
    assert.equal(resolveRpc('bsc'), 'https://bsc-rpc.publicnode.com');

    process.env.RPC_URL = 'https://global.example';
    assert.equal(resolveRpc(net), 'https://global.example');

    assert.equal(resolveRpc(net, 'https://explicit.example'), 'https://explicit.example');
    assert.equal(resolveRpc('bsc', 'https://explicit.example'), 'https://explicit.example');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('maskRpcUrl hides API-key paths, credentials and query parameters', () => {
  const masked = maskRpcUrl('https://user:pass@example.test/v2/secret-key?token=private,https://public.example/');
  assert.equal(masked, 'https://example.test/•••, https://public.example');
  assert.equal(masked.includes('secret-key'), false);
  assert.equal(masked.includes('private'), false);
});

test('findDex / findToken / findPair', () => {
  const eth = getNetwork('ethereum');
  assert.equal(findDex(eth, 'uniswap-v2').name, 'Uniswap V2');
  assert.equal(findDex(eth, 'SushiSwap').id, 'sushiswap');
  assert.equal(findDex(getNetwork('bsc'), 'pancakeswap-v2').feeBps, 25);
  assert.equal(findDex(getNetwork('bsc'), 'biswap').feeBps, 20);
  assert.throws(() => findDex(eth, 'curve'), /Unknown DEX "curve" on ethereum/);
  // Disabled DEXes are excluded from the scanner and rejected when explicitly selected.
  assert.deepEqual(enabledDexes(eth).map((d) => d.id), ['uniswap-v2', 'sushiswap']);
  assert.equal(findDex(eth, 'shibaswap').enabled, false);
  assert.throws(() => assertDexEnabled(eth, findDex(eth, 'shibaswap')), /ShibaSwap is disabled on ethereum/);
  assert.throws(() => assertDexEnabled(getNetwork('bsc'), findDex(getNetwork('bsc'), 'bakery')), /BakerySwap is disabled/);
  assert.throws(() => assertDexEnabled(getNetwork('arbitrum'), findDex(getNetwork('arbitrum'), 'camelot')), /Camelot is disabled/);
  assert.equal(assertDexEnabled(eth, findDex(eth, 'uniswap-v2')).id, 'uniswap-v2');
  // Camelot is documented as non-standard, and its router lacks the standard V2 selector.
  assert.match(findDex(getNetwork('arbitrum'), 'camelot').disabledReason, /no swapExactTokensForTokens/);

  assert.deepEqual(findToken(eth, 'weth'), { symbol: 'WETH', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 });
  assert.equal(findToken(getNetwork('polygon'), 'usdc').decimals, 6);
  assert.throws(() => findToken(eth, 'DOGE'), /Unknown token "DOGE" on ethereum/);

  const pair = findPair(eth, 'WETH/USDC');
  assert.equal(pair.base.symbol, 'WETH');
  assert.equal(pair.quote.symbol, 'USDC');
  assert.throws(() => findPair(eth, 'WETH'), /Invalid pair/);
  assert.throws(() => findPair(eth, 'WETH/'), /Invalid pair/);
  assert.throws(() => findPair(eth, 'WETH/NOPE'), /Unknown token/);
});

test('Base network and the stablecoin bridge pairs are configured for multi-hop cycles', () => {
  const base = getNetwork('base');
  assert.equal(base.chainId, 8453);
  assert.equal(base.wrappedNative.toLowerCase(), '0x4200000000000000000000000000000000000006');
  assert.equal(base.aave.premiumBps, 5);
  // Base uses the canonical Balancer V2 Vault like every other configured network.
  assert.equal(base.balancer.vault.toLowerCase(), '0xba12222222228d8ba445958a75a0704d566bf2c8');
  assert.equal(base.balancer.protocolFeesCollector.toLowerCase(), '0xce88686553686da562ce7cea497ce749da109f9f');
  assert.deepEqual(base.pairs, [
    ['WETH', 'USDC'],
    ['WETH', 'CBBTC'],
    ['USDC', 'CBBTC'],
    ['WETH', 'CBETH'],
    ['USDC', 'EURC'],
  ]);
  assert.equal(base.minPoolLiquidityUsd, 10000);
  // One audited V2 venue plus two V3 factories: three venues in total, all enabled.
  assert.equal(enabledDexes(base).length, 1);
  assert.equal(enabledV3Dexes(base).length, 2);
  assert.ok(enabledVenues(base).length >= 3);
  // Every configured token resolves and the cycle's legs are all tradable pairs.
  for (const key of ['WETH', 'USDC', 'CBBTC', 'CBETH', 'EURC']) assert.ok(findToken(base, key), `token ${key}`);
  assert.equal(findToken(base, 'CBETH').decimals, 18);
  assert.equal(findToken(base, 'EURC').decimals, 6);
  for (const route of [['WETH', 'USDC'], ['USDC', 'CBBTC'], ['CBBTC', 'WETH'], ['WETH', 'CBETH'], ['USDC', 'EURC']]) {
    assert.ok(findPair(base, route.join('/')), `pair ${route.join('/')}`);
  }

  // Stablecoin bridge pairs close a wrapped-native triangle on every market (verified live:
  // pools above the $10k floor, except Polygon's single-venue USDC/USDT which still works as a
  // cycle bridge hop).
  const bridges = {
    ethereum: 'USDC/USDT',
    bsc: 'USDC/USDT',
    polygon: 'USDC/USDT',
    arbitrum: 'USDC/USDT',
    sepolia: 'WETH/USDT',
  };
  for (const [id, label] of Object.entries(bridges)) {
    const pair = findPair(getNetwork(id), label);
    assert.ok(pair, `${id}: bridge pair ${label}`);
    assert.ok(pair.base.address && pair.quote.address, `${id}: ${label} addresses`);
  }
});

test('built-in scenarios reference configured tokens and produce a profitable first trade', () => {
  for (const [networkName, net] of Object.entries(NETWORKS)) {
    const raw = DEFAULT_SCENARIOS[networkName];
    assert.ok(raw, `${networkName}: missing default scenario`);
    assert.ok(net.tokens[raw.tokenX], `${networkName}: scenario tokenX not configured`);
    assert.ok(net.tokens[raw.tokenY], `${networkName}: scenario tokenY not configured`);
    assert.ok(raw.pools.length >= 2);
    for (const p of raw.pools) {
      assert.ok(p.name && Number.isInteger(p.feeBps));
      assert.ok(Number(p.reserveX) > 0 && Number(p.reserveY) > 0);
    }

    const s = loadScenario(networkName);
    assert.equal(s.networkId, networkName);
    assert.equal(s.tokenX.decimals, net.tokens[raw.tokenX].decimals);
    assert.equal(s.tokenY.decimals, net.tokens[raw.tokenY].decimals);
    assert.equal(s.pools.length, raw.pools.length);
    assert.equal(s.fromFile, false);

    const plan = findBestPlan({ pools: s.pools, direction: 'X', premiumBps: s.premiumBps, maxAmount: s.maxFlash }).plan;
    assert.ok(plan, `${networkName}: scenario should offer an arbitrage`);
    assert.ok(plan.netProfit > 0n, `${networkName}: modelled profit should be positive`);
    // The flash loan size must be capped by the scenario limit and stay tiny vs. pool reserves.
    assert.ok(plan.amountIn <= s.maxFlash);
    assert.ok(plan.amountIn * 10n < s.pools[0].reserveX, `${networkName}: borrow should be small vs. pool reserves`);
  }
});

test('parseAmount / fmtAmount round-trip without floating point loss', () => {
  assert.equal(parseAmount('1', 18), 10n ** 18n);
  assert.equal(parseAmount('1.5', 6), 1_500_000n);
  assert.equal(parseAmount('0.000000000000000001', 18), 1n);
  assert.equal(parseAmount(2, 18), 2n * 10n ** 18n);
  assert.equal(parseAmount(12345678901234567890n, 18), 12345678901234567890n * 10n ** 18n);
  // Malformed and negative amounts are rejected with a clear message naming the field.
  assert.throws(() => parseAmount('', 18, 'amount'), /Invalid amount/);
  assert.throws(() => parseAmount('abc', 18, 'amount'), /Invalid amount/);
  assert.throws(() => parseAmount('-1', 18, 'min-profit'), /Invalid min-profit "-1"/);
  assert.throws(() => parseAmount('.5', 6, 'amount'), /Invalid amount/);
  assert.throws(() => parseAmount('1.', 6, 'amount'), /Invalid amount/);
  assert.throws(() => parseAmount('1.1234567', 6, 'amount'), /Invalid amount "1.1234567" for 6 decimals/);
  assert.throws(() => parseAmount('1e6', 18, 'amount'), /Invalid amount/);

  assert.equal(fmtAmount(1_500_000n, 6), '1.5');
  assert.equal(fmtAmount(10n ** 18n, 18), '1');
  assert.equal(fmtAmount(0n, 6), '0');
  assert.equal(fmtAmount(1n, 18, { maxFrac: 4 }), '0');
  assert.equal(fmtAmount(123_456_789n, 6, { maxFrac: 2 }), '123.45');
  assert.equal(fmtAmount(1_234_567n * 10n ** 18n, 18, { maxFrac: 2 }), '1,234,567');
  assert.equal(fmtAmount(-5n, 0), '-5');
  assert.equal(fmtAmount(parseAmount('12.3456789', 18), 18), '12.345678', 'default maxFrac is 6');
});

test('fee and rounding invariants shared by simulator and contract maths', () => {
  // Uniswap V2 getAmountOut floor division can never exceed the constant-product invariant
  // and is monotonic non-decreasing in input size.
  const rIn = 5_000n * 10n ** 18n;
  const rOut = 15_000_000n * 10n ** 6n;
  let prev = 0n;
  for (const amt of [1n, 10n ** 6n, 10n ** 15n, 10n ** 18n, 10n ** 20n, 10n ** 24n]) {
    const out = getAmountOut(amt, rIn, rOut, 30);
    assert.ok(out >= prev, 'monotonic');
    prev = out;
    // (rIn + amt*0.997) * (rOut - out) >= rIn * rOut  -> pool never loses value
    const amtWithFee = (amt * 9970n) / 10000n;
    assert.ok((rIn + amtWithFee) * (rOut - out) >= rIn * rOut, 'constant product holds');
    assert.ok(out < rOut, 'cannot drain reserve');
  }
  // Flash premium is always rounded in favour of the pool (up), and zero for zero.
  for (let amt = 0n; amt < 200n; amt += 1n) {
    const p = flashPremium(amt, 5);
    assert.ok(p * 10000n >= amt * 5n);
    assert.ok(p * 10000n < amt * 5n + 10000n);
  }
  // poolPrice is invariant to scaling both reserves by the same factor.
  const a = poolPrice({ reserveX: 1000n * 10n ** 18n, reserveY: 3_000_000n * 10n ** 6n }, 18, 6);
  const b = poolPrice({ reserveX: 7n * 1000n * 10n ** 18n, reserveY: 7n * 3_000_000n * 10n ** 6n }, 18, 6);
  assert.ok(Math.abs(a - b) < 1e-9);
});

test('pool USD liquidity classification uses 8-decimal oracle prices and respects the threshold', () => {
  const pair = findPair(getNetwork('ethereum'), 'WETH/USDC');
  const prices = new Map([
    [pair.base.address.toLowerCase(), 300_000_000_000n], // $3000.00000000
    [pair.quote.address.toLowerCase(), 100_000_000n], // $1.00000000
  ]);
  const pool = { reserveX: 100n * 10n ** 18n, reserveY: 100_000n * 10n ** 6n }; // $300k + $100k = $400k
  assert.equal(chain.poolLiquidityUsd(pool, pair, prices), 400_000n * 10n ** 8n);

  // $10,000 threshold expressed in 8-decimal USD
  const threshold = 10_000n * 10n ** 8n;
  const pass = real.classifyPoolLiquidity(pool, pair, prices, threshold);
  assert.equal(pass.known, true);
  assert.equal(pass.passes, true);
  assert.equal(pass.liquidityUsd, 400_000n * 10n ** 8n);

  const dust = { reserveX: 10n ** 15n, reserveY: 2_000n * 10n ** 6n }; // $0.003 + $2,000 = ~$2,000
  const fail = real.classifyPoolLiquidity(dust, pair, prices, threshold);
  assert.equal(fail.known, true);
  assert.equal(fail.passes, false);
  assert.ok(fail.liquidityUsd < threshold);

  // Missing prices: do not silently drop the pool; caller reports the filter as unavailable.
  const unknown = real.classifyPoolLiquidity(pool, pair, new Map(), threshold);
  assert.deepEqual(unknown, { liquidityUsd: null, known: false, passes: true });

  // Default threshold comes from network config, can be overridden, and rejects bad overrides.
  const eth = getNetwork('ethereum');
  assert.equal(real.resolveMinLiquidity(eth), 10000);
  assert.equal(real.resolveMinLiquidity(eth, 2500), 2500);
  assert.equal(real.resolveMinLiquidity(eth, 0), 0);
  assert.equal(real.resolveMinLiquidity(getNetwork('sepolia')), 0);
  assert.throws(() => real.resolveMinLiquidity(eth, -1), /non-negative/);
  assert.throws(() => real.resolveMinLiquidity(eth, 'abc'), /non-negative/);
});

test('provider candidates are ranked by expected net profit in quote units with stable ties', () => {
  const aaveWin = {
    direction: 'X',
    flashAsset: { symbol: 'WETH' },
    provider: { id: 'aave', label: 'Aave V3' },
    quoteValue: 100n,
  };
  const balWin = {
    direction: 'X',
    flashAsset: { symbol: 'WETH' },
    provider: { id: 'balancer', label: 'Balancer V2' },
    quoteValue: 101n,
  };
  // Positive plan in the other direction/heuristic units wins, regardless of provider order.
  assert.equal(real.selectBestCandidate([aaveWin, balWin]), balWin);
  assert.equal(real.selectBestCandidate([balWin, aaveWin]), balWin);
  // Equal expected profit keeps the first candidate (Aave was pushed first), never throws on ties.
  const tie = { ...aaveWin };
  assert.equal(real.selectBestCandidate([aaveWin, tie]), aaveWin);
  // No-plan candidates carry -Infinity and sort behind any real plan (even a negative one).
  const noPlanBal = { ...balWin, quoteValue: -Infinity };
  const lossAave = { ...aaveWin, quoteValue: -5n };
  assert.equal(real.selectBestCandidate([noPlanBal, lossAave]), lossAave);
  assert.equal(real.selectBestCandidate([noPlanBal, { ...noPlanBal }]), noPlanBal);
  assert.throws(() => real.selectBestCandidate([]), /at least one candidate/);
});

test('chain.getFeeInfo detects EIP-1559 vs legacy chains and enforces a valid maxFee floor', async () => {
  const legacyProvider = {
    getFeeData: async () => ({ gasPrice: 50_000_000n, maxFeePerGas: null, maxPriorityFeePerGas: null }),
    getBlock: async () => ({ number: 1, timestamp: 100, baseFeePerGas: 0n }),
  };
  assert.deepEqual(await chain.getFeeInfo(legacyProvider), {
    eip1559: false,
    gasPrice: 50_000_000n,
    maxFeePerGas: null,
    maxPriorityFeePerGas: null,
    baseFeePerGas: 0n,
  });

  // Pre-London block without baseFeePerGas is also legacy.
  const preLondon = {
    getFeeData: async () => ({ gasPrice: 7n, maxFeePerGas: null, maxPriorityFeePerGas: null }),
    getBlock: async () => ({ number: 1, timestamp: 100 }),
  };
  assert.equal((await chain.getFeeInfo(preLondon)).eip1559, false);
  assert.equal((await chain.getFeeInfo(preLondon)).gasPrice, 7n);

  // EIP-1559 with sane RPC values: cost guards use maxFeePerGas (conservative).
  const eip = {
    getFeeData: async () => ({ gasPrice: 20n, maxFeePerGas: 414_000_000n, maxPriorityFeePerGas: 10_962n }),
    getBlock: async () => ({ number: 2, timestamp: 100, baseFeePerGas: 207_000_000n }),
  };
  let info = await chain.getFeeInfo(eip);
  assert.deepEqual(info, {
    eip1559: true,
    gasPrice: 414_000_000n,
    maxFeePerGas: 414_000_000n,
    maxPriorityFeePerGas: 10_962n,
    baseFeePerGas: 207_000_000n,
  });

  // An RPC maxFee below base+priority is bumped so the type-2 tx would be valid.
  const tooLow = {
    getFeeData: async () => ({ gasPrice: 1n, maxFeePerGas: 100n, maxPriorityFeePerGas: 50n }),
    getBlock: async () => ({ baseFeePerGas: 100n }),
  };
  info = await chain.getFeeInfo(tooLow);
  assert.equal(info.maxFeePerGas, 250n); // 2 * baseFee + priority
  assert.equal(info.gasPrice, 250n);

  // Missing priority fee falls back to 10% of base fee; missing maxFee uses 2*base + priority.
  const sparse = {
    getFeeData: async () => ({ gasPrice: 1n, maxFeePerGas: null, maxPriorityFeePerGas: null }),
    getBlock: async () => ({ baseFeePerGas: 1000n }),
  };
  info = await chain.getFeeInfo(sparse);
  assert.equal(info.maxPriorityFeePerGas, 100n);
  assert.equal(info.maxFeePerGas, 2100n);

  // An already-read latest block avoids a second getBlock call.
  let blockCalls = 0;
  const cached = {
    getFeeData: async () => ({ maxFeePerGas: 300n, maxPriorityFeePerGas: 2n }),
    getBlock: async () => {
      blockCalls += 1;
      return { baseFeePerGas: 200n };
    },
  };
  info = await chain.getFeeInfo(cached, { baseFeePerGas: 150n });
  assert.equal(info.baseFeePerGas, 150n);
  assert.equal(info.maxFeePerGas, 300n);
  assert.equal(blockCalls, 0);
});

test('chain.pinProviderToBlock forces contract reads to use the scan snapshot', async () => {
  let observed;
  const provider = {
    call: async (transaction) => {
      observed = transaction;
      return '0x';
    },
  };
  chain.pinProviderToBlock(provider, 123456);
  await provider.call({ to: '0x0000000000000000000000000000000000000001', blockTag: 'latest' });
  assert.equal(observed.blockTag, '0x1e240');
  // The helper's return value releases the snapshot before a current-state preflight.
  const restoreProvider = {
    call: async (transaction) => { observed = transaction; return '0x'; },
  };
  const restore = chain.pinProviderToBlock(restoreProvider, 123456);
  restore();
  await restoreProvider.call({ blockTag: 'latest' });
  assert.equal(observed.blockTag, 'latest');
});

test('chain.createProvider times out a stalled RPC connection promptly with a useful error', async () => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      chain.createProvider(getNetwork('ethereum'), `http://127.0.0.1:${port}`, 100),
      /RPC request timed out after 0\.1s/
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('scan timeout accepts configured milliseconds and rejects unsafe values', () => {
  assert.equal(real.configuredScanTimeout(120000), 120000);
  assert.equal(real.configuredScanTimeout(5000), 5000);
  assert.throws(() => real.configuredScanTimeout(999), /1000 to 600000/);
  assert.throws(() => real.configuredScanTimeout('not-a-number'), /1000 to 600000/);
});

test('multicall read failures return null so callers can fall back to individual RPC calls', async () => {
  const { ethers } = require('ethers');
  const result = await chain.multicallRead({ call: async () => { throw new Error('multicall unavailable'); } }, [
    { target: '0x0000000000000000000000000000000000000001', iface: new ethers.Interface(['function value() view returns (uint256)']), method: 'value' },
  ]);
  assert.equal(result, null);
});

test('createProvider fails over across healthy chain-matched RPC endpoints', async () => {
  const requests = [0, 0];
  const makeServer = (index) => http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    requests[index] += 1;
    if (index === 0 && requests[index] > 1) {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, error: { code: -32005, message: 'rate limit' } }));
      return;
    }
    const result = payload.method === 'eth_chainId' ? '0x1' : '0x100';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
  });
  const servers = [makeServer(0), makeServer(1)];
  await Promise.all(servers.map((server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))));
  const urls = servers.map((server) => `http://127.0.0.1:${server.address().port}`);
  try {
    const provider = await chain.createProvider(getNetwork('ethereum'), urls.join(','), 1000);
    assert.equal(await provider.getBlockNumber(), 256);
    assert.ok(requests[1] >= 2, 'fallback endpoint must serve the post-health request');
    await provider.destroy();
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); })));
  }
});

test('convertGasToAsset prices gas 1:1 for wrapped native and via live V2/V3 DEX quotes otherwise', async () => {
  const eth = getNetwork('ethereum');
  const pair = findPair(eth, 'WETH/USDC');
  const weth = findToken(eth, 'WETH');
  const usdc = findToken(eth, 'USDC');
  const usdt = findToken(eth, 'USDT');
  const gas = 1_000_000_000_000_000n; // 0.001 WETH of gas
  const provider = {}; // never used for wrapped-native / V2 paths

  // Wrapped-native borrow: 1:1, no quote needed.
  const native = await real.convertGasToAsset({ provider, network: eth, pair, pools: [], asset: weth, gasCostWei: gas });
  assert.deepEqual(native, { amount: gas, source: 'wrapped-native', error: null });

  // Zero gas always converts to zero, even for an unrelated non-native asset.
  const zero = await real.convertGasToAsset({ provider, network: eth, pair, pools: [], asset: usdc, gasCostWei: 0n });
  assert.deepEqual(zero, { amount: 0n, source: 'zero-gas', error: null });

  // V2 pools: the deepest pool (by liquidityUsd) is quoted and the shallow pool is not used.
  const shallow = {
    name: 'shallow', version: 2, dexId: 'shallow', feeBps: 30,
    reserveX: 10n * 10n ** 18n, reserveY: 30_000n * 10n ** 6n, liquidityUsd: 10_000n,
  };
  const deep = {
    name: 'deep', version: 2, dexId: 'deep', feeBps: 30,
    reserveX: 1_000n * 10n ** 18n, reserveY: 3_000_000n * 10n ** 6n, liquidityUsd: 5_000_000n,
  };
  const deepQuote = getAmountOut(gas, deep.reserveX, deep.reserveY, deep.feeBps);
  const shallowQuote = getAmountOut(gas, shallow.reserveX, shallow.reserveY, shallow.feeBps);
  assert.notEqual(deepQuote, shallowQuote, 'test fixture pools must produce different quotes');
  const v2 = await real.convertGasToAsset({ provider, network: eth, pair, pools: [shallow, deep], asset: usdc, gasCostWei: gas });
  assert.deepEqual(v2, { amount: deepQuote, source: 'dex-quote', error: null });

  // Wrapped native on the quote side: reserves are read with the right token orientation.
  const reversedPair = { base: usdc, quote: weth, baseAddress: usdc.address, quoteAddress: weth.address };
  const reversedPool = {
    name: 'reversed', version: 2, feeBps: 30,
    reserveX: deep.reserveY, // USDC
    reserveY: deep.reserveX, // WETH
    liquidityUsd: 5_000_000n,
  };
  const reversed = await real.convertGasToAsset({
    provider, network: eth, pair: reversedPair, pools: [reversedPool], asset: usdc, gasCostWei: gas,
  });
  assert.deepEqual(reversed, { amount: deepQuote, source: 'dex-quote', error: null });

  // V3 pool: quoted through QuoterV2 with the pool's fee tier and wrapped-native input.
  const v3Pool = {
    name: 'v3-500', version: 3, dexId: 'uniswap-v3', fee: 500, feeBps: 5,
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', liquidityUsd: 9_000_000n,
  };
  const quoteCalls = [];
  const quoteV3 = async (args) => {
    quoteCalls.push(args);
    return 1_234_567n;
  };
  const v3 = await real.convertGasToAsset({
    provider, network: eth, pair, pools: [deep, v3Pool], asset: usdc, gasCostWei: gas, quoteV3,
  });
  assert.deepEqual(v3, { amount: 1_234_567n, source: 'dex-quote', error: null });
  assert.equal(quoteCalls.length, 1);
  assert.equal(quoteCalls[0].provider, provider);
  assert.equal(quoteCalls[0].quoter, v3Pool.quoter);
  assert.equal(quoteCalls[0].tokenIn.toLowerCase(), eth.wrappedNative.toLowerCase());
  assert.equal(quoteCalls[0].tokenOut.toLowerCase(), usdc.address.toLowerCase());
  assert.equal(quoteCalls[0].amountIn, gas);
  assert.equal(quoteCalls[0].fee, 500);

  // If the deepest V3 quote fails, the next pool (V2) is tried and used.
  const fallback = await real.convertGasToAsset({
    provider, network: eth, pair, pools: [v3Pool, deep], asset: usdc, gasCostWei: gas,
    quoteV3: async () => {
      throw new Error('quoter reverted');
    },
  });
  assert.deepEqual(fallback, { amount: deepQuote, source: 'dex-quote', error: null });

  // Every quote failing or zero means gas could not be priced; callers must not net it.
  const failed = await real.convertGasToAsset({
    provider, network: eth, pair, pools: [v3Pool], asset: usdc, gasCostWei: gas,
    quoteV3: async () => 0n,
  });
  assert.equal(failed.amount, null);
  assert.equal(failed.source, null);
  assert.match(failed.error, /rounded to 0 USDC/);

  // Pair without a wrapped-native pool cannot price gas in the borrowed asset.
  const noNativePair = { base: usdc, quote: usdt };
  const noNative = await real.convertGasToAsset({ provider, network: eth, pair: noNativePair, pools: [deep], asset: usdc, gasCostWei: gas });
  assert.equal(noNative.amount, null);
  assert.match(noNative.error, /no wrapped-native \(ETH\) pool/);

  // Borrowed asset must be the non-wrapped side of the pair.
  const wrongAsset = await real.convertGasToAsset({ provider, network: eth, pair, pools: [deep], asset: usdt, gasCostWei: gas });
  assert.equal(wrongAsset.amount, null);
  assert.match(wrongAsset.error, /not the non-wrapped side/);

  // Empty reserves fail over cleanly to "could not be quoted".
  const empty = await real.convertGasToAsset({
    provider, network: eth, pair, pools: [{ ...deep, reserveX: 0n }], asset: usdc, gasCostWei: gas,
  });
  assert.equal(empty.amount, null);
  assert.match(empty.error, /empty reserves/);

  await assert.rejects(
    () => real.convertGasToAsset({ provider, network: eth, pair, pools: [deep], asset: usdc, gasCostWei: -1n }),
    /non-negative/
  );
});
