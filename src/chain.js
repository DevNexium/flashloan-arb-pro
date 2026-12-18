'use strict';

/**
 * Live-chain helpers (read-only reads + guarded transaction sending) built on ethers v6.
 */

const { ethers } = require('ethers');
const { resolveRpc, resolveRpcList } = require('./config');
const { balancerFlashFee } = require('./amm');

const V2_ROUTER_ABI = [
  'function factory() view returns (address)',
  'function WETH() view returns (address)',
];
const V2_FACTORY_ABI = ['function getPair(address tokenA, address tokenB) view returns (address)'];
const V2_PAIR_ABI = [
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
];
const V3_FACTORY_ABI = [
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)',
  'function feeAmountTickSpacing(uint24 fee) view returns (int24)',
];
const V3_POOL_ABI = [
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
];
const V3_ROUTER_ABI = [
  'function factory() view returns (address)',
  'function WETH() view returns (address)',
];
const QUOTER_V2_ABI = [
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
];
const Q96 = 1n << 96n;
const ERC20_ABI = [
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];
const AAVE_POOL_ABI = ['function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)'];
const AAVE_ADDRESSES_PROVIDER_ABI = ['function getPriceOracle() view returns (address)'];
const AAVE_ORACLE_ABI = [
  'function BASE_CURRENCY() view returns (address)',
  'function BASE_CURRENCY_UNIT() view returns (uint256)',
  'function getAssetPrice(address asset) view returns (uint256)',
];
const BALANCER_VAULT_ABI = ['function getProtocolFeesCollector() view returns (address)'];
const BALANCER_FEES_COLLECTOR_ABI = [
  'function getFlashLoanFeePercentage() view returns (uint256)',
  'function vault() view returns (address)',
];
const BALANCER_MAX_FLASH_FEE = 10n ** 16n; // Balancer V2 caps the flash-loan fee at 1% (1e18 fixed point)
const USD_PRICE_UNIT = 100000000n; // Aave V3 oracles on the configured markets use 8-decimal USD
// Built-in private submission endpoint for Ethereum mainnet (Flashbots Protect). It accepts signed
// raw transactions and does not expose them to the public mempool. Override with
// PRIVATE_RPC_URL_ETHEREUM / PRIVATE_RPC_URL_1; `real run --execute --public` opts back into the
// public RPC explicitly.
const FLASHBOTS_PROTECT_URL = 'https://rpc.flashbots.net';
const DEFAULT_RECEIPT_TIMEOUT_MS = 180000;
const PRIVATE_RPC_TIMEOUT_MS = 30000;
const RPC_REQUEST_TIMEOUT_MS = 20000;
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_ABI = ['function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[] returnData)'];

/** Uses canonical Multicall3 when available; null entries represent per-call failures. */
async function multicallRead(provider, calls) {
  if (!Array.isArray(calls) || !calls.length) return [];
  try {
    const mc = new ethers.Contract(MULTICALL3, MULTICALL3_ABI, provider);
    const encoded = calls.map((c) => ({ target: c.target, allowFailure: true, callData: c.iface.encodeFunctionData(c.method, c.args || []) }));
    const raw = await mc.aggregate3.staticCall(encoded);
    return raw.map((entry, i) => {
      if (!entry.success) return null;
      try { return calls[i].iface.decodeFunctionResult(calls[i].method, entry.returnData); } catch { return null; }
    });
  } catch {
    return null;
  }
}

/** Connects to the RPC and refuses to continue if it serves a different chain than expected. */
async function createProvider(network, rpcOverride, timeoutMs = RPC_REQUEST_TIMEOUT_MS) {
  const urls = resolveRpcList(network, rpcOverride);
  const failures = [];
  const healthy = [];
  for (const rpc of urls) {
   let provider;
   try {
    const healthStarted = Date.now();
    const request = new ethers.FetchRequest(rpc);
    request.timeout = timeoutMs;
    provider = new ethers.JsonRpcProvider(request, network.chainId, { staticNetwork: true });
    const chainIdHex = await provider.send('eth_chainId', []);
    const chainId = Number(BigInt(chainIdHex));
    if (chainId !== network.chainId) {
      throw new Error(`RPC serves chain ${chainId}, but "${network.id}" expects chain ${network.chainId}.`);
    }
    healthy.push({ provider, latencyMs: Date.now() - healthStarted });
   } catch (err) {
    const msg = String(err && (err.shortMessage || err.message) || 'RPC unavailable');
    failures.push(/timeout/i.test(msg) ? `request timed out after ${timeoutMs / 1000}s` : msg.replace(/https?:\/\/\S+/g, '[RPC]'));
   }
  }
  if (healthy.length) {
    healthy.sort((a, b) => a.latencyMs - b.latencyMs);
    const provider = healthy[0].provider;
    provider.rpcLatencyMs = healthy[0].latencyMs;
    provider.rpcCalls = 0;
    const performers = healthy.map(({ provider: candidate }) => candidate._perform.bind(candidate));
    provider._perform = async (req) => {
      let lastError;
      for (let endpointIndex = 0; endpointIndex < performers.length; endpointIndex += 1) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try { provider.rpcCalls += 1; return await performers[endpointIndex](req); }
          catch (err) {
            lastError = err;
            const msg = String(err && (err.shortMessage || err.message) || '');
            if (!(/429|rate.?limit|timeout|temporar|network|server error/i.test(msg))) throw err;
            if (attempt < 2) {
              const delay = Math.min(1600, 200 * (2 ** attempt)) + Math.floor(Math.random() * 150);
              await new Promise((resolve) => setTimeout(resolve, delay));
            }
          }
        }
      }
      throw lastError;
    };
    return provider;
  }
  if (urls.length === 1 && failures[0] && /timed?\s*out|timeout/i.test(failures[0])) {
    throw new Error(`RPC request timed out after ${timeoutMs / 1000}s. Check your internet connection or configure a responsive RPC_URL for ${network.id}.`);
  }
  if (failures.some((x) => /timed?\s*out|timeout/i.test(x))) {
    throw new Error(`All ${urls.length} RPC endpoint(s) timed out or were unavailable for ${network.id}. Set RPC_URL_${network.id.toUpperCase()} to one or more responsive URLs, separated by commas.`);
  }
  throw new Error(`Could not connect to a correctly configured RPC for ${network.id}: ${failures.join('; ')}`);
}

