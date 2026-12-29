'use strict';

/**
 * Network / DEX / token configuration.
 *
 * Every contract address below was checked against live chain state
 * (router.factory(), factory.getPair(WETH, USDC) != 0, Aave provider.getPool(), token symbol/decimals).
 * Fees are the DEX swap fees in basis points (30 = 0.30%) and were checked against
 * router.getAmountsOut() on a live pair. Biswap and ApeSwap both charge 20 bps (0.20%), not the
 * 30/10 bps shown by some third-party lists. `factory` is the router's own factory() result, recorded
 * so the fork suite can detect a router/config mismatch before any trade is built.
 *
 * `enabled: false` DEXes are kept in the file for auditability but are excluded from the scanner and
 * cannot be selected with --first/--second. `disabledReason` records why. The scanner additionally
 * drops individual pools whose USD liquidity is below `minPoolLiquidityUsd` (read live from the Aave
 * oracle; 8 decimals, USD base currency on every configured market).
 *
 * Venue compatibility rules (enforced by contracts/FlashLoanArbitrage.sol and the fork suite):
 *   - V2 venues must expose swapExactTokensForTokens(uint256,uint256,address[],address,uint256), report
 *     the configured factory from router.factory() and WETH() == wrappedNative, and charge one uniform
 *     fee on every pair (checked against router.getAmountsOut()).
 *   - V3 venues must expose SwapRouter02's 7-field exactInputSingle(...uint160) (NO deadline field),
 *     report the configured factory from router.factory(), list every configured fee tier with
 *     feeAmountTickSpacing(fee) > 0, and provide a QuoterV2-compatible quoter.
 *   - SushiSwap V3 is deliberately not listed: its official routers (e.g. Ethereum
 *     0x2E6cd2d30aa43f40aa81619ff4b6E0a41479B13F, BSC 0x909662a99605382dB1E8d69cc1f182bb577d9038) expose
 *     the 8-field exactInputSingle with a deadline, which the contract's ISwapRouter02 call cannot use.
 *   - Every token used in a configured pair must be an active, non-paused Aave V3 reserve with flash
 *     loans enabled and non-zero aToken liquidity (verified live). Frozen reserves (Ethereum UNI/CRV,
 *     BSC CAKE) still allow flash loans while active + flashLoanEnabled are set. AAVE on Ethereum has
 *     flash loans disabled, so it is not listed; BSC BUSD is inactive and is not used in any pair.
 */

/**
 * Balancer V2 canonical deployment, identical on every configured network.
 * Verified live on Ethereum, BSC, Polygon, Arbitrum, Base and Sepolia:
 *   - Vault has code and Vault.getProtocolFeesCollector() == protocolFeesCollector
 *   - collector.vault() == Vault and collector.getFlashLoanFeePercentage() is readable
 *   - the flash-loan fee is an 18-decimal fixed-point percentage capped at 1% by the Vault
 * The fee is read again at runtime by src/chain.js; never assume it is zero (it was 0% on every
 * configured chain at verification time, including Base).
 */
const BALANCER_V2 = {
  vault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
  protocolFeesCollector: '0xce88686553686DA562CE7Cea497CE749DA109f9F',
};

