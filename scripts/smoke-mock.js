'use strict';

/**
 * In-memory wallet bridge + trade backend used ONLY by `npm run smoke`
 * (enabled by FLASHLOAN_ARB_SMOKE=1 together with FLASHLOAN_ARB_SMOKE_MOCK=1 in app/main.js).
 *
 * Live-scan and dry-run paths are deterministic fixtures. Trade-workspace transactions are mocked per
 * network (Base / Ethereum / Arbitrum mainnets and the Sepolia testnet, each with its own state file) so the
 * full UI flow (connect -> [faucet -> wrap on Sepolia] -> deploy -> preview -> execute -> history/P&L) can be
 * verified headlessly without public RPC availability, a real MetaMask, or real funds.
 */

const { getNetwork, enabledVenues } = require('../src/config');
const { fmtAmount, parseAmount } = require('../src/format');
const testnet = require('../app/testnet');

const SEPOLIA_ID = 'sepolia';
const LIVE_NETWORKS = ['base', 'ethereum', 'arbitrum'];
const MOCK_ACCOUNT = '0x7a3F9c2B1d4E5F60718293A4B5c6d7e8F9012345';
const MOCK_CONTRACT = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const FEE_RAW = '21000000000000'; // 0.000021 ETH
const FEE_EXEC_RAW = '42000000000000'; // 0.000042 ETH
const FEE_HUMAN = fmtAmount(BigInt(FEE_RAW), 18, { maxFrac: 8 });
const FEE_EXEC_HUMAN = fmtAmount(BigInt(FEE_EXEC_RAW), 18, { maxFrac: 8 });

const MOCK_BALANCES = {
  ETH: { raw: '250000000000000000', human: '0.25' },
  WETH: { raw: '50000000000000000', human: '0.05' },
  USDC: { raw: '10000000000', human: '10,000' },
  USDT: { raw: '5000000000', human: '5,000' },
  DAI: { raw: '10000000000000000000000', human: '10,000' },
  WBTC: { raw: '1000000', human: '0.01' },
  CBBTC: { raw: '5000000', human: '0.05' },
  CBETH: { raw: '200000000000000000', human: '0.2' },
  EURC: { raw: '2000000000', human: '2,000' },
  LINK: { raw: '100000000000000000000', human: '100' },
  AAVE: { raw: '5000000000000000000', human: '5' },
};

function netInfo(network) {
  const testnetNet = Boolean(network.testnet);
  return {
    id: network.id,
    label: network.label,
    chainId: network.chainId,
    nativeSymbol: network.nativeSymbol,
    explorerTx: network.explorerTx,
    testnet: testnetNet,
    mode: testnetNet ? 'testnet' : 'live',
    tradeEnabled: testnetNet || LIVE_NETWORKS.includes(network.id),
  };
}

function shortLabel(network) {
  return String(network.label || network.id).replace(/\s+Testnet$/i, '');
}

function assertTradeEnabled(network) {
  if (network.testnet || LIVE_NETWORKS.includes(network.id)) return;
  throw new Error(`${network.label} is not enabled for in-app live deployment or trading. Use Base, Ethereum, Arbitrum One (${network.label} is available for read-only scans).`);
}

function fakeHash(seed) {
  const hex = Buffer.from(String(seed)).toString('hex').replace(/[^0-9a-f]/g, '');
  return `0x${(hex + '0'.repeat(64)).slice(0, 64)}`;
}

function createMockBridge() {
  let account = null;
  let chainId = null;
  const bridge = {
    targetChainId: 11155111,
    get url() {
      return `http://127.0.0.1:0/#token=smoke-mock&chain=${bridge.targetChainId}`;
    },
    get baseUrl() {
      return bridge.url;
    },
    async open() {
      return bridge.url;
    },
    async connect({ chainId: target = 11155111 } = {}) {
      account = MOCK_ACCOUNT;
      chainId = Number(target) || 11155111;
      return { account, chainId };
    },
    disconnect() {
      account = null;
      chainId = null;
      return this.getStatus();
    },
    getStatus() {
      return {
        running: true,
        browserConnected: Boolean(account),
        provider: 'MetaMask (smoke mock)',
        connected: Boolean(account),
        account,
        chainId,
        pending: false,
        lastPollAt: Date.now(),
      };
    },
    async close() {},
  };
  return bridge;
}