function createWallet(provider, privateKey) {
  const key = String(privateKey || '').trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('PRIVATE_KEY is missing or malformed (expected 0x + 64 hex characters)');
  }
  return new ethers.Wallet(key, provider);
}

/** Reads a V2 pair's reserves normalised to (tokenX, tokenY). Returns null if the pair does not exist. */
async function fetchPoolReserves(provider, dex, tokenX, tokenY, factoryCache) {
  const cacheKey = dex.router.toLowerCase();
  let factoryAddress = factoryCache ? factoryCache.get(cacheKey) : undefined;
  if (!factoryAddress) {
    const onchainFactory = await new ethers.Contract(dex.router, V2_ROUTER_ABI, provider).factory();
    if (!onchainFactory || onchainFactory === ethers.ZeroAddress) {
      throw new Error(`${dex.name}: router.factory() returned no address`);
    }
    if (dex.factory && onchainFactory.toLowerCase() !== dex.factory.toLowerCase()) {
      throw new Error(
        `${dex.name}: configured factory ${dex.factory} does not match router.factory() ${onchainFactory}`
      );
    }
    factoryAddress = onchainFactory;
    if (factoryCache) factoryCache.set(cacheKey, factoryAddress);
  }
  const pairAddress = await new ethers.Contract(factoryAddress, V2_FACTORY_ABI, provider).getPair(tokenX.address, tokenY.address);
  if (!pairAddress || pairAddress === ethers.ZeroAddress) return null;

  const pair = new ethers.Contract(pairAddress, V2_PAIR_ABI, provider);
  const pairIface = new ethers.Interface(V2_PAIR_ABI);
  const batched = await multicallRead(provider, [
    { target: pairAddress, iface: pairIface, method: 'getReserves' },
    { target: pairAddress, iface: pairIface, method: 'token0' },
  ]);
  const [reserves, token0] = batched && batched[0] && batched[1]
    ? [batched[0], batched[1][0]]
    : await Promise.all([pair.getReserves(), pair.token0()]);
  const [r0, r1] = reserves;
  if (r0 === 0n || r1 === 0n) return null;
  const xIsToken0 = token0.toLowerCase() === tokenX.address.toLowerCase();
  return {
    name: dex.name,
    dexId: dex.id,
    router: dex.router,
    factory: factoryAddress,
    feeBps: dex.feeBps,
    pair: pairAddress,
    reserveX: xIsToken0 ? r0 : r1,
    reserveY: xIsToken0 ? r1 : r0,
  };
}

/**
 * Computes the human-unit price of tokenX in tokenY from a V3 pool's sqrtPriceX96.
 * sqrtPriceX96 encodes sqrt(token1/token0) scaled by 2^96, so the result must be inverted when
 * tokenX is token1. Display/ranking only - never used for swap amounts.
 */
function v3PoolPrice(pool, tokenX, tokenY) {
  if (!pool || !pool.sqrtPriceX96 || !pool.token0) return null;
  const sqrt = Number(BigInt(pool.sqrtPriceX96)) / Number(Q96);
  const rawToken1PerToken0 = sqrt * sqrt;
  if (!(rawToken1PerToken0 > 0) || !Number.isFinite(rawToken1PerToken0)) return null;
  const xIsToken0 = String(pool.token0).toLowerCase() === String(tokenX.address).toLowerCase();
  const rawXinY = xIsToken0 ? rawToken1PerToken0 : 1 / rawToken1PerToken0;
  const human = rawXinY * 10 ** (tokenX.decimals - tokenY.decimals);
  return Number.isFinite(human) && human > 0 ? human : null;
}

/** Verifies a V3 router's on-chain factory() once and returns the configured/cached factory. */
async function _v3FactoryAddress(provider, dex, factoryCache) {
  const cacheKey = `v3:${String(dex.router).toLowerCase()}`;
  let factoryAddress = factoryCache ? factoryCache.get(cacheKey) : undefined;
  if (factoryAddress) return factoryAddress;
  const onchainFactory = await new ethers.Contract(dex.router, V3_ROUTER_ABI, provider).factory();
  if (!onchainFactory || onchainFactory === ethers.ZeroAddress) {
    throw new Error(`${dex.name}: V3 router.factory() returned no address`);
  }
  if (dex.factory && onchainFactory.toLowerCase() !== dex.factory.toLowerCase()) {
    throw new Error(
      `${dex.name}: configured V3 factory ${dex.factory} does not match router.factory() ${onchainFactory}`
    );
  }
  factoryAddress = onchainFactory;
  if (factoryCache) factoryCache.set(cacheKey, factoryAddress);
  return factoryAddress;
}