const NETWORKS = {
  ethereum: {
    id: 'ethereum',
    label: 'Ethereum',
    chainId: 1,
    defaultRpc: 'https://ethereum-rpc.publicnode.com',
    nativeSymbol: 'ETH',
    wrappedNative: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    explorerTx: 'https://etherscan.io/tx/',
    explorerAddress: 'https://etherscan.io/address/',
    explorerBlock: 'https://etherscan.io/block/',
    explorerName: 'Etherscan',
    aave: {
      pool: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
      addressesProvider: '0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e',
      premiumBps: 5, // 0.05% Aave V3 flash loan premium
    },
    // Canonical Balancer V2 deployment; verified live (see BALANCER_V2 above).
    balancer: { ...BALANCER_V2 },
    tokens: {
      WETH: { address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 },
      USDC: { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
      USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
      DAI: { address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18 },
      WBTC: { address: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', decimals: 8 },
      // Verified live on Aave V3 Ethereum: active, not paused, flash loans enabled, aToken liquidity
      // ~6.7M LINK. Symbol/decimals checked on-chain.
      LINK: { address: '0x514910771AF9Ca656af840dff83E8264EcF986CA', decimals: 18 },
      // Verified live: active and flash-loan enabled (~340k UNI aToken liquidity). The reserve is
      // frozen for supply/borrow; Aave V3 flash loans only require active + flashLoanEnabled.
      UNI: { address: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984', decimals: 18 },
      // Verified live: active and flash-loan enabled (~1.29M CRV aToken liquidity); frozen like UNI.
      CRV: { address: '0xD533a949740bb3306d119CC777fa900bA034cd52', decimals: 18 },
    },
    pairs: [
      ['WETH', 'USDC'],
      ['WETH', 'USDT'],
      ['WETH', 'DAI'],
      ['WETH', 'WBTC'],
      // Wrapped-native pairs so gas can be quoted in the borrowed asset (see src/real.js).
      // Pool depth at verification (all above the $10k floor): WETH/LINK - Uniswap V2 ~$822k,
      // SushiSwap ~$16k, Uniswap V3 0.05% ~$431k / 0.30% ~$13.4M; WETH/UNI - Uniswap V2 ~$2.2M,
      // SushiSwap ~$22k, Uniswap V3 0.05% ~$1.4M / 0.30% ~$10.3M / 1% ~$2.7M; WETH/CRV - Uniswap V2
      // ~$54k, Uniswap V3 0.30% ~$98k / 1% ~$39k (SushiSwap ~$7.9k is below the floor and filtered).
      ['WETH', 'LINK'],
      ['WETH', 'UNI'],
      ['WETH', 'CRV'],
      // Stablecoin bridge: closes the WETH/USDC/USDT/WETH triangle for multi-hop cycles.
      // Verified live: 5 pools above the $10k floor - Uniswap V2, Uniswap V3 0.01% / 0.05% / 0.30%
      // and PancakeSwap V3 0.01% (SushiSwap ~$1.3k and Uniswap V3 1% are filtered).
      ['USDC', 'USDT'],
    ],
    // Minimum pool depth for the scanner, in USD. Verified against live reserves: the disabled
    // DEXes below are far under this on every configured pair.
    minPoolLiquidityUsd: 10000,
    dexes: [
      {
        id: 'uniswap-v2',
        name: 'Uniswap V2',
        router: '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D',
        factory: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f',
        feeBps: 30,
      },
      {
        id: 'sushiswap',
        name: 'SushiSwap',
        router: '0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F',
        factory: '0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac',
        feeBps: 30,
      },
      {
        id: 'shibaswap',
        name: 'ShibaSwap',
        router: '0x03f7724180AA6b939894B5Ca4314783B0b36b329',
        factory: '0x115934131916C8b277DD010Ee02de363c09d037c',
        feeBps: 30,
        enabled: false,
        disabledReason:
          'Negligible liquidity on every configured pair (about $8k-$48k total at the last verification), so it is not a meaningful second venue',
      },
    ],
    // Verified live: SwapRouter02.factory() == factory; QuoterV2 quoteExactInputSingle returns
    // sensible WETH/USDC quotes for every tier below, and each tier has an active pool.
    v3: {
      dexes: [
        {
          id: 'uniswap-v3',
          name: 'Uniswap V3',
          version: 3,
          router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // SwapRouter02
          factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
          quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // QuoterV2
          feeTiers: [100, 500, 3000, 10000],
        },
        // Verified live on Ethereum: router bytecode contains the 7-field SwapRouter02 selector and
        // router.factory() == 0x0BFbCF9f...; QuoterV2 bytecode contains
        // quoteExactInputSingle((address,address,uint256,uint24,uint160)). feeAmountTickSpacing:
        // 100->1, 500->10, 2500->50, 10000->200. Pools above the $10k floor at verification:
        // WETH/USDC 0.01% ~$122k, 0.05% ~$105k; WETH/USDT 0.01% ~$50k, 0.05% ~$71k;
        // WETH/WBTC 0.25% ~$79k (WETH/DAI has no pool above the floor; WETH/LINK 0.25% ~$2.7k filtered).
        {
          id: 'pancakeswap-v3',
          name: 'PancakeSwap V3',
          version: 3,
          router: '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4', // SwapRouter02
          factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
          quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', // QuoterV2
          feeTiers: [100, 500, 2500, 10000],
        },
      ],
    },
  },

  bsc: {
    id: 'bsc',
    label: 'BNB Smart Chain',
    chainId: 56,
    defaultRpc: 'https://bsc-rpc.publicnode.com',
    nativeSymbol: 'BNB',
    wrappedNative: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
    explorerTx: 'https://bscscan.com/tx/',
    explorerAddress: 'https://bscscan.com/address/',
    explorerBlock: 'https://bscscan.com/block/',
    explorerName: 'BscScan',
    aave: {
      pool: '0x6807dc923806fE8Fd134338EABCA509979a7e0cB',
      addressesProvider: '0xff75B6da14FfbbfD355Daf7a2731456b3562Ba6D',
      premiumBps: 5,
    },
    // Canonical Balancer V2 deployment; verified live (see BALANCER_V2 above).
    balancer: { ...BALANCER_V2 },
    tokens: {
      WBNB: { address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', decimals: 18 },
      USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
      USDC: { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
      BUSD: { address: '0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56', decimals: 18 }, // inactive on Aave V3; unused in pairs
      BTCB: { address: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', decimals: 18 },
      ETH: { address: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', decimals: 18 },
      // Verified live on Aave V3 BSC: active, flash-loan enabled, ~259k CAKE aToken liquidity and an
      // oracle price. The reserve is frozen for supply/borrow, which does not block flash loans.
      // On-chain symbol() returns "Cake" (recorded in the fork suite SYMBOL_ALIASES).
      CAKE: { address: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82', decimals: 18 },
    },
    pairs: [
      ['WBNB', 'USDT'],
      ['WBNB', 'USDC'],
      ['WBNB', 'BTCB'],
      ['WBNB', 'ETH'],
      // Pool depth at verification (above the $10k floor): PancakeSwap V2 ~$13.9M, PancakeSwap V3
      // 0.25% ~$3.1M / 0.05% ~$630k, Biswap 0.20% ~$46k, ApeSwap 0.20% ~$17k. SushiSwap (~$198) and
      // Uniswap V3 0.30% (~$7k) are below the floor and filtered by the scanner.
      ['WBNB', 'CAKE'],
      // Stablecoin bridge: closes the WBNB/USDC/USDT/WBNB triangle for multi-hop cycles.
      // Verified live: 5 pools above the $10k floor (PancakeSwap V2/V3, Biswap and more).
      ['USDC', 'USDT'],
    ],
    minPoolLiquidityUsd: 10000,
    dexes: [
      {
        id: 'pancakeswap-v2',
        name: 'PancakeSwap V2',
        router: '0x10ED43C718714eb63d5aA57B78B54704E256024E',
        factory: '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73',
        feeBps: 25,
      },
      {
        id: 'biswap',
        name: 'Biswap',
        router: '0x3a6d8cA21D1CF76F653A67577FA0D27453350dD8',
        factory: '0x858E3312ed3A876947EA49d572A7C42DE08af7EE',
        // Verified with router.getAmountsOut(): Biswap takes 0.20% (20 bps) on every configured pair.
        feeBps: 20,
      },
      {
        id: 'sushiswap',
        name: 'SushiSwap',
        router: '0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506',
        factory: '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
        // Verified live: standard V2 selector, factory()/WETH() match, getAmountsOut() implies 30 bps
        // on every configured pair (WBNB/USDT ~$33k and WBNB/USDC ~$26k are above the floor).
        feeBps: 30,
      },
      {
        id: 'apeswap',
        name: 'ApeSwap',
        router: '0xcF0feBd3f17CEf5b47b0cD257aCf6025c5BFf3b7',
        factory: '0x0841BD0B734E4F5853f0dD8d7Ea041c241fb0Da6',
        // Verified live: standard V2 selector, factory()/WETH() match, getAmountsOut() implies 20 bps
        // at several trade sizes on every configured pair. Above the floor: WBNB/BTCB ~$135k,
        // WBNB/ETH ~$47k, WBNB/CAKE ~$17k (WBNB/USDT ~$3k and WBNB/USDC ~$0.2k are filtered).
        feeBps: 20,
      },
      {
        id: 'bakery',
        name: 'BakerySwap',
        router: '0xCDe540d7eAFE93aC5fE6233Bee57E1270D3E330F',
        factory: '0x01bF7C66c6BD861915CdaaE475042d3c4BaE16A7',
        feeBps: 30,
        enabled: false,
        disabledReason:
          'Negligible liquidity on the configured pairs (about $0.6k-$34k total at the last verification); WBNB/USDC was under $1k',
      },
    ],
    // Verified live: PancakeSwap V3 SwapRouter02.factory() == factory, QuoterV2 quote works,
    // and 2500 (0.25%) is the chain-specific tier (there is no 3000 tier).
    v3: {
      dexes: [
        {
          id: 'pancakeswap-v3',
          name: 'PancakeSwap V3',
          version: 3,
          router: '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4', // SwapRouter02
          factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
          quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', // QuoterV2
          feeTiers: [100, 500, 2500, 10000],
        },
        // Verified live: official Uniswap V3 BNB deployment. router bytecode contains the 7-field
        // SwapRouter02 selector, router.factory() == factory, and the QuoterV2 selector is present.
        // feeAmountTickSpacing: 100->1, 500->10, 3000->60, 10000->200. Pools above the $10k floor at
        // verification: WBNB/USDT 0.01% ~$339k, 0.05% ~$2.3M, 0.30% ~$125k, 1% ~$76k; WBNB/USDC 0.01%
        // ~$18k; WBNB/BTCB 0.05% ~$1.6M; WBNB/ETH 0.05% ~$1.5M, 0.30% ~$94k (WBNB/CAKE ~$7k filtered).
        {
          id: 'uniswap-v3',
          name: 'Uniswap V3',
          version: 3,
          router: '0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2', // SwapRouter02
          factory: '0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7',
          quoter: '0x78D78E420Da98ad378D7799bE8f4AF69033EB077', // QuoterV2
          feeTiers: [100, 500, 3000, 10000],
        },
      ],
    },
  },

  polygon: {
    id: 'polygon',
    label: 'Polygon PoS',
    chainId: 137,
    defaultRpc: 'https://polygon-bor-rpc.publicnode.com',
    nativeSymbol: 'POL',
    wrappedNative: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
    explorerTx: 'https://polygonscan.com/tx/',
    explorerAddress: 'https://polygonscan.com/address/',
    explorerBlock: 'https://polygonscan.com/block/',
    explorerName: 'PolygonScan',
    aave: {
      pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
      addressesProvider: '0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb',
      premiumBps: 5,
    },
    // Canonical Balancer V2 deployment; verified live (see BALANCER_V2 above).
    balancer: { ...BALANCER_V2 },
    tokens: {
      WPOL: { address: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', decimals: 18 },
      USDC: { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6 },
      USDT: { address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 }, // on-chain symbol is USDT0
      WETH: { address: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', decimals: 18 },
      WBTC: { address: '0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6', decimals: 8 },
      DAI: { address: '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063', decimals: 18 },
    },
    pairs: [
      ['WPOL', 'USDC'],
      ['WPOL', 'USDT'],
      ['WPOL', 'WETH'],
      ['WPOL', 'WBTC'],
      // Stablecoin bridge: closes the WPOL/USDC/USDT/WPOL triangle for multi-hop cycles.
      // Verified live: one pool above the $10k floor - Uniswap V3 0.01% (~$379k). QuickSwap,
      // SushiSwap, ApeSwap and the wider Uniswap V3 tiers are below the floor and filtered, so this
      // pair scans as a single venue; it still works as a cycle bridge hop.
      ['USDC', 'USDT'],
    ],
    minPoolLiquidityUsd: 10000,
    dexes: [
      {
        id: 'quickswap',
        name: 'QuickSwap',
        router: '0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff',
        factory: '0x5757371414417b8C6CAad45bAeF941aBc7d3Ab32',
        feeBps: 30,
      },
      {
        id: 'sushiswap',
        name: 'SushiSwap',
        router: '0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506',
        factory: '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
        feeBps: 30,
      },
      {
        id: 'apeswap',
        name: 'ApeSwap',
        router: '0xC0788A3aD43d79aa53B09c2EaCc313A787d1d607',
        factory: '0xCf083Be4164828f00cAE704EC15a36D711491284',
        // Verified live: standard V2 selector, factory()/WETH() match, getAmountsOut() implies 20 bps
        // at several trade sizes (ApeSwap Polygon charges 0.20%). Above the floor at verification:
        // WPOL/WETH ~$28k, WPOL/USDT ~$21k, WPOL/WBTC ~$11k; WPOL/USDC and WPOL/DAI are filtered.
        feeBps: 20,
      },
    ],
    // Verified live: SwapRouter02/factory/QuoterV2 addresses match Ethereum mainnet and quotes work.
    v3: {
      dexes: [
        {
          id: 'uniswap-v3',
          name: 'Uniswap V3',
          version: 3,
          router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // SwapRouter02
          factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
          quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // QuoterV2
          feeTiers: [100, 500, 3000, 10000],
        },
      ],
    },
  },

  arbitrum: {
    id: 'arbitrum',
    label: 'Arbitrum One',
    chainId: 42161,
    defaultRpc: 'https://arbitrum-one-rpc.publicnode.com',
    nativeSymbol: 'ETH',
    wrappedNative: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    explorerTx: 'https://arbiscan.io/tx/',
    explorerAddress: 'https://arbiscan.io/address/',
    explorerBlock: 'https://arbiscan.io/block/',
    explorerName: 'Arbiscan',
    aave: {
      pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
      addressesProvider: '0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb',
      premiumBps: 5,
    },
    // Canonical Balancer V2 deployment; verified live (see BALANCER_V2 above).
    balancer: { ...BALANCER_V2 },
    tokens: {
      WETH: { address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', decimals: 18 },
      USDC: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
      USDT: { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 }, // on-chain symbol is USD₮0
      WBTC: { address: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', decimals: 8 },
      DAI: { address: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1', decimals: 18 },
      // Verified live on Aave V3 Arbitrum: active, not paused, flash-loan enabled, non-zero aToken
      // liquidity (~17.2M ARB and ~236k LINK) and oracle prices. Symbol/decimals checked on-chain.
      ARB: { address: '0x912CE59144191C1204E64559FE8253a0e49E6548', decimals: 18 },
      LINK: { address: '0xf97f4df75117a78c1A5a0DBb814Af92458539FB4', decimals: 18 },
    },
    pairs: [
      ['WETH', 'USDC'],
      ['WETH', 'USDT'],
      ['WETH', 'WBTC'],
      ['WETH', 'DAI'],
      // Pool depth at verification (above the $10k floor): WETH/ARB - Uniswap V3 0.05% ~$1.2M,
      // 0.30% ~$98k, 1% ~$62k, SushiSwap ~$15k (PancakeSwap V3 0.01% ~$7.7k is filtered); WETH/LINK -
      // Uniswap V3 0.05% ~$171k / 0.30% ~$662k, SushiSwap ~$22k (PancakeSwap V3 ~$5.4k is filtered).
      ['WETH', 'ARB'],
      ['WETH', 'LINK'],
      // Stablecoin bridge: closes the WETH/USDC/USDT/WETH triangle for multi-hop cycles.
      // Verified live: 3 pools above the $10k floor - Uniswap V3 0.01% / 0.05% and PancakeSwap V3
      // 0.01% (SushiSwap and the wider Uniswap V3 tiers are filtered).
      ['USDC', 'USDT'],
    ],
    minPoolLiquidityUsd: 10000,
    dexes: [
      {
        id: 'sushiswap',
        name: 'SushiSwap',
        router: '0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506',
        factory: '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
        feeBps: 30,
      },
      {
        id: 'camelot',
        name: 'Camelot',
        router: '0xc873fEcbd354f5A56E00E710B90EF4201db2448d',
        factory: '0x6EcCab422D763aC031210895C81787E87B43A652',
        feeBps: 30,
        enabled: false,
        disabledReason:
          'Non-standard router: the bytecode has no swapExactTokensForTokens(uint256,uint256,address[],address,uint256) selector; only the referrer/fee-on-transfer variant is present. Pair fees are also per-pair/directional (getAmountsOut implied 5 bps on WETH/WBTC vs 30 bps elsewhere) and liquidity is low',
      },
    ],
    // Verified live: Uniswap V3 SwapRouter02/factory/QuoterV2 on Arbitrum match the canonical
    // mainnet addresses and quoteExactInputSingle works on the configured WETH/USDC pools.
    v3: {
      dexes: [
        {
          id: 'uniswap-v3',
          name: 'Uniswap V3',
          version: 3,
          router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // SwapRouter02
          factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
          quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // QuoterV2
          feeTiers: [100, 500, 3000, 10000],
        },
        // Verified live on Arbitrum: router bytecode contains the 7-field SwapRouter02 selector and
        // router.factory() == 0x0BFbCF9f...; QuoterV2 selector is present. feeAmountTickSpacing:
        // 100->1, 500->10, 2500->50, 10000->200. Pools above the $10k floor at verification:
        // WETH/USDC 0.01% ~$153k, 0.05% ~$504k; WETH/USDT 0.01% ~$51k, 0.05% ~$175k;
        // WETH/WBTC 0.01% ~$558k, 0.05% ~$45k (WETH/ARB, WETH/LINK and WETH/DAI pools are filtered).
        {
          id: 'pancakeswap-v3',
          name: 'PancakeSwap V3',
          version: 3,
          router: '0x32226588378236Fd0c7c4053999F88aC0e5cAc77', // SwapRouter02
          factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
          quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', // QuoterV2
          feeTiers: [100, 500, 2500, 10000],
        },
      ],
    },
  },

  // ---------------------------------------------------------------------------------------------
  // Base (chain 8453) - the default network for the desktop live-trading flow.
  //   - Tokens: symbol()/decimals() on-chain (WETH 18, USDC 6, cbBTC 8, cbETH 18, EURC 6). All are
  //     active, non-paused Aave V3 Base reserves with flash loans enabled (verified live: WETH
  //     ~$28M, USDC ~$25M, cbBTC ~$159M, cbETH ~$104M aToken liquidity; EURC active). Aave premium
  //     is 5 bps like every other market.
  //   - Aave V3: addressesProvider.getPool() == POOL and POOL.ADDRESSES_PROVIDER() == provider.
  //   - Uniswap V2: router.factory() == factory, router.WETH() == wrappedNative, factory.getPair()
  //     non-zero for all configured pairs, and getAmountsOut matches a uniform 30 bps fee exactly.
  //   - Uniswap V3 + PancakeSwap V3: SwapRouter02 7-field selector (0x04e45aaf) in router bytecode,
  //     router.factory() == configured factory, feeAmountTickSpacing() > 0 for every configured
  //     tier, and QuoterV2 quoteExactInputSingle returns a sane price for every pair/tier.
  //   - Balancer V2 IS deployed on Base at the canonical Vault address. Verified live: Vault has
  //     code, getProtocolFeesCollector() returns the canonical collector and the flash-loan fee is
  //     0%. Base Vault balances at verification: USDC ~$52k, WETH ~21, cbBTC ~0.02. Earlier notes
  //     claiming there was no Base deployment were wrong.
  //   - SushiSwap V2 has no usable Base deployment (the candidate routers revert or have no code),
  //     so the audited V2 list has one entry; venue coverage comes from the two V3 factories.
  // ---------------------------------------------------------------------------------------------
  base: {
    id: 'base',
    label: 'Base',
    chainId: 8453,
    defaultRpc: 'https://base-rpc.publicnode.com',
    nativeSymbol: 'ETH',
    wrappedNative: '0x4200000000000000000000000000000000000006',
    explorerTx: 'https://basescan.org/tx/',
    explorerAddress: 'https://basescan.org/address/',
    explorerBlock: 'https://basescan.org/block/',
    explorerName: 'Basescan',
    aave: {
      pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
      addressesProvider: '0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D',
      premiumBps: 5, // 0.05% Aave V3 flash loan premium
    },
    // Canonical Balancer V2 deployment on Base; verified live (see BALANCER_V2 above).
    balancer: { ...BALANCER_V2 },
    tokens: {
      WETH: { address: '0x4200000000000000000000000000000000000006', decimals: 18 },
      USDC: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
      // Symbol is cbBTC; config keys are uppercase because findToken() normalises to uppercase.
      CBBTC: { address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', decimals: 8 },
      CBETH: { address: '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22', decimals: 18 },
      EURC: { address: '0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42', decimals: 6 },
    },
    // Core star around WETH plus cbBTC, with cbETH and EURC legs that were surveyed live
    // (WETH/cbETH, USDC/EURC and WETH/AAVE pools exist above the $10k floor on supported venues;
    // sampled gaps ~0.003%-0.01%, usually below fees). Pool depth at verification: WETH/USDC -
    // Uniswap V2 ~$526k USDC side, Uniswap V3 0.01%/0.05%/0.30%, PancakeSwap V3 0.01%/0.05%;
    // WETH/CBBTC, USDC/CBBTC, WETH/CBETH and USDC/EURC on the configured venues (thin tiers are
    // filtered by the scanner).
    pairs: [
      ['WETH', 'USDC'],
      ['WETH', 'CBBTC'],
      ['USDC', 'CBBTC'],
      ['WETH', 'CBETH'],
      ['USDC', 'EURC'],
    ],
    minPoolLiquidityUsd: 10000,
    dexes: [
      {
        id: 'uniswap-v2',
        name: 'Uniswap V2',
        router: '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24',
        factory: '0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6',
        feeBps: 30,
      },
    ],
    // Verified live: SwapRouter02.factory() matches on both venues, the 7-field exactInputSingle
    // selector is present in both routers' bytecode, every tier below reports a tick spacing, and
    // QuoterV2 quotes each configured pair at every tier.
    v3: {
      dexes: [
        {
          id: 'uniswap-v3',
          name: 'Uniswap V3',
          version: 3,
          router: '0x2626664c2603336E57B271c5C0b26F421741e481', // SwapRouter02
          factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
          quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a', // QuoterV2
          feeTiers: [100, 500, 3000, 10000],
        },
        {
          id: 'pancakeswap-v3',
          name: 'PancakeSwap V3',
          version: 3,
          router: '0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86', // SwapRouter02
          factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
          quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', // QuoterV2
          feeTiers: [100, 500, 2500, 10000],
        },
      ],
    },
  },

  // ---------------------------------------------------------------------------------------------
  // Testnet used by the desktop app's Testnet mode. All addresses below were verified against live
  // Sepolia state: Aave V3 Pool / PoolAddressesProvider / Faucet, token symbols + decimals, and
  // Uniswap V2 + SushiSwap router.factory() + factory.getPair() with non-zero reserves.
  // WETH here is Aave's test WETH (symbol WETH, 18 decimals, WETH9-compatible deposit/withdraw and
  // listed as an Aave reserve); both DEXes have WETH/USDC pools against it.
  // ---------------------------------------------------------------------------------------------
  sepolia: {
    id: 'sepolia',
    label: 'Sepolia Testnet',
    chainId: 11155111,
    testnet: true,
    defaultRpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    nativeSymbol: 'ETH',
    wrappedNative: '0xC558DBdd856501FCd9aaF1E62eae57A9F0629a3c',
    explorerTx: 'https://sepolia.etherscan.io/tx/',
    explorerAddress: 'https://sepolia.etherscan.io/address/',
    explorerBlock: 'https://sepolia.etherscan.io/block/',
    explorerName: 'Etherscan Sepolia',
    aave: {
      pool: '0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951',
      addressesProvider: '0x012bAC54348C0E635dCAc9D5FB99f06F24136C9A',
      premiumBps: 5,
      faucet: '0xC959483DBa39aa9E78757139af0e9a2EDEb3f42D',
      faucetUrl: 'https://staging.aave.com/faucet/',
    },
    // Canonical Balancer V2 deployment; verified live (see BALANCER_V2 above).
    balancer: { ...BALANCER_V2 },
    tokens: {
      WETH: { address: '0xC558DBdd856501FCd9aaF1E62eae57A9F0629a3c', decimals: 18 },
      USDC: { address: '0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8', decimals: 6, faucetAmount: '1000' },
      USDT: { address: '0xaA8E23Fb1079EA71e0a56F48a2aA51851D8433D0', decimals: 6, faucetAmount: '1000' },
      DAI: { address: '0xFF34B3d4Aee8ddCd6F9AFFFB6Fe49bD371b8a357', decimals: 18, faucetAmount: '1000' },
      WBTC: { address: '0x29f2D40B0605204364af54EC677bD022dA425d03', decimals: 8, faucetAmount: '0.5' },
      LINK: { address: '0xf8Fb3713D459D7C1018BD0A49D19b4C44290EBE5', decimals: 18, faucetAmount: '100' },
      AAVE: { address: '0x88541670E55cC00bEEFD87eB59EDd1b7C511AC9a', decimals: 18, faucetAmount: '10' },
    },
    // Every pair below has a Uniswap V2 AND a SushiSwap pool with non-zero reserves on Sepolia.
    // Testnet liquidity is deliberately thin, so the USD floor is disabled here; the scanner still
    // reports pool sizes and never invents liquidity.
    minPoolLiquidityUsd: 0,
    pairs: [
      ['WETH', 'USDC'],
      // Bridge pair: closes the WETH/USDC/USDT/WETH triangle for multi-hop cycles.
      // Verified live: Uniswap V2, Uniswap V3 0.01% and 0.30% pools with non-zero reserves.
      ['WETH', 'USDT'],
      ['USDC', 'USDT'],
      ['USDC', 'DAI'],
      ['USDT', 'LINK'],
      ['DAI', 'AAVE'],
    ],
    dexes: [
      {
        id: 'uniswap-v2',
        name: 'Uniswap V2',
        router: '0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3',
        factory: '0xF62c03E08ada871A0bEb309762E260a7a6a880E6',
        feeBps: 30,
      },
      {
        id: 'sushiswap',
        name: 'SushiSwap',
        router: '0xeaBcE3E74EF41FB40024a21Cc2ee2F5dDc615791',
        factory: '0x734583f62Bb6ACe3c9bA9bd5A53143CA2Ce8C55A',
        feeBps: 30,
      },
    ],
    // Verified live: SwapRouter02.factory() is 0x0227628f...DaC1c (NOT the ...D5eA6 address
    // sometimes listed), QuoterV2 quotes work, and WETH/USDC pools exist at 100 and 3000.
    v3: {
      dexes: [
        {
          id: 'uniswap-v3',
          name: 'Uniswap V3',
          version: 3,
          router: '0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E', // SwapRouter02
          factory: '0x0227628f3F023bb0B980b67D528571c95c6DaC1c',
          quoter: '0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3', // QuoterV2
          feeTiers: [100, 500, 3000, 10000],
        },
      ],
    },
    faucets: [
      { name: 'Alchemy Sepolia faucet', url: 'https://www.alchemy.com/faucets/ethereum-sepolia' },
      { name: 'Google Cloud Sepolia faucet', url: 'https://cloud.google.com/application/web3/faucet/ethereum/sepolia' },
      { name: 'Aave testnet faucet', url: 'https://staging.aave.com/faucet/' },
    ],
  },
};

// Default live target for the CLI and the desktop app (scan mode, live trading). Sepolia stays
// explicitly selectable for testnet practice.
const DEFAULT_NETWORK = 'base';

function getNetwork(name) {
  const key = String(name || DEFAULT_NETWORK).toLowerCase();
  const net = NETWORKS[key];
  if (!net) {
    throw new Error(`Unknown network "${name}". Supported: ${Object.keys(NETWORKS).join(', ')}`);
  }
  return net;
}

function resolveRpc(network, rpcOverride) {
  return resolveRpcList(network, rpcOverride)[0];
}

function resolveRpcList(network, rpcOverride) {
  const net = typeof network === 'string' ? getNetwork(network) : network;
  // RPC_URL is the global mainnet override; testnets only honour their own RPC_URL_<CHAIN>, so a
  // mainnet archive URL in .env can never be sent testnet reads.
  const raw = (
    rpcOverride ||
    (net.testnet ? undefined : process.env.RPC_URL) ||
    process.env[`RPC_URL_${net.id.toUpperCase()}`] ||
    net.defaultRpc
  );
  return [...new Set(String(raw).split(',').map((url) => url.trim()).filter(Boolean))];
}

function maskRpcUrl(value) {
  return String(value || '').split(',').map((raw) => {
    try { const u = new URL(raw.trim()); return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname && u.pathname !== '/' ? '/•••' : ''}`; }
    catch { return '[invalid RPC URL]'; }
  }).join(', ');
}

function findDex(network, idOrName) {
  const needle = String(idOrName || '').toLowerCase();
  const dex = allDexes(network).find((d) => d.id.toLowerCase() === needle || d.name.toLowerCase() === needle);
  if (!dex) {
    throw new Error(
      `Unknown DEX "${idOrName}" on ${network.id}. Available: ${allDexes(network).map((d) => `${d.id} (${d.name})`).join(', ')}`
    );
  }
  return dex;
}

/** All configured DEX entries: the audited V2 list plus the V3 venues (if any). */
function allDexes(network) {
  return [...network.dexes, ...((network.v3 && network.v3.dexes) || [])];
}

/** DEXes the scanner may use. Disabled entries stay in the config for auditability only. */
function enabledDexes(network) {
  return network.dexes.filter((d) => d.enabled !== false);
}

/** Enabled V3 venues. Kept separate from `enabledDexes` so the audited V2 list stays stable. */
function enabledV3Dexes(network) {
  return ((network.v3 && network.v3.dexes) || []).filter((d) => d.enabled !== false);
}

/** Every enabled venue (V2 and V3) the scanner/optimizer may use. */
function enabledVenues(network) {
  return [...enabledDexes(network), ...enabledV3Dexes(network)];
}

/** Throws a clear error when a caller explicitly selects a DEX that was disabled. */
function assertDexEnabled(network, dex) {
  if (dex && dex.enabled === false) {
    throw new Error(
      `${dex.name} is disabled on ${network.id}${dex.disabledReason ? `: ${dex.disabledReason}` : ''}. Use an enabled DEX instead.`
    );
  }
  return dex;
}

function findToken(network, symbol) {
  const key = String(symbol || '').toUpperCase();
  const token = network.tokens[key];
  if (!token) {
    throw new Error(
      `Unknown token "${symbol}" on ${network.id}. Available: ${Object.keys(network.tokens).join(', ')}`
    );
  }
  return { symbol: key, ...token };
}

function findPair(network, pairSpec) {
  const [x, y] = String(pairSpec).split('/');
  if (!x || !y) throw new Error(`Invalid pair "${pairSpec}". Use BASE/QUOTE, e.g. WETH/USDC`);
  return { base: findToken(network, x), quote: findToken(network, y) };
}

module.exports = {
  NETWORKS,
  DEFAULT_NETWORK,
  getNetwork,
  resolveRpc,
  resolveRpcList,
  maskRpcUrl,
  findDex,
  allDexes,
  enabledDexes,
  enabledV3Dexes,
  enabledVenues,
  assertDexEnabled,
  findToken,
  findPair,
};
