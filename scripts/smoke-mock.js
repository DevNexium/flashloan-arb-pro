'use strict';

/**
 * In-memory wallet bridge + Sepolia testnet backend used ONLY by `npm run smoke`
 * (enabled by FLASHLOAN_ARB_SMOKE=1 together with FLASHLOAN_ARB_SMOKE_MOCK=1 in app/main.js).
 *
 * Live-scan and dry-run paths are deterministic fixtures. Testnet transactions are mocked so the full UI flow
 * (connect -> faucet -> wrap -> deploy -> preview -> execute -> history/P&L) can be verified headlessly without
 * public RPC availability, a real MetaMask, or testnet funds.
 */

const { getNetwork } = require('../src/config');
const { fmtAmount, parseAmount } = require('../src/format');
const testnet = require('../app/testnet');

const SEPOLIA_ID = 'sepolia';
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
  LINK: { raw: '100000000000000000000', human: '100' },
  AAVE: { raw: '5000000000000000000', human: '5' },
};

function fakeHash(seed) {
  const hex = Buffer.from(String(seed)).toString('hex').replace(/[^0-9a-f]/g, '');
  return `0x${(hex + '0'.repeat(64)).slice(0, 64)}`;
}

function createMockBridge() {
  let account = null;
  let chainId = null;
  return {
    async open() {
      return 'http://127.0.0.1:0/#token=smoke-mock';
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
}

function createMockBackend({ realBackend, wallet, stateDir }) {
  const stateDirFn = typeof stateDir === 'function' ? stateDir : () => stateDir;
  const network = getNetwork(SEPOLIA_ID);

  function addEntry(entry, mutate) {
    const loaded = testnet.loadState(stateDirFn());
    loaded.state.history.push(entry);
    if (mutate) mutate(loaded.state);
    testnet.saveState(stateDirFn(), loaded.state);
  }

  function explorerTx(hash) {
    return `${network.explorerTx}${hash}`;
  }

  function mockRoute(opts, contractAddress, routeNetwork = network) {
    const flashAsset = 'USDC';
    const otherAsset = 'WETH';
    const flash = routeNetwork.tokens[flashAsset];
    const other = routeNetwork.tokens[otherAsset];
    const netProfit = 640_690_000n; // 640.69 USDC (6 decimals)
    const simulated = 641_120_000n; // 641.12 USDC
    const minProfitHuman = opts.minProfitHuman || '0.01';
    const minProfitRaw = parseAmount(minProfitHuman, flash.decimals, 'min-profit');
    return {
      ok: true,
      reason: 'route',
      mode: 'real-dry-run',
      network: { id: routeNetwork.id, label: routeNetwork.label, chainId: routeNetwork.chainId, nativeSymbol: routeNetwork.nativeSymbol, explorerTx: routeNetwork.explorerTx, testnet: routeNetwork.testnet },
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
      netAfterGasHuman: null,
      netAfterGasRaw: null,
      netAfterGasPositive: null,
      gasNetted: false,
      gasCostWei: '1200000000000000',
      gasCostNativeHuman: '0.0012',
      nativeSymbol: routeNetwork.nativeSymbol,
      roiPct: 2.456,
      profitableBeforeGas: true,
      profitableAfterGas: false,
      minProfitHuman,
      minProfitRaw: minProfitRaw.toString(),
      contractAddress,
      contractOwner: MOCK_ACCOUNT,
      contractSimulation: true,
      simulatedProfitHuman: testnet.fmtSigned(simulated, flash.decimals, 8),
      simulatedProfitRaw: simulated.toString(),
      simulationError: null,
      blockNumber: 6_500_124,
      premiumBps: network.aave.premiumBps,
      executed: false,
      note: `Simulated with eth_call against the deployed contract at ${contractAddress}. Nothing was sent.`,
    };
  }

  return {
    listNetworks: realBackend.listNetworks,
    async scanReal({ networkName, pairs = [], assetSymbol } = {}) {
      const selectedNetwork = getNetwork(networkName || 'ethereum');
      const pair = Array.isArray(pairs) && pairs.length ? pairs[0] : selectedNetwork.pairs[0].join('/');
      const [base, quote] = pair.split('/');
      const baseToken = selectedNetwork.tokens[base];
      const quoteToken = selectedNetwork.tokens[quote];
      const flashAsset = assetSymbol || base;
      const otherAsset = flashAsset === base ? quote : base;
      return {
        ok: true,
        network: { id: selectedNetwork.id, label: selectedNetwork.label, chainId: selectedNetwork.chainId, nativeSymbol: selectedNetwork.nativeSymbol, explorerTx: selectedNetwork.explorerTx, testnet: selectedNetwork.testnet },
        rpc: 'smoke-mock://read-only',
        block: 21_000_000,
        premiumBps: selectedNetwork.aave.premiumBps,
        premiumPct: selectedNetwork.aave.premiumBps / 100,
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
          nativeSymbol: selectedNetwork.nativeSymbol,
          pools: [
            { dex: 'Uniswap V2', reserveXHuman: '1,000', reserveYHuman: '3,000,000', liquidityUsd: '6000000000000', feeBps: 30, price: 3000 },
            { dex: 'SushiSwap', reserveXHuman: '1,000', reserveYHuman: '3,000,000', liquidityUsd: '5900000000000', feeBps: 30, price: 3000 },
          ],
          priceGapText: '0.00%',
          priceGapPct: 0,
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

    async connectTestnet({ bridge = wallet } = {}) {
      const res = await bridge.connect({ chainId: network.chainId, chainName: 'Sepolia' });
      return { ok: true, account: res.account, chainId: res.chainId };
    },

    async getTestnetView({ stateDir: dirOverride, wallet: walletInfo } = {}) {
      const dir = dirOverride || stateDirFn();
      const status = walletInfo && typeof walletInfo === 'object' ? walletInfo : wallet.getStatus();
      const base = await realBackend.getTestnetView({ stateDir: dir, wallet: status, provider: null });
      const loaded = testnet.loadState(dir);
      const state = loaded.state;
      const account = typeof status.account === 'string' && testnet.ADDRESS_RE.test(status.account) ? status.account : null;
      const chainId = status.chainId === null || status.chainId === undefined ? null : Number(status.chainId);

      base.rpcError = null;
      base.blockNumber = 6_500_125;
      base.gasPriceGwei = 0.001;
      base.gasPriceText = '0.001 gwei';

      base.wallet = {
        connected: Boolean(account),
        account,
        chainId,
        chainOk: chainId === null ? null : chainId === network.chainId,
        bridge: { running: true, browserConnected: true, pending: false, provider: 'MetaMask (smoke mock)' },
      };

      base.contract = {
        address: state.contractAddress,
        deployed: Boolean(state.contractAddress),
        owner: state.contractAddress ? MOCK_ACCOUNT : null,
        ownerMatches: state.contractAddress ? (account ? account.toLowerCase() === MOCK_ACCOUNT.toLowerCase() : null) : null,
        pool: state.contractAddress ? network.aave.pool : null,
        poolMatches: state.contractAddress ? true : null,
        addressesProvider: state.contractAddress ? network.aave.addressesProvider : null,
        providerMatches: state.contractAddress ? true : null,
        explorerUrl: state.contractAddress ? `${network.explorerAddress}${state.contractAddress}` : null,
        error: null,
      };

      base.balances = base.balances.map((b) => {
        if (!account) return b;
        const m = MOCK_BALANCES[b.symbol];
        return m ? { ...b, raw: m.raw, human: m.human } : b;
      });

      base.pnl = testnet.computePnl(network, state.history);
      base.history = testnet.formatHistory(network, state.history);
      base.savedAt = state.updatedAt;
      return base;
    },

    async deployTestnetContract() {
      const status = wallet.getStatus();
      if (!status.account) throw new Error('Connect MetaMask first.');
      const loaded = testnet.loadState(stateDirFn());
      const txHash = fakeHash(`deploy-${loaded.state.history.length}`);
      const entry = {
        id: testnet.newId('deploy'),
        type: 'deploy',
        at: new Date().toISOString(),
        status: 'success',
        account: status.account,
        network: network.id,
        txHash,
        contractAddress: MOCK_CONTRACT,
        owner: status.account,
        pool: network.aave.pool,
        feeRaw: FEE_RAW,
        gasUsed: '21000',
        blockNumber: 6_500_124,
      };
      addEntry(entry, (state) => {
        state.contractAddress = MOCK_CONTRACT;
      });
      return {
        ok: true,
        pending: false,
        txHash,
        explorerUrl: explorerTx(txHash),
        status: 'success',
        error: null,
        contractAddress: MOCK_CONTRACT,
        owner: status.account,
        pool: network.aave.pool,
        ownerMatches: true,
        poolMatches: true,
        feeHuman: FEE_HUMAN,
        nativeSymbol: network.nativeSymbol,
        blockNumber: 6_500_124,
      };
    },

    async mintTestnetToken({ symbol } = {}) {
      const status = wallet.getStatus();
      if (!status.account) throw new Error('Connect MetaMask first.');
      const token = network.tokens[symbol];
      if (!token) throw new Error(`Unknown token ${symbol}`);
      const amountHuman = token.faucetAmount || '100';
      const amountRaw = parseAmount(amountHuman, token.decimals, 'faucet amount');
      const txHash = fakeHash(`faucet-${symbol}-${Date.now()}`);
      const entry = {
        id: testnet.newId('mint'),
        type: 'faucet',
        at: new Date().toISOString(),
        status: 'success',
        account: status.account,
        network: network.id,
        symbol,
        amountRaw: amountRaw.toString(),
        amountHuman,
        txHash,
        feeRaw: FEE_RAW,
        gasUsed: '55000',
        blockNumber: 6_500_125,
      };
      addEntry(entry);
      return {
        ok: true,
        pending: false,
        txHash,
        explorerUrl: explorerTx(txHash),
        status: 'success',
        error: null,
        symbol,
        amountHuman,
        feeHuman: FEE_HUMAN,
        nativeSymbol: network.nativeSymbol,
      };
    },

    async wrapTestnetEth({ amountHuman } = {}) {
      const status = wallet.getStatus();
      if (!status.account) throw new Error('Connect MetaMask first.');
      const amountRaw = parseAmount(String(amountHuman || '').trim(), 18, 'wrap amount');
      if (amountRaw <= 0n) throw new Error('Wrap amount must be greater than 0.');
      const amountText = fmtAmount(amountRaw, 18, { maxFrac: 6 });
      const txHash = fakeHash(`wrap-${amountText}-${Date.now()}`);
      const entry = {
        id: testnet.newId('wrap'),
        type: 'wrap',
        at: new Date().toISOString(),
        status: 'success',
        account: status.account,
        network: network.id,
        symbol: 'WETH',
        amountRaw: amountRaw.toString(),
        amountHuman: amountText,
        txHash,
        feeRaw: FEE_RAW,
        gasUsed: '46000',
        blockNumber: 6_500_125,
      };
      addEntry(entry);
      return {
        ok: true,
        pending: false,
        txHash,
        explorerUrl: explorerTx(txHash),
        status: 'success',
        error: null,
        symbol: 'WETH',
        amountHuman: amountText,
        feeHuman: FEE_HUMAN,
        nativeSymbol: network.nativeSymbol,
      };
    },

    async dryRunReal(opts = {}) {
      if (opts.networkName === SEPOLIA_ID) {
        const loaded = testnet.loadState(stateDirFn());
        const contractAddress = opts.contractAddress || loaded.state.contractAddress || null;
        if (contractAddress) return mockRoute(opts, contractAddress);
      }
      return mockRoute(opts, opts.contractAddress || MOCK_CONTRACT, getNetwork(opts.networkName || 'ethereum'));
    },

    async executeTestnetArbitrage(opts = {}) {
      const status = wallet.getStatus();
      if (!status.account) throw new Error('Connect MetaMask first.');
      const loaded = testnet.loadState(stateDirFn());
      const contractAddress = loaded.state.contractAddress;
      if (!contractAddress) throw new Error('Deploy the FlashLoanArbitrage contract first.');
      const route = mockRoute(opts, contractAddress);
      const profitRaw = 641_120_000n;
      const txHash = fakeHash(`arb-${Date.now()}`);
      const entry = {
        id: testnet.newId('arb'),
        type: 'execute',
        at: new Date().toISOString(),
        status: 'success',
        account: status.account,
        network: network.id,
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
      addEntry(entry);
      return {
        ok: true,
        reason: 'route',
        executed: true,
        pending: false,
        status: 'success',
        error: null,
        txHash,
        explorerUrl: explorerTx(txHash),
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
        nativeSymbol: network.nativeSymbol,
        route: entry.route,
        simulatedProfitHuman: route.simulatedProfitHuman,
      };
    },
  };
}

module.exports = { createMockBridge, createMockBackend, MOCK_ACCOUNT, MOCK_CONTRACT };