/**
 * Finds the active V3 pools for one token pair across every configured fee tier.
 * Pools with zero in-range liquidity are skipped; a router/factory mismatch throws so a config
 * error can never silently produce a quote from the wrong venue.
 */
async function fetchV3Pools(provider, dex, tokenX, tokenY, factoryCache) {
  if (!Array.isArray(dex.feeTiers) || dex.feeTiers.length === 0) {
    throw new Error(`${dex.name}: no V3 fee tiers configured`);
  }
  const factoryAddress = await _v3FactoryAddress(provider, dex, factoryCache);
  const factory = new ethers.Contract(factoryAddress, V3_FACTORY_ABI, provider);
  const pools = [];
  const factoryIface = new ethers.Interface(V3_FACTORY_ABI);
  const poolCalls = dex.feeTiers.map((fee) => ({ target: factoryAddress, iface: factoryIface, method: 'getPool', args: [tokenX.address, tokenY.address, fee] }));
  const batchedAddresses = await multicallRead(provider, poolCalls);
  const poolAddresses = batchedAddresses || await Promise.all(dex.feeTiers.map((fee) => factory.getPool(tokenX.address, tokenY.address, fee)));
  for (let feeIndex = 0; feeIndex < dex.feeTiers.length; feeIndex += 1) {
    const fee = dex.feeTiers[feeIndex];
    const poolAddressResult = poolAddresses[feeIndex];
    const poolAddress = poolAddressResult && (Array.isArray(poolAddressResult) ? poolAddressResult[0] : poolAddressResult);
    if (!poolAddress || poolAddress === ethers.ZeroAddress) continue;
    const poolContract = new ethers.Contract(poolAddress, V3_POOL_ABI, provider);
    const poolIface = new ethers.Interface(V3_POOL_ABI);
    const poolReadCalls = ['liquidity', 'slot0', 'token0', 'token1', 'fee'].map((method) => ({ target: poolAddress, iface: poolIface, method }));
    const batchedState = await multicallRead(provider, poolReadCalls);
    const [liquidity, slot0, token0, token1, onchainFee] = batchedState && batchedState.every(Boolean)
      ? batchedState.map((v, i) => i === 1 ? v : v[0])
      : await Promise.all([poolContract.liquidity(), poolContract.slot0(), poolContract.token0(), poolContract.token1(), poolContract.fee()]);
    if (BigInt(liquidity) === 0n) continue;
    if (Number(onchainFee) !== Number(fee)) {
      throw new Error(`${dex.name}: pool ${poolAddress} reports fee ${onchainFee}, expected ${fee}`);
    }
    const sqrtPriceX96 = BigInt(slot0[0] ?? slot0.sqrtPriceX96);
    const tick = Number(slot0[1] ?? slot0.tick);
    const pool = {
      version: 3,
      name: `${dex.name} ${(Number(fee) / 10000).toFixed(2)}%`,
      dexId: dex.id,
      venueId: `${dex.id}:${fee}`,
      router: dex.router,
      factory: factoryAddress,
      quoter: dex.quoter,
      fee: Number(fee),
      feeBps: Number(fee) / 100,
      pair: poolAddress,
      pool: poolAddress,
      liquidity: BigInt(liquidity),
      sqrtPriceX96,
      tick,
      token0,
      token1,
      reserveX: null,
      reserveY: null,
    };
    pool.price = v3PoolPrice(pool, tokenX, tokenY);
    pools.push(pool);
  }
  return pools;
}

/** Pool TVL in 8-decimal USD using actual ERC20 balances held by the V3 pool and Aave prices. */
async function v3PoolLiquidityUsd(provider, pool, pair, prices) {
  if (!prices || typeof prices.get !== 'function') return null;
  const px = prices.get(pair.base.address.toLowerCase());
  const py = prices.get(pair.quote.address.toLowerCase());
  if (typeof px !== 'bigint' || typeof py !== 'bigint' || px <= 0n || py <= 0n) return null;
  const [bx, by] = await Promise.all([
    new ethers.Contract(pair.base.address, ERC20_ABI, provider).balanceOf(pool.pool),
    new ethers.Contract(pair.quote.address, ERC20_ABI, provider).balanceOf(pool.pool),
  ]);
  const x = (BigInt(bx) * px) / 10n ** BigInt(pair.base.decimals);
  const y = (BigInt(by) * py) / 10n ** BigInt(pair.quote.decimals);
  return x + y;
}

/**
 * Exact off-chain quote from QuoterV2 via eth_call (no key, no gas, no state change).
 * Returns the output amount in tokenOut raw units. Throws when the pool/path is unusable.
 */
async function quoteV3ExactInputSingle({ provider, quoter, tokenIn, tokenOut, amountIn, fee }) {
  const amount = BigInt(amountIn);
  if (amount <= 0n) return 0n;
  const contract = new ethers.Contract(quoter, QUOTER_V2_ABI, provider);
  const result = await contract.quoteExactInputSingle.staticCall({
    tokenIn,
    tokenOut,
    amountIn: amount,
    fee: Number(fee),
    sqrtPriceLimitX96: 0n,
  });
  return BigInt(result[0] ?? result.amountOut);
}