function createMockBackend({ realBackend, wallet, stateDir }) {
  const stateDirFn = typeof stateDir === 'function' ? stateDir : () => stateDir;
  const selectedNetwork = (networkName) => getNetwork(networkName || SEPOLIA_ID);

  function addEntry(entry, mutate, networkId = SEPOLIA_ID) {
    const loaded = testnet.loadState(stateDirFn(), networkId);
    loaded.state.history.push(entry);
    if (mutate) mutate(loaded.state);
    testnet.saveState(stateDirFn(), loaded.state, networkId);
  }

  function explorerTx(net, hash) {
    return `${net.explorerTx}${hash}`;
  }

  function mockRoute(opts, contractAddress, routeNetwork = selectedNetwork()) {
    const flashAsset = 'USDC';
    const otherAsset = 'WETH';
    const flash = routeNetwork.tokens[flashAsset];
    const other = routeNetwork.tokens[otherAsset];
    const live = !routeNetwork.testnet;
    const netProfit = 640_690_000n; // 640.69 USDC (6 decimals)
    const simulated = 641_120_000n; // 641.12 USDC
    // Live previews must show a positive result after gas (the backend refuses live execution otherwise).
    const netAfterGas = live ? netProfit - 1_420_000n : null; // 639.27 USDC after 1.42 USDC of gas
    const minProfitHuman = opts.minProfitHuman || '0.01';
    const minProfitRaw = parseAmount(minProfitHuman, flash.decimals, 'min-profit');
    return {
      ok: true,
      reason: 'route',
      mode: 'real-dry-run',
      network: netInfo(routeNetwork),
      pair: 'WETH/USDC',
      flashAsset,
      flashDecimals: flash.decimals,
      flashAssetAddress: flash.address,
      otherAsset,
      otherDecimals: other.decimals,
      otherAssetAddress: other.address,
      direction: 'Y',
      route: { firstDex: 'Uniswap V2', firstDexId: 'uniswap-v2', secondDex: 'SushiSwap', secondDexId: 'sushiswap' },
      amountHuman: '26,087.74',
      amountRaw: '26087740000',
      out1Human: '8.42',
      out2Human: '26,741.48',
      premiumHuman: '13.04387',
      premiumRaw: '13043870',
      expectedNetProfitHuman: '640.69',
      expectedNetProfitRaw: netProfit.toString(),
      netAfterGasHuman: live ? '639.27' : null,
      netAfterGasRaw: live ? netAfterGas.toString() : null,
      netAfterGasPositive: live ? true : null,
      gasNetted: live,
      gasCostWei: '1200000000000000',
      gasCostNativeHuman: '0.0012',
      nativeSymbol: routeNetwork.nativeSymbol,
      roiPct: 2.456,
      profitableBeforeGas: true,
      profitableAfterGas: live,
      minProfitHuman,
      minProfitRaw: minProfitRaw.toString(),
      contractAddress,
      contractOwner: MOCK_ACCOUNT,
      contractSimulation: true,
      simulatedProfitHuman: testnet.fmtSigned(simulated, flash.decimals, 8),
      simulatedProfitRaw: simulated.toString(),
      simulationError: null,
      blockNumber: 21_000_124,
      premiumBps: routeNetwork.aave.premiumBps,
      executed: false,
      note: `Simulated with eth_call against the deployed contract at ${contractAddress}. Nothing was sent.`,
    };
  }

  return {
    listNetworks: realBackend.listNetworks,
    async scanReal({ networkName, pairs = [], assetSymbol } = {}) {
      const selected = getNetwork(networkName || 'base');
      const pair = Array.isArray(pairs) && pairs.length ? pairs[0] : selected.pairs[0].join('/');
      const [base, quote] = pair.split('/');
      const flashAsset = assetSymbol || base;
      const otherAsset = flashAsset === base ? quote : base;
      return {
        ok: true,
        network: netInfo(selected),
        rpc: 'smoke-mock://read-only',
        block: 21_000_000,
        premiumBps: selected.aave.premiumBps,
        premiumPct: selected.aave.premiumBps / 100,
        gasPriceGwei: 2,
        gasPriceText: '2.00 gwei',
        scannedAt: new Date().toISOString(),
        durationMs: 42,
        performance: { processCpuMs: 1.2, rssMb: 80, heapUsedMb: 20, heapDeltaMb: 0.4 },
        demoData: true,
        results: [{
          pair,
          base,
          quote,
          flashAsset,
          otherAsset,
          nativeSymbol: selected.nativeSymbol,
          pools: [
            { dex: 'Uniswap V2', version: 2, reserveXRaw: '1000000000000000000000', reserveYRaw: '3000000000000', reserveXHuman: '1,000', reserveYHuman: '3,000,000', liquidityUsd: '6000000000000', feeBps: 30, price: 3000 },
            { dex: 'SushiSwap', version: 2, reserveXRaw: '1000000000000000000000', reserveYRaw: '3004500000000', reserveXHuman: '1,000', reserveYHuman: '3,004,500', liquidityUsd: '5900000000000', feeBps: 30, price: 3004.5 },
          ],
          priceGapText: '0.15%',
          priceGapPct: 0.15,
          plan: null,
          alternatives: [],
          errors: [],
          status: 'no-opportunity',
          statusLabel: 'No edge',
          flashLiquidityHuman: '500',
          flashLiquiditySource: 'smoke fixture',
          maxAmountHuman: '100',
          gasNetted: false,
          profitableBeforeGas: false,
          profitableAfterGas: false,
          executable: false,
        }],
        summary: { pairs: 1, withPlan: 0, profitable: 0, profitBeforeGas: 0, unprofitable: 1 },
      };
    },

    async connectTestnet({ bridge = wallet, networkName } = {}) {
      const net = selectedNetwork(networkName);
      const res = await bridge.connect({ chainId: net.chainId, chainName: shortLabel(net) });
      return { ok: true, account: res.account, chainId: res.chainId };
    },

    async getTestnetView({ stateDir: dirOverride, wallet: walletInfo, networkName } = {}) {
      const dir = dirOverride || stateDirFn();
      const net = selectedNetwork(networkName);
      const status = walletInfo && typeof walletInfo === 'object' ? walletInfo : wallet.getStatus();
      const base = await realBackend.getTestnetView({ stateDir: dir, wallet: status, provider: null, networkName: net.id });
      const loaded = testnet.loadState(dir, net.id);
      const state = loaded.state;
      const account = typeof status.account === 'string' && testnet.ADDRESS_RE.test(status.account) ? status.account : null;
      const chainId = status.chainId === null || status.chainId === undefined ? null : Number(status.chainId);
      const routers = enabledVenues(net).map((d) => String(d.router).toLowerCase())
        .filter((r, i, list) => list.indexOf(r) === i)
        .map((address) => ({ address, short: testnet.shortAddress(address, 8, 6), allowed: true }));

      base.rpcError = null;
      base.blockNumber = 6_500_125;
      base.gasPriceGwei = 0.001;
      base.gasPriceText = '0.001 gwei';

      base.wallet = {
        connected: Boolean(account),
        account,
        chainId,
        chainOk: chainId === null ? null : chainId === net.chainId,
        bridge: { running: true, browserConnected: true, pending: false, provider: 'MetaMask (smoke mock)' },
      };

      base.contract = {
        address: state.contractAddress,
        deployed: Boolean(state.contractAddress),
        owner: state.contractAddress ? MOCK_ACCOUNT : null,
        ownerMatches: state.contractAddress ? (account ? account.toLowerCase() === MOCK_ACCOUNT.toLowerCase() : null) : null,
        pool: state.contractAddress ? net.aave.pool : null,
        poolMatches: state.contractAddress ? true : null,
        addressesProvider: state.contractAddress ? net.aave.addressesProvider : null,
        providerMatches: state.contractAddress ? true : null,
        routers: state.contractAddress ? routers : [],
        routersOk: state.contractAddress ? true : null,
        explorerUrl: state.contractAddress ? `${net.explorerAddress}${state.contractAddress}` : null,
        error: null,
      };

      base.balances = base.balances.map((b) => {
        if (!account) return b;
        const m = MOCK_BALANCES[b.symbol];
        return m ? { ...b, raw: m.raw, human: m.human } : b;
      });

      base.pnl = testnet.computePnl(net, state.history);
      base.history = testnet.formatHistory(net, state.history);
      base.savedAt = state.updatedAt;
      return base;
    },

    async deployTestnetContract({ networkName } = {}) {
      const net = selectedNetwork(networkName);
      assertTradeEnabled(net);
      const status = wallet.getStatus();
      if (!status.account) throw new Error('Connect MetaMask first.');
      const loaded = testnet.loadState(stateDirFn(), net.id);
      const txHash = fakeHash(`deploy-${net.id}-${loaded.state.history.length}`);
      const entry = {
        id: testnet.newId('deploy'),
        type: 'deploy',
        at: new Date().toISOString(),
        status: 'success',
        account: status.account,
        network: net.id,
        txHash,
        contractAddress: MOCK_CONTRACT,
        owner: status.account,
        pool: net.aave.pool,
        feeRaw: FEE_RAW,
        gasUsed: '21000',
        blockNumber: 6_500_124,
      };
      addEntry(entry, (state) => {
        state.contractAddress = MOCK_CONTRACT;
      }, net.id);
      return {
        ok: true,
        pending: false,
        mode: net.testnet ? 'testnet' : 'live',
        network: netInfo(net),
        txHash,
        explorerUrl: explorerTx(net, txHash),
        status: 'success',
        error: null,
        contractAddress: MOCK_CONTRACT,
        owner: status.account,
        pool: net.aave.pool,
        ownerMatches: true,
        poolMatches: true,
        feeHuman: FEE_HUMAN,
        nativeSymbol: net.nativeSymbol,
        blockNumber: 6_500_124,
      };
    },

    async mintTestnetToken({ symbol, networkName } = {}) {
      const net = selectedNetwork(networkName);
      assertTradeEnabled(net);
      const status = wallet.getStatus();
      if (!status.account) throw new Error('Connect MetaMask first.');
      const token = net.tokens[symbol];
      if (!token) throw new Error(`Unknown token ${symbol}`);
      if (!token.faucetAmount) throw new Error(`${symbol} has no faucet on ${shortLabel(net)}.`);
      const amountHuman = token.faucetAmount;
      const amountRaw = parseAmount(amountHuman, token.decimals, 'faucet amount');
      const txHash = fakeHash(`faucet-${net.id}-${symbol}-${Date.now()}`);
      const entry = {
        id: testnet.newId('mint'),
        type: 'faucet',
        at: new Date().toISOString(),
        status: 'success',
        account: status.account,
        network: net.id,
        symbol,
        amountRaw: amountRaw.toString(),
        amountHuman,
        txHash,
        feeRaw: FEE_RAW,
        gasUsed: '55000',
        blockNumber: 6_500_125,
      };
      addEntry(entry, undefined, net.id);
      return {
        ok: true,
        pending: false,
        txHash,
        explorerUrl: explorerTx(net, txHash),
        status: 'success',
        error: null,
        symbol,
        amountHuman,
        feeHuman: FEE_HUMAN,
        nativeSymbol: net.nativeSymbol,
      };
    },

    async wrapTestnetEth({ amountHuman, networkName } = {}) {
      const net = selectedNetwork(networkName);
      assertTradeEnabled(net);
      const status = wallet.getStatus();
      if (!status.account) throw new Error('Connect MetaMask first.');
      const amountRaw = parseAmount(String(amountHuman || '').trim(), 18, 'wrap amount');
      if (amountRaw <= 0n) throw new Error('Wrap amount must be greater than 0.');
      const amountText = fmtAmount(amountRaw, 18, { maxFrac: 6 });
      const txHash = fakeHash(`wrap-${net.id}-${amountText}-${Date.now()}`);
      const wrappedSymbol = Object.keys(net.tokens).find((s) => net.tokens[s].address.toLowerCase() === net.wrappedNative.toLowerCase()) || 'WETH';
      const entry = {
        id: testnet.newId('wrap'),
        type: 'wrap',
        at: new Date().toISOString(),
        status: 'success',
        account: status.account,
        network: net.id,
        symbol: wrappedSymbol,
        amountRaw: amountRaw.toString(),
        amountHuman: amountText,
        txHash,
        feeRaw: FEE_RAW,
        gasUsed: '46000',
        blockNumber: 6_500_125,
      };
      addEntry(entry, undefined, net.id);
      return {
        ok: true,
        pending: false,
        txHash,
        explorerUrl: explorerTx(net, txHash),
        status: 'success',
        error: null,
        symbol: wrappedSymbol,
        amountHuman: amountText,
        feeHuman: FEE_HUMAN,
        nativeSymbol: net.nativeSymbol,
      };
    },

    async dryRunReal(opts = {}) {
      const net = selectedNetwork(opts.networkName);
      const loaded = testnet.loadState(stateDirFn(), net.id);
      const contractAddress = opts.contractAddress || loaded.state.contractAddress || null;
      if (contractAddress) return mockRoute(opts, contractAddress, net);
      return mockRoute(opts, MOCK_CONTRACT, net);
    },

    // Deterministic Swap watch fixtures: two synthetic swaps are pushed right after start so the
    // smoke test can verify the live feed renders without any RPC access.
    async startWatch({ networkName, pairs = [], onSwap, onStatus } = {}) {
      const selected = getNetwork(networkName || 'base');
      const pairLabel = (Array.isArray(pairs) && pairs[0]) || selected.pairs[0].join('/');
      const [base, quote] = pairLabel.split('/');
      const baseToken = selected.tokens[base];
      const quoteToken = selected.tokens[quote];
      const mkSwap = (i) => ({
        kind: 'swap',
        network: selected.id,
        pool: `0x${'ab'.repeat(20)}`,
        pair: pairLabel,
        dexId: 'uniswap-v2',
        dexName: 'Uniswap V2',
        venueId: 'uniswap-v2',
        version: 2,
        feeBps: 30,
        tokenIn: { symbol: i ? quote : base, address: i ? quoteToken.address : baseToken.address, decimals: i ? quoteToken.decimals : baseToken.decimals },
        tokenOut: { symbol: i ? base : quote, address: i ? baseToken.address : quoteToken.address, decimals: i ? baseToken.decimals : quoteToken.decimals },
        amountInRaw: i ? '2500000000' : '1000000000000000000',
        amountOutRaw: i ? '333333333333333333' : '2500000000',
        amountIn: i ? '2500' : '1',
        amountOut: i ? '0.333333333333333333' : '2500',
        txHash: fakeHash(`watch-${i}-${Date.now()}`),
        blockNumber: 6_500_130 + i,
        logIndex: i,
      });
      setTimeout(() => {
        onSwap?.(mkSwap(0));
        onStatus?.({ running: true, pools: 2, swaps: 1, lastBlock: 6_500_130, failures: 0 });
      }, 50);
      setTimeout(() => onSwap?.(mkSwap(1)), 150);
      return {
        ok: true,
        network: selected.id,
        pairs: Array.isArray(pairs) && pairs.length ? pairs : [pairLabel],
        pools: 2,
        venues: ['uniswap-v2'],
        discoveryErrors: [],
        status: { running: true, pools: 2, swaps: 0, lastBlock: 6_500_129, failures: 0 },
      };
    },

    async stopWatch() {
      return { ok: true, running: false, status: { running: false, pools: 2, swaps: 2, failures: 0, stopReason: 'user' } };
    },

    watchStatus() {
      return null;
    },

    // Deterministic sniper fixtures: delegates to the real SniperEngine (backend.js) with an injected
    // scan row, so the smoke test exercises the real filtering, dedupe, event and staging logic without RPC.
    async startSniper({
      networkName,
      pairs = [],
      assetSymbol,
      maxAmountHuman,
      minLiquidityUsd,
      minNetBps,
      minNetHuman,
      intervalMs,
      onOpportunity,
      onStatus,
      onError,
      onStop,
    } = {}) {
      const selected = getNetwork(networkName || 'base');
      const pairList = Array.isArray(pairs) && pairs.length ? pairs : [selected.pairs[0].join('/')];
      const [baseSymbol, quoteSymbol] = pairList[0].split('/');
      const flashAsset = assetSymbol || baseSymbol;
      const otherAsset = flashAsset === baseSymbol ? quoteSymbol : baseSymbol;
      const mkRow = (pair, flashSym, otherSym, netProfitRaw, gasCostRaw, netAfterRaw) => {
        const decimals = selected.tokens[flashSym].decimals;
        const unit = 10n ** BigInt(decimals);
        const amountIn = 10n * unit;
        const premium = (amountIn * 5n) / 10000n;
        const netProfit = netProfitRaw ?? unit / 5n; // 0.2 token before gas
        const gasCostAsset = gasCostRaw ?? unit / 50n; // 0.02 token
        const netAfterGas = netAfterRaw ?? netProfit - gasCostAsset; // 0.18 token after gas
        const [b, q] = pair.split('/');
        const direction = flashSym === b ? 'X' : 'Y';
        return {
          pair,
          base: b,
          quote: q,
          blockNumber: 21_000_000,
          direction,
          flashAsset: flashSym,
          otherAsset: otherSym,
          pools: [
            { dex: 'Uniswap V2', dexId: 'uniswap-v2', version: 2 },
            { dex: 'SushiSwap', dexId: 'sushiswap', version: 2 },
          ],
          priceGapPct: 0.42,
          flashProvider: 'aave',
          flashProviderLabel: 'Aave V3',
          plan: {
            direction,
            amountIn: amountIn.toString(),
            out1: amountIn.toString(),
            out2: (amountIn + netProfit).toString(),
            premium: premium.toString(),
            grossProfit: (netProfit + premium).toString(),
            netProfit: netProfit.toString(),
            firstDex: 'Uniswap V2',
            firstDexId: 'uniswap-v2',
            firstVersion: 2,
            firstFeeBps: 30,
            secondDex: 'SushiSwap',
            secondDexId: 'sushiswap',
            secondVersion: 2,
            secondFeeBps: 30,
            hops: 2,
            cycle: false,
            routeLabel: 'Uniswap V2 \u2192 SushiSwap',
          },
          gasPriceWei: 1_000_000_000n,
          gasNetted: true,
          gasCostWei: gasCostAsset,
          gasCostAsset,
          gasCostAssetSource: 'smoke fixture',
          netAfterGasWei: netAfterGas,
          profitableBeforeGas: netProfit > 0n,
          profitableAfterGas: netAfterGas > 0n,
          executable: netAfterGas > 0n,
          failed: false,
        };
      };
      const rows = [mkRow(pairList[0], flashAsset, otherAsset)];
      // A second configured pair that loses after gas: the engine must filter it out.
      const secondPair = selected.pairs.map(([a, b]) => `${a}/${b}`).find((p) => p !== pairList[0]);
      if (secondPair) {
        const [sb, sq] = secondPair.split('/');
        rows.push(mkRow(secondPair, sb, sq, 10n ** BigInt(selected.tokens[sb].decimals) / 1000n, null, -(10n ** BigInt(selected.tokens[sb].decimals)) / 100n));
      }
      return realBackend.startSniper({
        networkName: selected.id,
        pairs: pairList,
        assetSymbol,
        maxAmountHuman,
        minLiquidityUsd,
        minNetBps,
        minNetHuman,
        intervalMs: Math.max(2000, Number(intervalMs) || 15000),
        onOpportunity,
        onStatus,
        onError,
        onStop,
        scan: async () => rows,
      });
    },

    async stopSniper() {
      return realBackend.stopSniper();
    },

    sniperStatus() {
      return realBackend.sniperStatus();
    },

    // Deterministic liquidation scan fixture: two underwater positions (one with an eMode bonus)
    // so the read-only Aave card can render without any RPC access.
    async scanLiquidations({ networkName, onProgress } = {}) {
      const selected = getNetwork(networkName || 'base');
      const { CAVEATS } = require('../src/liquidations');
      for (const stage of ['connect', 'discover', 'accounts', 'reserves', 'emode', 'balances', 'estimate']) {
        onProgress?.({ stage });
      }
      const usdc = { symbol: 'USDC', address: selected.tokens.USDC ? selected.tokens.USDC.address : `0x${'11'.repeat(20)}`, decimals: 6, priceUsd: 1, balance: '11975300000' };
      const weth = { symbol: 'WETH', address: selected.tokens.WETH ? selected.tokens.WETH.address : `0x${'22'.repeat(20)}`, decimals: 18, priceUsd: 3000, balance: '4115223333333333333' };
      return {
        network: selected.id,
        chainId: selected.chainId,
        blockNumber: 21_000_000,
        range: { fromBlock: 20_997_000, toBlock: 21_000_000 },
        scannedAt: new Date().toISOString(),
        discovery: { events: 42, owners: 3, checked: 3 },
        candidates: 3,
        positions: [
          {
            user: MOCK_ACCOUNT,
            healthFactor: 0.97,
            healthFactorE18: '970000000000000000',
            totalCollateralUsd: 12345.67,
            totalDebtUsd: 11975.3,
            availableBorrowsUsd: 0,
            liquidationThresholdBps: 8400,
            ltvBps: 8100,
            eModeCategory: 0,
            eModeLabel: null,
            lastActivityBlock: 20_999_500,
            pairs: [
              {
                debt: usdc,
                collateral: weth,
                liquidationBonusBps: 10500,
                protocolFeeBps: 1000,
                eModeBonusApplied: false,
                closeFactorBps: 5000,
                debtToCover: '5987650000',
                seizedCollateral: '2095677500000000000',
                bonusCollateral: '99794166666666667',
                protocolFee: '9979416666666667',
                debtToCoverUsd: 5987.65,
                bonusUsd: 299.38,
                protocolFeeUsd: 29.94,
                estimatedBonusUsd: 269.44,
              },
            ],
          },
          {
            user: '0x8f3C0a4B9e2D5c7A6F1b3E9d0C5a8B2e4D7f6A1c',
            healthFactor: 1.04,
            healthFactorE18: '1040000000000000000',
            totalCollateralUsd: 8420.1,
            totalDebtUsd: 8096.25,
            availableBorrowsUsd: 0,
            liquidationThresholdBps: 9300,
            ltvBps: 9000,
            eModeCategory: 1,
            eModeLabel: 'ETH correlated',
            lastActivityBlock: 20_999_900,
            pairs: [
              {
                debt: usdc,
                collateral: weth,
                liquidationBonusBps: 10200,
                protocolFeeBps: 0,
                eModeBonusApplied: true,
                closeFactorBps: 5000,
                debtToCover: '4048125000',
                seizedCollateral: '1376362500000000000',
                bonusCollateral: '26987500000000000',
                protocolFee: '0',
                debtToCoverUsd: 4048.13,
                bonusUsd: 80.96,
                protocolFeeUsd: 0,
                estimatedBonusUsd: 80.96,
              },
            ],
          },
        ],
        errors: [],
        caveats: CAVEATS,
        demoData: true,
      };
    },

    async executeTestnetArbitrage(opts = {}) {
      const net = selectedNetwork(opts.networkName);
      assertTradeEnabled(net);
      const status = wallet.getStatus();
      if (!status.account) throw new Error('Connect MetaMask first.');
      const loaded = testnet.loadState(stateDirFn(), net.id);
      const contractAddress = loaded.state.contractAddress;
      if (!contractAddress) throw new Error('Deploy the FlashLoanArbitrage contract first.');
      const route = mockRoute(opts, contractAddress, net);
      const profitRaw = 641_120_000n;
      const txHash = fakeHash(`arb-${net.id}-${Date.now()}`);
      const entry = {
        id: testnet.newId('arb'),
        type: 'execute',
        at: new Date().toISOString(),
        status: 'success',
        account: status.account,
        network: net.id,
        contractAddress,
        pair: route.pair,
        asset: route.flashAsset,
        assetDecimals: route.flashDecimals,
        amountRaw: route.amountRaw,
        amountHuman: route.amountHuman,
        expectedNetProfitRaw: route.expectedNetProfitRaw,
        profitRaw: profitRaw.toString(),
        premiumRaw: route.premiumRaw,
        minProfitRaw: route.minProfitRaw,
        direction: route.direction,
        route: { first: route.route.firstDex, second: route.route.secondDex },
        txHash,
        feeRaw: FEE_EXEC_RAW,
        gasUsed: '210000',
        blockNumber: 6_500_126,
      };
      addEntry(entry, undefined, net.id);
      return {
        ok: true,
        reason: 'route',
        mode: net.testnet ? 'testnet' : 'live',
        network: netInfo(net),
        executed: true,
        pending: false,
        status: 'success',
        error: null,
        txHash,
        explorerUrl: explorerTx(net, txHash),
        blockNumber: 6_500_126,
        pair: route.pair,
        asset: route.flashAsset,
        amountHuman: route.amountHuman,
        profitRaw: profitRaw.toString(),
        profitHuman: testnet.fmtSigned(profitRaw, route.flashDecimals, 8),
        profitPositive: true,
        expectedNetProfitHuman: route.expectedNetProfitHuman,
        feeRaw: FEE_EXEC_RAW,
        feeHuman: FEE_EXEC_HUMAN,
        gasUsed: '210000',
        nativeSymbol: net.nativeSymbol,
        route: entry.route,
        simulatedProfitHuman: route.simulatedProfitHuman,
      };
    },
  };
}

module.exports = { createMockBridge, createMockBackend, MOCK_ACCOUNT, MOCK_CONTRACT };
