'use strict';

/**
 * Mainnet-fork configuration/swap verification. Skipped unless a fork RPC is supplied.
 *
 *   FORK_RPC_URL_1=https://...            (Ethereum)
 *   FORK_RPC_URL_56=https://...           (BNB Smart Chain)
 *   FORK_RPC_URL_137=https://...          (Polygon PoS)
 *   FORK_RPC_URL_42161=https://...        (Arbitrum One)
 *   FORK_RPC_URL_11155111=https://...     (Sepolia)
 *
 * FORK_RPC_URL_<NETWORKID> (e.g. FORK_RPC_URL_ETHEREUM) is accepted as an alias.
 * Run with: npm.cmd run test:fork
 *
 * Each network test forks the latest block through Hardhat, checks every configured contract
 * address and Aave reserve flag, then performs a real swap on every enabled V2 router and asserts
 * the on-chain output matches src/amm.js getAmountOut within 1 wei. Disabled DEXes are checked for
 * their router/factory/pair metadata; Camelot's missing standard selector is asserted explicitly.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { NETWORKS, enabledDexes } = require('../../src/config');
const { getAmountOut } = require('../../src/amm');
const chain = require('../../src/chain');
const real = require('../../src/real');
const { loadArtifact } = require('../../scripts/compile');
const { startHardhatFork, rpc, HARDHAT_KEYS } = require('../helpers/evm');

const ROUTER_ABI = ['function factory() view returns (address)', 'function WETH() view returns (address)'];
const FACTORY_ABI = ['function getPair(address,address) view returns (address)'];
const PAIR_ABI = [
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
];
const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function approve(address,uint256) returns (bool)',
];
const WETH_ABI = [...ERC20_ABI, 'function deposit() payable'];
const AAVE_PROVIDER_ABI = ['function getPool() view returns (address)'];
const AAVE_POOL_ABI = [
  'function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)',
  'function getConfiguration(address) view returns (uint256)',
];
const V3_ROUTER_ABI = [
  'function factory() view returns (address)',
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
];
const V3_FACTORY_ABI = [
  'function getPool(address,address,uint24) view returns (address)',
  'function feeAmountTickSpacing(uint24) view returns (int24)',
];
const V3_POOL_ABI = [
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
];
const QUOTER_V2_ABI = [
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
];
const BALANCER_VAULT_ABI = ['function getProtocolFeesCollector() view returns (address)'];
const BALANCER_COLLECTOR_ABI = [
  'function vault() view returns (address)',
  'function getFlashLoanFeePercentage() view returns (uint256)',
];

const SYMBOL_ALIASES = {
  polygon: { USDT: ['USDT0', 'USDT'] },
  arbitrum: { USDT: ['USD₮0', 'USDT'] },
  // PancakeSwap's CAKE token returns mixed-case symbol() "Cake" on BSC.
  bsc: { CAKE: ['Cake'] },
};

function forkRpcFor(net) {
  return (
    process.env[`FORK_RPC_URL_${net.chainId}`] ||
    process.env[`FORK_RPC_URL_${net.id.toUpperCase()}`] ||
    null
  );
}

function asBigInt(value) {
  if (Array.isArray(value)) return BigInt(value[0]);
  return BigInt(value);
}

async function upstreamChainId(url) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
  });
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || 'fork RPC error');
  return Number(BigInt(json.result));
}

async function liveReserves(provider, factoryAddress, base, quote) {
  const factory = new ethers.Contract(factoryAddress, FACTORY_ABI, provider);
  const pairAddress = await factory.getPair(base.address, quote.address);
  assert.notEqual(pairAddress, ethers.ZeroAddress);
  const pair = new ethers.Contract(pairAddress, PAIR_ABI, provider);
  const [reserves, token0, token1] = await Promise.all([pair.getReserves(), pair.token0(), pair.token1()]);
  const [r0, r1] = reserves;
  assert.ok(r0 > 0n && r1 > 0n, `empty reserves on ${pairAddress}`);
  const addresses = [token0.toLowerCase(), token1.toLowerCase()].sort();
  const expected = [base.address.toLowerCase(), quote.address.toLowerCase()].sort();
  assert.deepEqual(addresses, expected, `pair ${pairAddress} tokens do not match config`);
  const xIsToken0 = token0.toLowerCase() === base.address.toLowerCase();
  return {
    pairAddress,
    reserveX: xIsToken0 ? r0 : r1,
    reserveY: xIsToken0 ? r1 : r0,
  };
}

let port = 8610;

for (const [networkId, net] of Object.entries(NETWORKS)) {
  const forkUrl = forkRpcFor(net);
  const skipReason = forkUrl
    ? false
    : `set FORK_RPC_URL_${net.chainId} (or FORK_RPC_URL_${networkId.toUpperCase()}) to run the ${networkId} fork checks`;
  const nodePort = port;
  port += 1;

  test(
    `fork ${networkId}: config addresses, Aave reserve status, V2 router swaps, and V3 swaps`,
    { skip: skipReason, timeout: 300000 },
    async () => {
      // Verify the supplied RPC really serves the configured chain before relying on its state.
      assert.equal(await upstreamChainId(forkUrl), net.chainId, 'fork RPC chain id must match config');
      const node = await startHardhatFork(nodePort, forkUrl);
      // Hardhat's fork node keeps its local chain id (31337) regardless of the forked network.
      const provider = new ethers.JsonRpcProvider(node.url, 31337, {
        staticNetwork: true,
        cacheTimeout: -1,
      });
      try {
        const chainIdHex = await provider.send('eth_chainId', []);
        assert.equal(Number(BigInt(chainIdHex)), 31337);

        // ---- Aave provider / pool / premium / reserve status ---------------------------------
        const providerContract = new ethers.Contract(net.aave.addressesProvider, AAVE_PROVIDER_ABI, provider);
        assert.equal(
          (await providerContract.getPool()).toLowerCase(),
          net.aave.pool.toLowerCase(),
          'Aave addressesProvider.getPool() must match config'
        );
        const pool = new ethers.Contract(net.aave.pool, AAVE_POOL_ABI, provider);
        const premium = asBigInt(await pool.FLASHLOAN_PREMIUM_TOTAL());
        assert.equal(premium, BigInt(net.aave.premiumBps), 'live Aave flash premium must match config');

        // Only tokens used in a configured pair can be selected as the flash-loan asset, so only
        // those must be usable Aave reserves. Unused entries (e.g. BSC BUSD, which Aave V3 has
        // deactivated) keep their symbol/decimals check but are not required to be borrowable.
        const pairSymbols = new Set(net.pairs.flat());
        for (const [symbol, token] of Object.entries(net.tokens)) {
          const erc20 = new ethers.Contract(token.address, ERC20_ABI, provider);
          const [onchainSymbol, decimals] = await Promise.all([erc20.symbol(), erc20.decimals()]);
          assert.equal(Number(decimals), token.decimals, `${networkId}/${symbol}: decimals mismatch`);
          const allowedSymbols = [symbol, ...((SYMBOL_ALIASES[networkId] || {})[symbol] || [])];
          assert.ok(allowedSymbols.includes(onchainSymbol), `${networkId}/${symbol}: symbol ${onchainSymbol} mismatch`);
          if (!pairSymbols.has(symbol)) continue;

          const configWord = await pool.getConfiguration(token.address);
          const cfg = typeof configWord === 'bigint' ? configWord : BigInt(configWord.data ?? configWord[0]);
          const bit = (n) => ((cfg >> BigInt(n)) & 1n) === 1n;
          assert.equal(bit(56), true, `${networkId}/${symbol}: reserve not active`);
          assert.equal(bit(60), false, `${networkId}/${symbol}: reserve paused`);
          assert.equal(bit(63), true, `${networkId}/${symbol}: flash loans not enabled`);
          const liquidity = await chain.getFlashLiquidity(provider, net.aave.pool, token.address);
          assert.ok(liquidity && liquidity.liquidity > 0n, `${networkId}/${symbol}: no flash liquidity in aToken`);
        }

        // ---- Balancer V2 Vault / ProtocolFeesCollector configuration and live fee ----------
        assert.ok(net.balancer, `${networkId}: missing Balancer config`);
        const balancerVault = net.balancer.vault;
        const balancerVaultCode = await provider.getCode(balancerVault);
        assert.ok(balancerVaultCode.length > 2, `${networkId}: no code at Balancer Vault ${balancerVault}`);
        const flashLoanSelector = ethers
          .id('flashLoan(address,address[],uint256[],bytes)')
          .slice(2, 10);
        assert.ok(
          balancerVaultCode.slice(2).toLowerCase().includes(flashLoanSelector),
          `${networkId}: Balancer Vault lacks flashLoan selector`
        );
        const vaultContract = new ethers.Contract(balancerVault, BALANCER_VAULT_ABI, provider);
        const liveCollector = await vaultContract.getProtocolFeesCollector();
        assert.equal(
          liveCollector.toLowerCase(),
          net.balancer.protocolFeesCollector.toLowerCase(),
          `${networkId}: Balancer Vault collector mismatch`
        );
        assert.ok(
          (await provider.getCode(liveCollector)).length > 2,
          `${networkId}: no code at Balancer ProtocolFeesCollector`
        );
        const collectorContract = new ethers.Contract(liveCollector, BALANCER_COLLECTOR_ABI, provider);
        assert.equal(
          (await collectorContract.vault()).toLowerCase(),
          balancerVault.toLowerCase(),
          `${networkId}: Balancer collector.vault() must point back at the Vault`
        );
        const liveBalancerFee = await chain.getBalancerFlashFee(provider, net, 0n);
        assert.equal(liveBalancerFee.collector.toLowerCase(), liveCollector.toLowerCase());
        assert.ok(
          liveBalancerFee.feePercentage >= 0n && liveBalancerFee.feePercentage <= 10n ** 16n,
          `${networkId}: Balancer flash fee ${liveBalancerFee.feePercentage} exceeds the 1% Vault cap`
        );
        const livePercentage = BigInt(await collectorContract.getFlashLoanFeePercentage());
        assert.equal(liveBalancerFee.feePercentage, livePercentage, `${networkId}: Balancer fee read mismatch`);

        // Vault balances are the flash-loan capacity for each token. A zero balance is valid for
        // an individual asset (e.g. BSC BUSD/BTCB), so assert at least one configured asset and the
        // wrapped native token have liquidity.
        const vaultBalances = {};
        for (const [symbol, token] of Object.entries(net.tokens)) {
          const erc20 = new ethers.Contract(token.address, ERC20_ABI, provider);
          vaultBalances[symbol] = BigInt(await erc20.balanceOf(balancerVault));
        }
        const wrappedKey = Object.keys(net.tokens).find(
          (s) => net.tokens[s].address.toLowerCase() === net.wrappedNative.toLowerCase()
        );
        assert.ok(vaultBalances[wrappedKey] > 0n, `${networkId}: Balancer Vault holds no ${wrappedKey}`);
        assert.ok(
          Object.values(vaultBalances).some((b) => b > 0n),
          `${networkId}: Balancer Vault holds none of the configured tokens`
        );
        const wrappedLiquidity = await chain.getBalancerFlashLiquidity(provider, net, net.wrappedNative);
        assert.equal(wrappedLiquidity.liquidity, vaultBalances[wrappedKey]);

        // ---- Router/factory/pair metadata for every configured DEX (enabled and disabled) -----
        const wrappedSymbol = Object.keys(net.tokens).find(
          (s) => net.tokens[s].address.toLowerCase() === net.wrappedNative.toLowerCase()
        );
        assert.ok(wrappedSymbol, `${networkId}: wrapped native token not found`);

        for (const dex of net.dexes) {
          const code = await provider.getCode(dex.router);
          assert.ok(code.length > 2, `${networkId}/${dex.id}: router has no code`);
          const router = new ethers.Contract(dex.router, ROUTER_ABI, provider);
          const factoryAddress = await router.factory();
          assert.equal(
            factoryAddress.toLowerCase(),
            dex.factory.toLowerCase(),
            `${networkId}/${dex.id}: factory mismatch`
          );
          const factoryCode = await provider.getCode(factoryAddress);
          assert.ok(factoryCode.length > 2, `${networkId}/${dex.id}: factory has no code`);
          if (dex.enabled !== false) {
            const routerWeth = await router.WETH();
            assert.ok(ethers.isAddress(routerWeth) && routerWeth !== ethers.ZeroAddress, `${networkId}/${dex.id}: router.WETH()`);
            // Sepolia's configured wrapped token is Aave's test WETH; the Uniswap/Sushi routers still
            // expose the canonical WETH9 address in WETH(), while their factory pairs use Aave WETH.
            if (networkId !== 'sepolia') {
              assert.equal(
                routerWeth.toLowerCase(),
                net.wrappedNative.toLowerCase(),
                `${networkId}/${dex.id}: router.WETH() mismatch`
              );
            }
          }
          for (const [baseSym, quoteSym] of net.pairs) {
            await liveReserves(provider, factoryAddress, net.tokens[baseSym], net.tokens[quoteSym]);
          }
          if (dex.id === 'camelot') {
            const [standardSel, supportingSel] = [
              ethers.id('swapExactTokensForTokens(uint256,uint256,address[],address,uint256)').slice(2, 10),
              ethers.id('swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,address,uint256)').slice(2, 10),
            ];
            const hex = code.slice(2).toLowerCase();
            assert.equal(hex.includes(standardSel), false, 'Camelot must not expose the standard V2 selector');
            assert.equal(hex.includes(supportingSel), true, 'Camelot referrer/fee-on-transfer selector expected');
          }
        }

        // ---- V3 config verification (router/factory/quoter + every configured tier/pair) -----
        const activeV3Pools = [];
        for (const dex of (net.v3 && net.v3.dexes) || []) {
          const routerCode = await provider.getCode(dex.router);
          assert.ok(routerCode.length > 2, `${networkId}/${dex.id}: V3 router has no code`);
          const swapSelector = ethers
            .id('exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))')
            .slice(2, 10);
          assert.ok(
            routerCode.slice(2).toLowerCase().includes(swapSelector),
            `${networkId}/${dex.id}: V3 router lacks SwapRouter02 exactInputSingle selector`
          );
          const router = new ethers.Contract(dex.router, V3_ROUTER_ABI, provider);
          const factoryAddress = await router.factory();
          assert.equal(
            factoryAddress.toLowerCase(),
            dex.factory.toLowerCase(),
            `${networkId}/${dex.id}: V3 router.factory() mismatch`
          );
          assert.ok((await provider.getCode(factoryAddress)).length > 2, `${networkId}/${dex.id}: V3 factory has no code`);
          const quoterCode = await provider.getCode(dex.quoter);
          assert.ok(quoterCode.length > 2, `${networkId}/${dex.id}: V3 quoter has no code`);
          const quoteSelector = ethers
            .id('quoteExactInputSingle((address,address,uint256,uint24,uint160))')
            .slice(2, 10);
          assert.ok(
            quoterCode.slice(2).toLowerCase().includes(quoteSelector),
            `${networkId}/${dex.id}: V3 quoter lacks QuoterV2 quoteExactInputSingle selector`
          );
          const factory = new ethers.Contract(factoryAddress, V3_FACTORY_ABI, provider);
          for (const fee of dex.feeTiers) {
            const tickSpacing = Number(await factory.feeAmountTickSpacing(fee));
            assert.ok(tickSpacing > 0, `${networkId}/${dex.id}: V3 fee tier ${fee} is not enabled on the factory`);
          }
          let dexActive = 0;
          for (const [baseSym, quoteSym] of net.pairs) {
            const baseToken = net.tokens[baseSym];
            const quoteToken = net.tokens[quoteSym];
            for (const fee of dex.feeTiers) {
              const poolAddress = await factory.getPool(baseToken.address, quoteToken.address, fee);
              if (!poolAddress || poolAddress === ethers.ZeroAddress) continue;
              assert.ok((await provider.getCode(poolAddress)).length > 2, `${networkId}/${dex.id}: V3 pool has no code`);
              const pool = new ethers.Contract(poolAddress, V3_POOL_ABI, provider);
              const [liquidity, token0, token1, onchainFee] = await Promise.all([
                pool.liquidity(),
                pool.token0(),
                pool.token1(),
                pool.fee(),
              ]);
              assert.equal(Number(onchainFee), fee, `${networkId}/${dex.id}: V3 pool fee mismatch`);
              assert.deepEqual(
                [token0.toLowerCase(), token1.toLowerCase()].sort(),
                [baseToken.address.toLowerCase(), quoteToken.address.toLowerCase()].sort(),
                `${networkId}/${dex.id}: V3 pool tokens mismatch`
              );
              if (BigInt(liquidity) > 0n) {
                dexActive += 1;
                activeV3Pools.push({
                  dex,
                  baseSym,
                  quoteSym,
                  fee,
                  pool: poolAddress,
                  liquidity: BigInt(liquidity),
                });
              }
            }
          }
          assert.ok(dexActive > 0, `${networkId}/${dex.id}: no active V3 pool on any configured pair`);
        }

        // ---- Real swap on every enabled router; output matches getAmountOut within 1 wei ----
        const wallet = new ethers.Wallet(HARDHAT_KEYS[0], provider);
        await rpc(node.url, 'hardhat_setBalance', [wallet.address, '0x' + (10n ** 20n).toString(16)]);
        const pair = net.pairs.find(([baseSym]) => baseSym === wrappedSymbol);
        assert.ok(pair, `${networkId}: no configured pair with wrapped native base`);
        const [baseSym, quoteSym] = pair;
        const baseToken = net.tokens[baseSym];
        const quoteToken = net.tokens[quoteSym];
        const weth = new ethers.Contract(net.wrappedNative, WETH_ABI, wallet);
        const quote = new ethers.Contract(quoteToken.address, ERC20_ABI, wallet);
        const latest = await provider.getBlock('latest');
        const deadline = BigInt(latest.timestamp + 3600);

        for (const dex of enabledDexes(net)) {
          // Pick the first wrapped-native pair whose tiny test trade has a non-zero quote. Dust
          // pools (e.g. Polygon ApeSwap WPOL/USDC, ~0.7 WPOL) round to zero even at 1/100000 of
          // reserves; the scanner filters them by minPoolLiquidityUsd, and the router rejects a
          // zero-output swap.
          let chosen = null;
          for (const [bSym, qSym] of net.pairs) {
            if (bSym !== wrappedSymbol) continue;
            const bTok = net.tokens[bSym];
            const qTok = net.tokens[qSym];
            const reserves = await liveReserves(provider, dex.factory, bTok, qTok);
            const amountIn = reserves.reserveX / 100000n > 0n ? reserves.reserveX / 100000n : reserves.reserveX / 1000n;
            assert.ok(amountIn > 0n, `${networkId}/${dex.id}: cannot pick swap amount`);
            const expectedOut = getAmountOut(amountIn, reserves.reserveX, reserves.reserveY, dex.feeBps);
            if (expectedOut > 0n) {
              chosen = { bSym, qSym, bTok, qTok, reserves, amountIn, expectedOut };
              break;
            }
          }
          assert.ok(chosen, `${networkId}/${dex.id}: no wrapped-native pair produces a non-zero V2 quote`);
          const { bSym, qSym, bTok, qTok, amountIn, expectedOut } = chosen;
          const dexQuote = new ethers.Contract(qTok.address, ERC20_ABI, wallet);

          const nativeBefore = await provider.getBalance(wallet.address);
          assert.ok(nativeBefore > amountIn, 'test wallet needs native for wrapping');
          await (await weth.deposit({ value: amountIn })).wait();
          const router = new ethers.Contract(
            dex.router,
            [
              'function swapExactTokensForTokens(uint256,uint256,address[],address,uint256) returns (uint256[])',
            ],
            wallet
          );
          const quoteBefore = await dexQuote.balanceOf(wallet.address);
          const approveTx = await new ethers.Contract(bTok.address, WETH_ABI, wallet).approve(dex.router, amountIn);
          await approveTx.wait();
          const swapTx = await router.swapExactTokensForTokens(
            amountIn,
            0n,
            [bTok.address, qTok.address],
            wallet.address,
            deadline,
            { gasLimit: 1500000n }
          );
          const receipt = await swapTx.wait();
          assert.equal(receipt.status, 1, `${networkId}/${dex.id}: swap reverted`);
          const quoteAfter = await dexQuote.balanceOf(wallet.address);
          const actualOut = quoteAfter - quoteBefore;
          const diff = actualOut >= expectedOut ? actualOut - expectedOut : expectedOut - actualOut;
          assert.ok(
            diff <= 1n,
            `${networkId}/${dex.id} (${bSym}/${qSym}): actual ${actualOut} vs getAmountOut ${expectedOut} (diff ${diff} wei)`
          );
        }

        // ---- Real V3 swap through each enabled V3 router; output matches QuoterV2 -----------
        const v3AmountIn = 10n ** BigInt(baseToken.decimals) / 10000n;
        assert.ok(v3AmountIn > 0n, `${networkId}: V3 swap amount is zero`);
        for (const dex of (net.v3 && net.v3.dexes) || []) {
          if (dex.enabled === false) continue;
          const candidates = activeV3Pools.filter((p) => p.dex.id === dex.id && p.baseSym === baseSym && p.quoteSym === quoteSym);
          assert.ok(candidates.length > 0, `${networkId}/${dex.id}: no active V3 pool for ${baseSym}/${quoteSym}`);
          // Prefer the tier with the deepest in-range liquidity.
          candidates.sort((a, b) => (b.liquidity > a.liquidity ? 1 : b.liquidity < a.liquidity ? -1 : 0));
          const chosen = candidates[0];
          const quoter = new ethers.Contract(dex.quoter, QUOTER_V2_ABI, provider);
          const quoteResult = await quoter.quoteExactInputSingle.staticCall({
            tokenIn: baseToken.address,
            tokenOut: quoteToken.address,
            amountIn: v3AmountIn,
            fee: chosen.fee,
            sqrtPriceLimitX96: 0n,
          });
          const quotedOut = BigInt(quoteResult[0]);
          assert.ok(quotedOut > 0n, `${networkId}/${dex.id}: QuoterV2 returned zero for ${baseSym}/${quoteSym} fee ${chosen.fee}`);

          await (await weth.deposit({ value: v3AmountIn })).wait();
          await (
            await new ethers.Contract(baseToken.address, WETH_ABI, wallet).approve(dex.router, v3AmountIn)
          ).wait();
          const v3Router = new ethers.Contract(dex.router, V3_ROUTER_ABI, wallet);
          const quoteBefore = await quote.balanceOf(wallet.address);
          const swapTx = await v3Router.exactInputSingle(
            {
              tokenIn: baseToken.address,
              tokenOut: quoteToken.address,
              fee: chosen.fee,
              recipient: wallet.address,
              amountIn: v3AmountIn,
              amountOutMinimum: 0n,
              sqrtPriceLimitX96: 0n,
            },
            { gasLimit: 1500000n }
          );
          const receipt = await swapTx.wait();
          assert.equal(receipt.status, 1, `${networkId}/${dex.id}: V3 swap reverted`);
          const actualOut = (await quote.balanceOf(wallet.address)) - quoteBefore;
          const diff = actualOut >= quotedOut ? actualOut - quotedOut : quotedOut - actualOut;
          assert.ok(
            diff <= 1n,
            `${networkId}/${dex.id} (${baseSym}/${quoteSym} fee ${chosen.fee}): V3 actual ${actualOut} vs quote ${quotedOut} (diff ${diff} wei)`
          );
        }

        // ---- Step 5: live fee schedule, gas->asset conversion, eth_estimateGas wiring -------
        const feeInfo = await chain.getFeeInfo(provider);
        assert.ok(feeInfo.gasPrice > 0n, `${networkId}: live gas price is zero`);
        assert.equal(
          feeInfo.eip1559,
          networkId !== 'bsc',
          `${networkId}: unexpected EIP-1559 detection (baseFeePerGas ${feeInfo.baseFeePerGas})`
        );
        if (feeInfo.eip1559) {
          assert.ok(feeInfo.baseFeePerGas > 0n, `${networkId}: EIP-1559 base fee must be positive`);
          assert.ok(
            feeInfo.maxFeePerGas >= feeInfo.baseFeePerGas + feeInfo.maxPriorityFeePerGas,
            `${networkId}: maxFeePerGas below baseFee + priority fee`
          );
          assert.equal(feeInfo.gasPrice, feeInfo.maxFeePerGas);
        } else {
          assert.equal(feeInfo.maxFeePerGas, null);
          assert.equal(feeInfo.baseFeePerGas, 0n);
        }

        // Gas in wrapped native priced into the non-native quote token against real fork reserves.
        const v2Dex = enabledDexes(net)[0];
        const livePool = await liveReserves(provider, v2Dex.factory, baseToken, quoteToken);
        const gasCostWei = feeInfo.gasPrice * 300000n;
        const gasQuote = await real.convertGasToAsset({
          provider,
          network: net,
          pair: { base: baseToken, quote: quoteToken },
          pools: [
            {
              name: v2Dex.name,
              version: 2,
              feeBps: v2Dex.feeBps,
              reserveX: livePool.reserveX,
              reserveY: livePool.reserveY,
              liquidityUsd: 1n,
            },
          ],
          asset: quoteToken,
          gasCostWei,
        });
        assert.equal(gasQuote.source, 'dex-quote', `${networkId}: live V2 gas quote failed: ${gasQuote.error}`);
        assert.equal(
          gasQuote.amount,
          getAmountOut(gasCostWei, livePool.reserveX, livePool.reserveY, v2Dex.feeBps),
          `${networkId}: live V2 gas quote mismatch`
        );

        // Gas in wrapped native priced through a live QuoterV2 V3 pool (when one is active).
        const liveV3 = activeV3Pools.find((p) => {
          const dexCfg = ((net.v3 && net.v3.dexes) || []).find((d) => d.id === p.dex.id);
          return p.baseSym === baseSym && p.quoteSym === quoteSym && dexCfg && dexCfg.enabled !== false;
        });
        if (liveV3) {
          const expectedV3 = BigInt(
            await chain.quoteV3ExactInputSingle({
              provider,
              quoter: liveV3.dex.quoter,
              tokenIn: net.wrappedNative,
              tokenOut: quoteToken.address,
              amountIn: gasCostWei,
              fee: liveV3.fee,
            })
          );
          assert.ok(expectedV3 > 0n, `${networkId}: QuoterV2 returned 0 for the gas amount`);
          const gasV3Quote = await real.convertGasToAsset({
            provider,
            network: net,
            pair: { base: baseToken, quote: quoteToken },
            pools: [
              {
                name: `${liveV3.dex.name} ${liveV3.fee}`,
                version: 3,
                quoter: liveV3.dex.quoter,
                fee: liveV3.fee,
                liquidityUsd: 1n,
              },
            ],
            asset: quoteToken,
            gasCostWei,
          });
          assert.equal(gasV3Quote.source, 'dex-quote', `${networkId}: live V3 gas quote failed: ${gasV3Quote.error}`);
          assert.equal(gasV3Quote.amount, expectedV3, `${networkId}: live V3 gas quote mismatch`);
        }

        // Deploy the real contract against the live Aave provider and exercise eth_estimateGas
        // through chain.estimateExecuteGas (amount 0 must be rejected with the decoded BadParams).
        const artifact = loadArtifact({ quiet: true });
        const arbFactory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);
        const forkRouter = enabledDexes(net)[0].router;
        const arb = await arbFactory.deploy(net.aave.addressesProvider, [forkRouter]);
        await arb.waitForDeployment();
        const arbAddress = await arb.getAddress();
        let estimateErr = null;
        try {
          await chain.estimateExecuteGas({
            provider,
            artifact,
            contractAddress: arbAddress,
            from: wallet.address,
            asset: baseToken.address,
            amount: 0n,
            params: {
              routerBuy: forkRouter,
              routerSell: forkRouter,
              pathBuy: [baseToken.address, quoteToken.address],
              pathSell: [quoteToken.address, baseToken.address],
              minProfit: 0n,
              deadline,
            },
          });
        } catch (err) {
          estimateErr = err;
        }
        assert.ok(estimateErr, `${networkId}: eth_estimateGas with amount 0 must revert`);
        assert.equal(
          estimateErr.revert && estimateErr.revert.name,
          'BadParams',
          `${networkId}: eth_estimateGas revert was not decoded as BadParams`
        );
      } finally {
        provider.destroy();
        await node.stop();
      }
    }
  );
}