/**
 * Reads live USD prices (8 decimals) for `tokens` from the network's Aave V3 price oracle.
 * Returns { prices: Map<lowercaseAddress, bigint>, source: oracleAddress|null, warning? }.
 * On a market whose oracle base currency is not 8-decimal USD, prices is left empty and the caller
 * must not pretend the liquidity filter was applied.
 */
async function getUsdPrices(provider, network, tokens) {
  const prices = new Map();
  try {
    const providerContract = new ethers.Contract(
      network.aave.addressesProvider,
      AAVE_ADDRESSES_PROVIDER_ABI,
      provider
    );
    const oracleAddress = await providerContract.getPriceOracle();
    if (!oracleAddress || oracleAddress === ethers.ZeroAddress) {
      return { prices, source: null, warning: 'Aave price oracle is not configured' };
    }
    const oracle = new ethers.Contract(oracleAddress, AAVE_ORACLE_ABI, provider);
    const [baseCurrency, baseUnit] = await Promise.all([oracle.BASE_CURRENCY(), oracle.BASE_CURRENCY_UNIT()]);
    if (String(baseCurrency).toLowerCase() !== ethers.ZeroAddress.toLowerCase() || BigInt(baseUnit) !== USD_PRICE_UNIT) {
      return {
        prices,
        source: oracleAddress,
        warning: `Aave oracle base currency is not 8-decimal USD (base=${baseCurrency}, unit=${baseUnit})`,
      };
    }
    const unique = [];
    const seen = new Set();
    for (const token of tokens) {
      const key = token.address.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(token);
    }
    const oracleIface = new ethers.Interface(AAVE_ORACLE_ABI);
    const batchPrices = await multicallRead(provider, unique.map((token) => ({
      target: oracleAddress, iface: oracleIface, method: 'getAssetPrice', args: [token.address],
    })));
    if (batchPrices) {
      batchPrices.forEach((entry, i) => { if (entry && BigInt(entry[0]) > 0n) prices.set(unique[i].address.toLowerCase(), BigInt(entry[0])); });
    } else {
      await Promise.all(unique.map(async (token) => {
        try {
          const price = await oracle.getAssetPrice(token.address);
          if (price > 0n) prices.set(token.address.toLowerCase(), BigInt(price));
        } catch {
          // Leave the token unpriced; poolLiquidityUsd returns null and the pool is not filtered.
        }
      }));
    }
    return { prices, source: oracleAddress };
  } catch (err) {
    return { prices, source: null, warning: `Aave oracle read failed: ${err.shortMessage || err.message}` };
  }
}

/**
 * Pool depth in 8-decimal USD using Aave oracle prices. Returns null when either token has no
 * price (caller must not treat the pool as passing the threshold).
 */
function poolLiquidityUsd(pool, pair, prices) {
  if (!prices || typeof prices.get !== 'function') return null;
  const px = prices.get(pair.base.address.toLowerCase());
  const py = prices.get(pair.quote.address.toLowerCase());
  if (typeof px !== 'bigint' || typeof py !== 'bigint' || px <= 0n || py <= 0n) return null;
  const x = (BigInt(pool.reserveX) * px) / 10n ** BigInt(pair.base.decimals);
  const y = (BigInt(pool.reserveY) * py) / 10n ** BigInt(pair.quote.decimals);
  return x + y;
}

/**
 * Available flash liquidity for `asset` = the underlying balance held by its aToken.
 * Pool.getReserveData(asset) is a flat tuple of 32-byte words; aTokenAddress is word 8
 * (stable across Aave V3.x). Decoding the raw words avoids depending on the full struct layout.
 */
async function getFlashLiquidity(provider, poolAddress, assetAddress) {
  try {
    const iface = new ethers.Interface(['function getReserveData(address asset)']);
    const data = iface.encodeFunctionData('getReserveData', [assetAddress]);
    const raw = await provider.call({ to: poolAddress, data });
    const hex = raw.startsWith('0x') ? raw.slice(2) : raw;
    const words = hex.match(/.{64}/g) || [];
    if (words.length < 9) return null;
    const aToken = ethers.getAddress('0x' + words[8].slice(24));
    if (aToken === ethers.ZeroAddress) return null;
    const liquidity = await new ethers.Contract(assetAddress, ERC20_ABI, provider).balanceOf(aToken);
    return { aToken, liquidity };
  } catch {
    return null;
  }
}

/** Reads the pool's current flash loan premium in bps, falling back to the configured value. */
async function getFlashPremiumBps(provider, network) {
  try {
    const value = await new ethers.Contract(network.aave.pool, AAVE_POOL_ABI, provider).FLASHLOAN_PREMIUM_TOTAL();
    const bps = Number(value);
    if (Number.isInteger(bps) && bps >= 0 && bps <= 1000) return bps;
  } catch {
    // function not exposed on this deployment - use configured default
  }
  return network.aave.premiumBps;
}

/**
 * Reads the live Balancer V2 flash-loan fee from the Vault's ProtocolFeesCollector and computes
 * the exact fee for `amount` (FixedPoint.mulUp, rounded up). The collector address returned by
 * the Vault must match the verified per-network config and report the same Vault back; the fee
 * percentage must be <= 1% (the Vault's own cap). A caller that cannot read the fee must not
 * assume it is zero.
 */
async function getBalancerFlashFee(provider, network, amount = 0n) {
  const cfg = network && network.balancer;
  if (!cfg || !cfg.vault || !cfg.protocolFeesCollector) {
    throw new Error(`network ${network && network.id}: missing Balancer Vault/ProtocolFeesCollector config`);
  }
  const vaultContract = new ethers.Contract(cfg.vault, BALANCER_VAULT_ABI, provider);
  const collector = await vaultContract.getProtocolFeesCollector();
  if (!ethers.isAddress(collector) || collector === ethers.ZeroAddress) {
    throw new Error(`${network.id}: Balancer Vault returned zero ProtocolFeesCollector`);
  }
  if (collector.toLowerCase() !== cfg.protocolFeesCollector.toLowerCase()) {
    throw new Error(
      `${network.id}: Balancer Vault collector ${collector} does not match config ${cfg.protocolFeesCollector}`
    );
  }
  const collectorContract = new ethers.Contract(collector, BALANCER_FEES_COLLECTOR_ABI, provider);
  const [feePercentage, vaultBack] = await Promise.all([
    collectorContract.getFlashLoanFeePercentage(),
    collectorContract.vault(),
  ]);
  if (vaultBack.toLowerCase() !== cfg.vault.toLowerCase()) {
    throw new Error(`${network.id}: Balancer collector vault() ${vaultBack} does not match Vault ${cfg.vault}`);
  }
  const percentage = BigInt(feePercentage);
  if (percentage > BALANCER_MAX_FLASH_FEE) {
    throw new Error(`${network.id}: Balancer flash-loan fee ${percentage} exceeds the 1% Vault cap`);
  }
  return {
    vault: cfg.vault,
    collector,
    feePercentage: percentage,
    fee: balancerFlashFee(amount, percentage),
  };
}

/** ERC20 balance held by the canonical Balancer Vault - the maximum a flash loan can supply. */
async function getBalancerFlashLiquidity(provider, network, assetAddress) {
  const vault = network && network.balancer && network.balancer.vault;
  if (!vault) throw new Error(`network ${network && network.id}: missing Balancer Vault config`);
  const code = await provider.getCode(vault);
  if (!code || code === '0x') throw new Error(`${network.id}: no code at Balancer Vault ${vault}`);
  const liquidity = await new ethers.Contract(assetAddress, ERC20_ABI, provider).balanceOf(vault);
  return { vault, liquidity };
}

/**
 * Reads the live fee schedule and decides whether the chain is currently EIP-1559.
 * EIP-1559 is detected from the latest block's non-zero baseFeePerGas (BNB Smart Chain
 * reports baseFeePerGas = 0 and is legacy). Returns:
 *   { eip1559, gasPrice, maxFeePerGas, maxPriorityFeePerGas, baseFeePerGas }
 * `gasPrice` is always the conservative per-gas price used for cost guards: maxFeePerGas on
 * EIP-1559 chains (base fee + priority fee is at most maxFeePerGas) and the legacy gas price
 * otherwise. `latestBlock` may be a block already read via readLatestBlock to avoid a second
 * getBlock call; it must contain baseFeePerGas (as returned by readLatestBlock).
 */
async function getFeeInfo(provider, latestBlock = null) {
  const [fee, block] = await Promise.all([
    provider.getFeeData(),
    latestBlock ? Promise.resolve(latestBlock) : provider.getBlock('latest'),
  ]);
  const rawBaseFee = block && block.baseFeePerGas !== null && block.baseFeePerGas !== undefined
    ? BigInt(block.baseFeePerGas)
    : null;
  const baseFeePerGas = rawBaseFee ?? 0n;
  const eip1559 = rawBaseFee !== null && rawBaseFee > 0n;
  if (!eip1559) {
    const gasPrice = BigInt(fee.gasPrice ?? fee.maxFeePerGas ?? 0n);
    return { eip1559: false, gasPrice, maxFeePerGas: null, maxPriorityFeePerGas: null, baseFeePerGas };
  }
  let priority =
    fee.maxPriorityFeePerGas !== null && fee.maxPriorityFeePerGas !== undefined
      ? BigInt(fee.maxPriorityFeePerGas)
      : baseFeePerGas / 10n; // fallback: 10% of base fee when the RPC does not suggest a tip
  if (priority < 0n) priority = 0n;
  let maxFee = fee.maxFeePerGas !== null && fee.maxFeePerGas !== undefined ? BigInt(fee.maxFeePerGas) : null;
  // An EIP-1559 transaction is only valid when maxFeePerGas >= baseFeePerGas + priority fee.
  if (maxFee === null || maxFee < baseFeePerGas + priority) {
    maxFee = baseFeePerGas * 2n + priority;
  }
  return { eip1559: true, gasPrice: maxFee, maxFeePerGas: maxFee, maxPriorityFeePerGas: priority, baseFeePerGas };
}

/** Conservative per-gas price (wei): EIP-1559 maxFeePerGas when available, otherwise legacy gasPrice. */
async function getGasPrice(provider) {
  return (await getFeeInfo(provider)).gasPrice;
}

async function readLatestBlock(provider) {
  const block = await provider.getBlock('latest');
  if (!block) throw new Error('RPC did not return the latest block');
  return {
    number: block.number,
    timestamp: block.timestamp,
    baseFeePerGas:
      block.baseFeePerGas !== null && block.baseFeePerGas !== undefined ? BigInt(block.baseFeePerGas) : null,
  };
}

/** Pins contract eth_call reads to the block selected at the start of a read-only scan. */
function pinProviderToBlock(provider, blockNumber) {
  if (!provider || typeof provider.call !== 'function') throw new TypeError('provider.call is required');
  const blockTag = ethers.toQuantity(BigInt(blockNumber));
  const call = provider.call.bind(provider);
  provider.call = (transaction) => call({ ...transaction, blockTag });
  return () => {
    provider.call = call;
  };
}

function getNativeBalance(provider, address) {
  return provider.getBalance(address);
}

function extractRevertData(err) {
  if (!err) return null;
  const direct = [err.data, err.error?.data, err.info?.error?.data, err.error?.error?.data];
  for (const d of direct) {
    if (typeof d === 'string' && d.startsWith('0x') && d.length >= 10) return d;
    if (d && typeof d === 'object' && typeof d.data === 'string' && d.data.startsWith('0x') && d.data.length >= 10) return d.data;
  }
  return null;
}

/** Converts an ethers error into { name, args, message } using the contract ABI's custom errors. */
function decodeRevert(iface, err) {
  const data = extractRevertData(err);
  const fallback = err?.shortMessage || err?.reason || err?.message || String(err);
  if (data) {
    try {
      const parsed = iface.parseError(data);
      if (parsed) {
        const args = parsed.args.map((a) => a.toString());
        return { name: parsed.name, args, message: `${parsed.name}(${args.join(', ')})` };
      }
    } catch {
      // not a known error
    }
    try {
      const reason = ethers.AbiCoder.defaultAbiCoder().decode(['string'], '0x' + data.slice(10))[0];
      return { name: 'Error', args: [reason], message: String(reason) };
    } catch {
      // not an Error(string)
    }
  }
  return { name: null, args: [], message: fallback };
}

/** Returns only scheme+host for logs/errors so API keys in RPC paths/queries are never printed. */
function rpcHostLabel(rpcUrl) {
  try {
    const u = new URL(String(rpcUrl));
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'custom RPC';
  }
}

/** Env var names accepted for a chain's private submission endpoint, in precedence order. */
function privateRpcEnvNames(network) {
  return [`PRIVATE_RPC_URL_${String(network.id).toUpperCase()}`, `PRIVATE_RPC_URL_${network.chainId}`];
}

/**
 * Resolves where an execute transaction should be submitted.
 *   - Defaults to private mode on Ethereum mainnet (chain id 1): PRIVATE_RPC_URL_<CHAIN> if set,
 *     otherwise the built-in Flashbots Protect endpoint.
 *   - `--private` requests private submission on any chain; other chains have no built-in private
 *     endpoint, so PRIVATE_RPC_URL_<CHAIN> must be configured or the call fails (no public fallback).
 *   - `--public` explicitly broadcasts through the normal public RPC (even on Ethereum mainnet).
 * Returns { ok, mode: 'private'|'public'|null, rpcUrl, rpcHost, source, error }.
 */
function resolveBroadcastMode({ network, private: wantPrivate = false, public: wantPublic = false, env = process.env } = {}) {
  if (!network) throw new Error('resolveBroadcastMode requires a network');
  if (wantPrivate && wantPublic) {
    return {
      ok: false,
      mode: null,
      rpcUrl: null,
      rpcHost: null,
      source: null,
      error: '--private and --public cannot be combined; choose one broadcast mode',
    };
  }
  const isEthereumMainnet = Number(network.chainId) === 1;
  const usePrivate = wantPublic ? false : wantPrivate ? true : isEthereumMainnet;
  if (!usePrivate) {
    return {
      ok: true,
      mode: 'public',
      rpcUrl: null,
      rpcHost: null,
      source: 'public-rpc',
      error: null,
    };
  }
  for (const name of privateRpcEnvNames(network)) {
    const value = env && env[name];
    if (value && String(value).trim()) {
      const url = String(value).trim();
      return {
        ok: true,
        mode: 'private',
        rpcUrl: url,
        rpcHost: rpcHostLabel(url),
        source: name,
        error: null,
      };
    }
  }
  if (isEthereumMainnet) {
    return {
      ok: true,
      mode: 'private',
      rpcUrl: FLASHBOTS_PROTECT_URL,
      rpcHost: rpcHostLabel(FLASHBOTS_PROTECT_URL),
      source: 'default-flashbots-protect',
      error: null,
    };
  }
  return {
    ok: false,
    mode: 'private',
    rpcUrl: null,
    rpcHost: null,
    source: null,
    error: `private transaction requested for ${network.label}, but ${privateRpcEnvNames(network).join(' / ')} is not set; refusing to broadcast publicly`,
  };
}

/**
 * Submits a locally signed raw transaction to a private RPC endpoint via eth_sendRawTransaction.
 * Never touches the public provider and never falls back anywhere: any HTTP, network, JSON-RPC or
 * malformed-response failure throws. Returns the transaction hash reported by the private RPC.
 */
async function submitRawTransaction({
  rpcUrl,
  rawTx,
  timeoutMs = PRIVATE_RPC_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!rpcUrl || typeof rpcUrl !== 'string') throw new Error('private RPC URL is not configured');
  if (typeof rawTx !== 'string' || !/^0x[0-9a-fA-F]+$/.test(rawTx)) {
    throw new Error('signed raw transaction must be a 0x-prefixed hex string');
  }
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available to submit the private transaction');
  const host = rpcHostLabel(rpcUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [rawTx] }),
      signal: controller.signal,
    });
  } catch (err) {
    const reason = err && err.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : (err && err.message) || String(err);
    const wrapped = new Error(`private RPC ${host} request failed: ${reason}`);
    wrapped.privateSubmission = true;
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
  let bodyText = '';
  try {
    bodyText = await res.text();
  } catch (err) {
    const wrapped = new Error(`private RPC ${host} response could not be read: ${(err && err.message) || String(err)}`);
    wrapped.privateSubmission = true;
    throw wrapped;
  }
  if (!res.ok) {
    const snippet = bodyText.trim().slice(0, 300);
    const wrapped = new Error(`private RPC ${host} returned HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`);
    wrapped.privateSubmission = true;
    throw wrapped;
  }
  let json;
  try {
    json = JSON.parse(bodyText);
  } catch {
    const wrapped = new Error(`private RPC ${host} returned a non-JSON response`);
    wrapped.privateSubmission = true;
    throw wrapped;
  }
  if (json && json.error) {
    const msg = json.error.message || JSON.stringify(json.error);
    const wrapped = new Error(`private RPC ${host} rejected the transaction: ${msg}`);
    wrapped.privateSubmission = true;
    wrapped.rpcError = json.error;
    throw wrapped;
  }
  const hash = json && json.result;
  if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    const wrapped = new Error(`private RPC ${host} returned no valid transaction hash`);
    wrapped.privateSubmission = true;
    throw wrapped;
  }
  return hash;
}

/**
 * Returns the contract entry point for the selected flash-loan provider and swap-leg format.
 * Aave V3 and Balancer V2 have distinct owner-only entry points so the callback can only be
 * repaid through the provider that was actually invoked.
 */
function executeFunctionName(advanced, flashProvider = 'aave') {
  const p = String(flashProvider).toLowerCase();
  if (p === 'balancer') return advanced ? 'executeArbitrageAdvancedBalancer' : 'executeArbitrageBalancer';
  if (p !== 'aave') throw new Error(`unknown flash-loan provider "${flashProvider}" (expected aave or balancer)`);
  return advanced ? 'executeArbitrageAdvanced' : 'executeArbitrage';
}

/**
 * Simulates the selected execute entry point against the current chain state using eth_call -
 * no key, no gas, no tx. Returns { ok: true, profit } or { ok: false, revert }.
 */
async function simulateExecute({
  provider,
  artifact,
  contractAddress,
  from,
  asset,
  amount,
  params,
  advancedParams,
  flashProvider = 'aave',
}) {
  const iface = new ethers.Interface(artifact.abi);
  const functionName = executeFunctionName(Boolean(advancedParams), flashProvider);
  const args = advancedParams ? [asset, amount, advancedParams] : [asset, amount, params];
  const data = iface.encodeFunctionData(functionName, args);
  try {
    const raw = await provider.call({ to: contractAddress, from, data });
    const [profit] = iface.decodeFunctionResult(functionName, raw);
    return { ok: true, profit };
  } catch (err) {
    return { ok: false, revert: decodeRevert(iface, err) };
  }
}

/**
 * Estimates the gas units for the exact execute entry point and arguments with eth_estimateGas
 * (no key, no transaction). Throws with `.revert` decoded from the contract ABI when the call
 * would fail. Callers use this instead of hardcoded gas constants whenever the contract is
 * configured, and fall back to a constant only when estimation is unavailable.
 */
async function estimateExecuteGas({
  provider,
  artifact,
  contractAddress,
  from,
  asset,
  amount,
  params,
  advancedParams,
  flashProvider = 'aave',
}) {
  const iface = new ethers.Interface(artifact.abi);
  const functionName = executeFunctionName(Boolean(advancedParams), flashProvider);
  const args = advancedParams ? [asset, amount, advancedParams] : [asset, amount, params];
  const data = iface.encodeFunctionData(functionName, args);
  try {
    const estimate = await provider.estimateGas({ to: contractAddress, from, data });
    const gas = BigInt(estimate);
    if (gas <= 0n) throw new Error('eth_estimateGas returned 0 gas');
    return gas;
  } catch (err) {
    const revert = decodeRevert(iface, err);
    const wrapped = new Error(revert.message);
    wrapped.revert = revert;
    throw wrapped;
  }
}

function getContract(providerOrSigner, address, abi) {
  return new ethers.Contract(address, abi, providerOrSigner);
}

/** Builds the return value of sendExecute from a mined transaction receipt. */
function executeResultFromReceipt(receipt, artifact, contractAddress) {
  const iface = new ethers.Interface(artifact.abi);
  let event = null;
  for (const log of receipt.logs || []) {
    if (log.address.toLowerCase() !== contractAddress.toLowerCase()) continue;
    try {
      const parsed = iface.parseLog(log);
      if (parsed && parsed.name === 'ArbExecuted') {
        event = {
          asset: parsed.args.asset,
          amount: parsed.args.amount,
          premium: parsed.args.premium,
          profit: parsed.args.profit,
        };
        break;
      }
    } catch {
      // unrelated log
    }
  }
  return {
    txHash: receipt.hash,
    status: receipt.status,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed,
    effectiveGasPrice: receipt.gasPrice,
    feeWei: receipt.gasUsed * receipt.gasPrice,
    event,
  };
}

/**
 * Sends a real execute transaction and waits for it. Callers must have already passed all safety
 * checks and a successful staticCall.
 *
 * When `privateRpcUrl` is set the transaction is signed locally and submitted ONLY to that private
 * RPC via eth_sendRawTransaction; the public provider is used for reads/receipt polling only. Any
 * submission failure throws and never falls back to the public mempool. If the private RPC accepts
 * the transaction but no receipt is available within `receiptTimeoutMs`, returns
 * `{ txHash, pending: true, status: null, ... }` so callers can report the hash without resending.
 */
async function sendExecute({
  signer,
  artifact,
  contractAddress,
  asset,
  amount,
  params,
  advancedParams,
  gasLimit,
  flashProvider = 'aave',
  // Fee overrides chosen by the caller from the live per-chain fee schedule. On EIP-1559
  // chains both maxFeePerGas and maxPriorityFeePerGas are sent explicitly (type-2 tx);
  // legacy chains send gasPrice. When all are omitted ethers populates fees from the RPC.
  maxFeePerGas,
  maxPriorityFeePerGas,
  gasPrice,
  privateRpcUrl = null,
  receiptTimeoutMs = DEFAULT_RECEIPT_TIMEOUT_MS,
}) {
  const contract = new ethers.Contract(contractAddress, artifact.abi, signer);
  const functionName = executeFunctionName(Boolean(advancedParams), flashProvider);
  const fnArgs = advancedParams ? [asset, amount, advancedParams] : [asset, amount, params];

  let limit = gasLimit;
  if (!limit) {
    const estimate = await contract[functionName].estimateGas(...fnArgs);
    limit = (estimate * 125n) / 100n + 10000n;
  }

  const overrides = { gasLimit: limit };
  if (maxFeePerGas !== null && maxFeePerGas !== undefined) {
    overrides.maxFeePerGas = maxFeePerGas;
    overrides.maxPriorityFeePerGas = maxPriorityFeePerGas ?? 0n;
  } else if (gasPrice !== null && gasPrice !== undefined) {
    // Explicit type 0: without it ethers v6 upgrades a gasPrice-only tx to type 2 on
    // EIP-1559-capable RPCs, which would defeat legacy gas-price handling.
    overrides.gasPrice = gasPrice;
    overrides.type = 0;
  }

  if (privateRpcUrl) {
    // Populate nonce/chainId/fees with reads only, sign locally, then submit raw to the private RPC.
    const populated = await contract[functionName].populateTransaction(...fnArgs, overrides);
    const rawTx = await signer.signTransaction(populated);
    const txHash = await submitRawTransaction({ rpcUrl: privateRpcUrl, rawTx });
    const readProvider = signer.provider;
    let receipt = null;
    let receiptError = null;
    if (!readProvider) {
      receiptError = 'signer has no provider to poll the receipt from';
    } else {
      try {
        receipt = await readProvider.waitForTransaction(txHash, 1, receiptTimeoutMs);
      } catch (err) {
        receiptError = (err && (err.shortMessage || err.message)) || String(err);
      }
    }
    if (!receipt) {
      return {
        txHash,
        status: null,
        pending: true,
        blockNumber: null,
        gasUsed: null,
        effectiveGasPrice: null,
        feeWei: null,
        event: null,
        receiptError,
      };
    }
    return executeResultFromReceipt(receipt, artifact, contractAddress);
  }

  const tx = await contract[functionName](...fnArgs, overrides);
  const receipt = await tx.wait(1);
  return executeResultFromReceipt(receipt, artifact, contractAddress);
}

module.exports = {
  V2_ROUTER_ABI,
  V2_FACTORY_ABI,
  V2_PAIR_ABI,
  V3_ROUTER_ABI,
  V3_FACTORY_ABI,
  V3_POOL_ABI,
  QUOTER_V2_ABI,
  ERC20_ABI,
  BALANCER_VAULT_ABI,
  BALANCER_FEES_COLLECTOR_ABI,
  BALANCER_MAX_FLASH_FEE,
  USD_PRICE_UNIT,
  FLASHBOTS_PROTECT_URL,
  RPC_REQUEST_TIMEOUT_MS,
  MULTICALL3,
  multicallRead,
  createProvider,
  createWallet,
  fetchPoolReserves,
  fetchV3Pools,
  v3PoolPrice,
  v3PoolLiquidityUsd,
  quoteV3ExactInputSingle,
  getUsdPrices,
  poolLiquidityUsd,
  getFlashLiquidity,
  getFlashPremiumBps,
  getBalancerFlashFee,
  getBalancerFlashLiquidity,
  getFeeInfo,
  getGasPrice,
  readLatestBlock,
  pinProviderToBlock,
  getNativeBalance,
  decodeRevert,
  executeFunctionName,
  simulateExecute,
  estimateExecuteGas,
  getContract,
  rpcHostLabel,
  privateRpcEnvNames,
  resolveBroadcastMode,
  submitRawTransaction,
  sendExecute,
};
