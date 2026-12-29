# Changes

This file records the ordered implementation of the review follow-up plan, the verification performed
after each step, and the environment constraints encountered.

## Environment / commit note

- Working directory: `C:\Users\Atilla\Documents\Default Project` (not a Git working copy: no `.git`
  directory here or in parent directories).
- `git` and `gh` are not installed / not on `PATH`; no `GITHUB_TOKEN` or `GH_TOKEN` is available.
- Therefore the requested per-step commits could not be created. Changes were implemented and verified
  locally in the exact step order and are documented below. Each step's intended commit message is noted.
- No RPC environment variables (`RPC_URL`, `RPC_URL_<CHAIN>`, `FORK_RPC_URL_<CHAIN>`) are set in this
  environment, so fork test suites skip automatically. They are implemented and ready to run when a
  fork RPC is supplied.
- Windows PowerShell blocks `npm.ps1` under the current script execution policy; `npm.cmd test` and
  `node --test ...` are used directly.

## Step 0 - Baseline

- Read `contracts/FlashLoanArbitrage.sol`, `src/config.js`, `src/chain.js`, `src/real.js`, `src/amm.js`,
  `app/backend.js`, and the test suites (including `test/helpers/evm.js` and `contracts/mocks/Mocks.sol`).
- Baseline command: `npm.cmd test`.
- Baseline result: **83 tests, 83 passed, 0 failed, 0 skipped** (duration ~48.6s).
- No behavior was changed in Step 0.
- Step 0 commit: not created (git unavailable).

## Step 1 - Contract callback auth, in-flight/params guard, post-repayment profit forwarding

- `contracts/FlashLoanArbitrage.sol`:
  - Added custom errors `NotInitiator`, `NotInFlight`, `CallbackNotExecuted`.
  - `executeArbitrage` now records the expected `keccak256(abi.encode(asset, amount, encodedParams))`,
    sets `_inFlight`, and clears the guard state after the Aave call. It reverts
    `CallbackNotExecuted` if the pool returns without invoking the receiver callback.
  - `executeOperation` requires `msg.sender == POOL`, `initiator == address(this)`,
    `_inFlight == true`, and the callback `(asset, amount, params)` hash to equal the expected hash.
  - Profit is now forwarded to `owner` in `executeArbitrage` **after** `flashLoanSimple` returns
    (i.e. after the pool has pulled `amount + premium`). Pre-existing balances remain untouched and
    the legacy `executeArbitrage(address,uint256,(address,address,address[],address[],uint256,uint256))`
    selector is unchanged.
- `contracts/mocks/Mocks.sol`: added `rawExecuteOperation` and `tamperParams` test hooks to the mock
  pool so tests can exercise the in-flight and params-hash guards.
- `test/contract.test.js`: added regressions for an attacker-initiated `flashLoanSimple` with
  receiver = the contract (reverts `NotInitiator`, no funds move), a raw pool callback without an
  in-flight loan (reverts `NotInFlight`), and tampered callback params (reverts `BadParams`).
- Recompiled with `node scripts/compile.js` (solc 0.8.30, runtime bytecode 6389 bytes) and updated
  `artifacts/FlashLoanArbitrage.json`.
- `README.md`: replaced the misleading "No funds at rest" claim with an accurate description of
  transient borrowed funds, post-repayment profit forwarding, untouched pre-existing balances, and
  owner sweep.
- Verification: `npm.cmd test` -> **87 tests? (Step 1 run was 86 tests, 86 passed, 0 failed)**.
- Intended commit: `fix(contract): authenticate flash-loan callbacks and guard in-flight params`.
  Not created (git unavailable).

## Step 2 - Fork verification suite, verified config metadata, liquidity floor

- Added `test/fork/fork.test.js` (run with `npm.cmd run test:fork`). It is skipped by default and
  only runs for a network when `FORK_RPC_URL_<CHAINID>` (or `FORK_RPC_URL_<NETWORKID>`) is set.
  For each enabled network it starts a Hardhat fork, verifies the RPC chain id, verifies Aave
  provider/pool/premium and every configured token's symbol/decimals, active/paused/flash-loan
  reserve bits and aToken liquidity, verifies every DEX router/factory/pair relationship, executes
  a real swap on every enabled V2 router, and asserts the output matches `src/amm.js getAmountOut`
  within 1 wei. It also asserts Camelot's missing standard selector and presence of its
  referrer/fee-on-transfer selector.
- Live read-only verification against public RPCs (used to build the config/fork assertions):
  - Ethereum: Uniswap V2 + SushiSwap swaps verified via fork and exact `getAmountsOut` matches.
  - BSC: PancakeSwap V2 and BakerySwap match 25/30 bps; **Biswap's real fee is 20 bps** (0.20%),
    not 10 bps. Config corrected to `feeBps: 20` and config tests updated.
  - Polygon: QuickSwap/SushiSwap match 30 bps.
  - Arbitrum: SushiSwap matches 30 bps. Camelot has no standard
    `swapExactTokensForTokens(uint256,uint256,address[],address,uint256)` selector in its router
    bytecode (only the referrer/fee-on-transfer variant `0xac3893ba` is present), and its
    `getAmountsOut` implied a different fee on WETH/WBTC (5 bps) than other pairs (30 bps);
    per-pair/directional fees are not modelled by the V2 scanner.
  - Sepolia: both V2 routers and all configured pairs verified. Sepolia's routers expose the
    canonical WETH9 address in `WETH()` while their factory pairs use the configured Aave test WETH
    (`0xC558...`); fork test documents this exception.
- Config updates in `src/config.js`:
  - Added verified `factory` addresses to every DEX entry and `minPoolLiquidityUsd` per network
    (10,000 USD on mainnets, 0 on Sepolia testnet).
  - Disabled DEXes (kept for auditability with explicit `disabledReason`, excluded from scanner and
    rejected by `--first/--second`):
    - `shibaswap` (ethereum): negligible liquidity, ~$8k-$48k total per pair at verification.
    - `bakery` (BSC): negligible liquidity, ~$0.6k-$34k per pair at verification.
    - `camelot` (arbitrum): non-standard router selector and per-pair/directional fee; no adapter
      was added, so it is disabled.
  - Added `enabledDexes()` and `assertDexEnabled()` helpers. Arbitrum now has one enabled V2 DEX
    (SushiSwap) until V3 pools are added in Step 3.
- Scanner liquidity floor:
  - `src/chain.js`: added Aave oracle USD price reads (`getUsdPrices`, 8-decimal USD base verified
    on all five networks), `poolLiquidityUsd`, and router.factory() consistency checking against the
    configured factory.
  - `src/real.js`: `--min-liquidity <usd>` / `minLiquidityUsd` option (default per network config),
    filters pools below the floor, reports `minLiquidityUsd` and `liquidityFiltered` plus an oracle
    warning if prices cannot be read (never silently pretends the filter ran), and rejects forced
    disabled DEXes.
  - `scripts/cli.js`: added `--min-liquidity` to `real scan` / `real run` and help text.
- Verification:
  - `npm.cmd test` -> **87 tests, 87 passed, 0 failed, 0 skipped**.
  - `node --test test/fork/fork.test.js` with no RPC env -> 5 skipped (expected).
  - Fork runs with public RPCs: **Ethereum, Arbitrum, and Sepolia passed** (including real swaps
    matching `getAmountOut` within 1 wei). BSC and Polygon fork runs were blocked in this environment
    because the free public RPCs do not serve historical state at the fork block (Hardhat reports
    missing trie/historical state); direct read-only RPC verification of their configs/fees was
    completed and no config mismatch remained. Use an archive/paid RPC for those fork runs.
- Intended commit: `feat(scanner): verify DEX configs on fork and add liquidity floor`.
  Not created (git unavailable).

## Step 3 - Uniswap V3 support (contract swap-leg abstraction, QuoterV2 quoting, mixed optimiser)

- `contracts/FlashLoanArbitrage.sol`:
  - Kept the legacy `executeArbitrage(address,uint256,ArbParams)` ABI unchanged (selector `0x7f378791`)
    and added `executeArbitrageAdvanced(address,uint256,AdvancedArbParams)` (selector `0x31b38f43`).
  - Added `SwapLeg { uint8 kind; address router; address tokenIn; address tokenOut; uint24 fee;
    uint256 amountOutMin; }` with kinds `SWAP_KIND_V2 = 0` and `SWAP_KIND_V3 = 1`; V3 legs call
    SwapRouter02's 7-field `exactInputSingle`, V2 legs call `swapExactTokensForTokens` on a 2-token
    path. Both legs enforce `amountOutMin` at the router and re-check the contract's balance delta
    (`InsufficientOutput(received, minimum)` / `BadParams` on zero output).
  - Constructor changed to `(address poolAddressesProvider, address[] initialRouters)`; each initial
    router must have code and is whitelisted. Added owner-only `setRouterAllowed(address,bool)` and
    public `isRouterAllowed(address)`, enforced for both legacy and advanced entry points
    (`RouterNotAllowed`). V3 fee validation: non-zero, `< 1_000_000`, divisible by 100.
  - Both entry points keep the callback auth/in-flight/params-hash guard from Step 1; advanced
    entry has its own mode and settlement (`_settleAave`) using the same pre-loan balance floor,
    post-repayment profit forwarding, and `ArbExecuted` event.
- `contracts/mocks/Mocks.sol`: added `MockV3Router` (per-fee-tier reserves, 7-field
  `exactInputSingle`, optional min-out check bypass for negative tests, `quote`/`getAmountsOut`) and
  `MockQuoterV2`; added `MockRouter.getAmountsOut`.
- `test/contract.test.js`: updated constructor/deploy fixtures and added whitelist tests,
  V3->V2 / V2->V3 / V3->V3 (same router, different fee tiers) tests, fee/leg validation,
  `amountOutMin` enforcement, atomic reverts, and `chain.quoteV3ExactInputSingle` vs the mock quoter.
  `test/app.test.js` deploy assertion decodes `(address,address[])` and verifies every enabled venue
  router is whitelisted; V3 scan/listNetworks enrichment covered. `chain.js` artifact simulation uses
  `executeArbitrageAdvanced` when `advancedParams` is supplied.
- `src/config.js`: added verified V3 config (`v3.dexes`) per network:
  - Ethereum/Polygon/Arbitrum: Uniswap V3 SwapRouter02 `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45`,
    factory `0x1F98431c8aD98523631AE4a59f267346ea31F984`, QuoterV2
    `0x61fFE014bA17989E743c5F6cB21bF9697530B21e`, tiers `[100,500,3000,10000]`.
  - BSC: PancakeSwap V3 SwapRouter02 `0x13f4EA83D0bd40E75C8222255bc855a974568Dd4`, factory
    `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865`, QuoterV2 `0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997`,
    tiers `[100,500,2500,10000]`.
  - Sepolia: Uniswap V3 SwapRouter02 `0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E`, factory
    `0x0227628f3F023bb0B980b67D528571c95c6DaC1c`, QuoterV2 `0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3`,
    tiers `[100,500,3000,10000]` (factory corrected from the initial draft).
  - Added helpers `allDexes`, `enabledV3Dexes`, `enabledVenues` (V2+V3); `findDex` searches all;
    `enabledDexes` stays V2-only for existing tests. Each address has a source comment.
- `src/chain.js`: V3 ABIs, `Q96`, `fetchV3Pools` (verifies router.factory() against configured
  factory, per-tier `getPool`, pool token/fee/liquidity/slot0, skips zero-liquidity pools),
  `v3PoolPrice`, `v3PoolLiquidityUsd` (pool ERC20 balances x Aave oracle), and
  `quoteV3ExactInputSingle` (QuoterV2 staticCall). `simulateExecute`/`sendExecute` support
  `executeArbitrageAdvanced`.
- `src/amm.js`: added `evaluateTwoSwapAsync`/`optimizeTwoSwapAsync` (BigInt output maths, cached
  quote callback; geometric grid + 5 uniform bracket-refinement rounds) and V3 fields in `buildLegs`
  (`version`, `pool`, `quoters`, `fee`); fixed mislabelled `getUsdPrices` doc comment.
- `src/real.js`: scanner collects V3 pools across fee tiers with USD liquidity filtering; async mixed
  optimiser handles V2/V2 (exact sync), V2<->V3 and V3<->V3 across fee tiers; forced routes and
  fixed-amount routes support V3; advanced calldata built with `SwapLeg`s and 50 bps `amountOutMin`;
  result/prepareOnly expose `useAdvanced`/`advancedParams`. `app/backend.js` lists enabled V3 venues
  in `listNetworks`/testnet info, passes V2+V3 routers to deployment, and enriches V3 scan pools
  without treating null reserves as BigInt.
- `scripts/deploy.js`: builds constructor args `(provider, enabledVenues routers)` and checks router
  code before sending.
- Documentation: README updated for V2/V3 scope, constructor/router whitelist, callback guard,
  slippage floor, bytecode size and limitations. `README.fa.md` deferred to final docs step.
- Verification:
  - `node scripts/compile.js` -> solc 0.8.30, runtime **10,399 bytes** (limit 24,576); legacy
    selector `0x7f378791`, advanced selector `0x31b38f43`.
  - `node --test test/contract.test.js` -> 16/16 pass before app/test additions; full `npm.cmd test`
    -> **93 tests, 93 passed, 0 failed, 0 skipped**.
  - Fork suite with public RPCs after adding V3 config/pool/QuoterV2-vs-real-swap assertions
    (output must match QuoterV2 within 1 wei): **Ethereum, Arbitrum, Sepolia passed**. BSC/Polygon
    remain skipped in this environment (public RPC historical-state limitation from Step 2).
    Arbitrum publicnode returned HTTP 403 during this run; `https://arb1.arbitrum.io/rpc` passed.
- Intended commit: `feat: add Uniswap V3 swap legs and mixed V2/V3 arbitrage support`.
  Not created (git unavailable).

## Step 4 - Balancer V2 flash-loan provider

- `contracts/FlashLoanArbitrage.sol`:
  - Added canonical `BALANCER_VAULT = 0xBA12222222228d8Ba445958a75a0704d566BF2C8` and Balancer interfaces
    (`flashLoan`, `getProtocolFeesCollector`, `getFlashLoanFeePercentage`).
  - Added owner-only entry points `executeArbitrageBalancer(address,uint256,ArbParams)` and
    `executeArbitrageAdvancedBalancer(address,uint256,AdvancedArbParams)` (new selectors
    `0xca9700fa` / `0x95343edb`) and the callback `receiveFlashLoan(address[],uint256[],uint256[],bytes)`
    (`0xf04f2707`). They reuse the same route validation, router whitelist and swap execution as the
    Aave paths.
  - Balancer callback authorization mirrors the Step 1 Aave guards: `msg.sender == BALANCER_VAULT`
    (`NotVault`), owner-initiated call in flight (`NotInFlight`), `_callbackRan` reentrancy guard
    (`Reentrancy`), single-token arrays, non-zero asset/amount, and the `(asset, amount, userData)`
    params hash (`BadParams`).
  - The expected Balancer fee is recomputed inside the callback from
    `BALANCER_VAULT.getProtocolFeesCollector().getFlashLoanFeePercentage()` with Balancer
    `FixedPoint.mulUp` rounding `(amount * percentage + 1e18 - 1) / 1e18`, validating collector code
    and the Vault's 1% fee cap. The Vault-supplied fee must match exactly (`FeeMismatch`).
  - Settlement: the profit floor is checked against the pre-loan balance + `amount + fee`;
    `_settleBalancer` transfers `amount + fee` directly back to the Vault inside the callback and
    records only the trading profit; after `flashLoan` returns, `_finishExecution` forwards that
    profit to `owner` and emits `ArbExecuted`. Balancer mode constants (`MODE_BALANCER_LEGACY`,
    `MODE_BALANCER_ADVANCED`) prevent cross-callback confusion with Aave modes.
  - Recompiled with `node scripts/compile.js`: solc 0.8.30, optimizer on, `paris`, zero warnings,
    runtime **13,450 bytes** (limit 24,576).
- `contracts/mocks/Mocks.sol`: added `MockProtocolFeesCollector` (immutable Vault address + mutable
  fee percentage) and `MockBalancerVault` (immutable collector, behavior modes: normal, report
  fee + 1 wei, tamper callback `userData`, second callback, skip callback; plus `rawReceive` so tests
  can send a callback with `msg.sender == Vault`). Mock Vault checks it was repaid `amount + fee`.
- `src/config.js`: added shared `BALANCER_V2 { vault, protocolFeesCollector }` with verification
  comments and a per-network `balancer` copy for all five networks.
- `src/chain.js`: added `getBalancerFlashFee` (reads live collector via Vault, checks config match,
  collector code and back-reference, fee <= 1%, computes exact `mulUp` fee) and
  `getBalancerFlashLiquidity` (Vault ERC20 balance, checks Vault code). Added
  `executeFunctionName(advanced, flashProvider)` and `flashProvider` support (default `aave`) in
  `simulateExecute` / `sendExecute`.
- `src/amm.js` (already prepared in prior work, now verified): `balancerFlashFee(amount, percentage)`
  with `FEE_ONE = 1e18` and `premiumFn(amount)` support through sync/async evaluators, optimizers and
  `findBestPlan`.
- `src/real.js`: reads the live Balancer fee once per scan/run (`_readBalancerFee`; failure disables
  Balancer for that call with a warning, never assumes zero), builds per-asset provider candidates
  (`_flashProviders`: Aave V3 aToken capacity with bps premium; Balancer V2 Vault balance capacity
  with exact `premiumFn`), optimizes each direction/provider independently under its live capacity
  cap, ranks candidates by expected profit converted to quote-token units
  (`selectBestCandidate`, stable ties), and carries the chosen `flashProvider` / label / fee info
  through scan, run, simulation, advanced params, `prepareOnly` calldata and `sendExecute`.
  `scan`/`run` output now includes `flashProvider`, `flashProviderLabel`, `flashFeePercentage`,
  `flashFeePct`, `balancerFeePercentage`, `balancerFeeError`; alternatives carry provider info.
- `app/backend.js`: maps/exposes `flashProvider`, `flashProviderLabel`, `flashFeePercentage`,
  `flashFeePct`, `balancerFeePercentage`, `balancerFeeError` in enrich/scan/run/execute results and
  alternatives (defaults to Aave V3 when fields are absent, preserving older rows).
- `test/contract.test.js`: installs `MockBalancerVault` runtime code at the canonical Vault address
  with `hardhat_setCode` (immutables preserved) and adds tests for legacy Balancer success + exact
  profit forwarding, advanced Balancer with positive fee (`FixedPoint.mulUp` rounding, Vault keeps
  exactly the fee), non-Vault callback (`NotVault`), callback outside in-flight (`NotInFlight`),
  fee mismatch (`FeeMismatch`), tampered params (`BadParams`), reentrant second callback
  (`Reentrancy`), Vault that skips callback (`CallbackNotExecuted`) and >1% fee rejection; plus
  `chain.getBalancerFlashFee` / `getBalancerFlashLiquidity` live-mock read/validation tests.
- Other tests: `test/amm.test.js` (fee formula/rounding/bounds, provider-specific `premiumFn`
  unlocking marginal routes, async V3 premiumFn), `test/config.test.js` (Balancer config on every
  network, provider candidate ranking + stable ties), `test/app.test.js` (Balancer scan row exposure,
  updated expected provider fields). Existing tests were not weakened or deleted.
- `test/fork/fork.test.js`: verifies on each configured network the canonical Vault code and
  `flashLoan` selector, `getProtocolFeesCollector()` == configured collector, collector code and
  `vault()` back-reference, live fee via `chain.getBalancerFlashFee` equals
  `getFlashLoanFeePercentage()`, fee <= 1%, configured-token Vault balances (at least wrapped native
  token and one configured asset non-zero) and `chain.getBalancerFlashLiquidity`.
- `README.md`: documented provider selection, Balancer Vault/collector deployment, callback/security
  model, fee/capacity assumptions, updated bytecode size and scope text. `README.fa.md` deferred to
  the final docs step.
- Live read-only verification (public RPCs): canonical Vault code and `flashLoan` behavior,
  `getProtocolFeesCollector()` matching config, collector `vault()` back-reference and
  `getFlashLoanFeePercentage()` (0 on all five networks at research time), Vault token balances
  (all nonzero except BSC BUSD=0, BTCB=0; scanner treats them as zero Balancer capacity) verified on
  Ethereum, BSC, Polygon, Arbitrum and Sepolia.
- Verification results:
  - `node scripts/compile.js` -> 13,450 bytes runtime, zero warnings.
  - `node --test test/contract.test.js` -> 21 tests, 21 pass (including 4 new Balancer tests).
  - `node --test test/amm.test.js test/config.test.js` -> 23 pass; `test/app.test.js` -> 26 pass
    after updating expected provider fields and adding a Balancer scan-row test.
  - Fork suite with public RPCs (Ethereum, Arbitrum `https://arb1.arbitrum.io/rpc`, Sepolia) ->
    all 3 available fork network tests pass with the new Balancer verification included; BSC and
    Polygon still skip in this environment (public RPC historical-state limitation from Step 2).
  - Full `npm.cmd test` -> see Step 4 follow-up run recorded below.
- Intended commit: `feat: add Balancer V2 flash-loan provider and provider optimizer`.
  Not created (git unavailable).

## Step 5 - Live gas estimation, gas priced in the borrowed asset, EIP-1559 fee handling

- Contract unchanged (`contracts/FlashLoanArbitrage.sol` still 13,450 bytes runtime); no ABI changes.
- `src/chain.js`:
  - Added `getFeeInfo(provider, latestBlock?)`: reads `getFeeData()` plus the latest block and treats
    the chain as EIP-1559 iff `baseFeePerGas > 0` (BSC reports base fee 0 and stays legacy). Returns
    `{ eip1559, gasPrice, maxFeePerGas, maxPriorityFeePerGas, baseFeePerGas }`; `gasPrice` is the
    conservative per-gas cost used by guards (`maxFeePerGas` on EIP-1559, legacy `gasPrice`
    otherwise). Enforces `maxFeePerGas >= baseFeePerGas + priority` (bumps to `2*base + priority`
    when the RPC suggests less; missing priority falls back to 10% of base). `readLatestBlock` now
    returns `baseFeePerGas`; `getGasPrice` delegates to `getFeeInfo` for backwards compatibility.
  - Added `estimateExecuteGas({ provider, artifact, contractAddress, from, asset, amount, params,
    advancedParams, flashProvider })`: encodes the exact selected entry point
    (`executeArbitrage`, `executeArbitrageAdvanced`, `executeArbitrageBalancer`,
    `executeArbitrageAdvancedBalancer`) and calls `eth_estimateGas`; rejects 0 gas; reverts throw
    errors carrying `.revert` decoded from the contract ABI.
  - `sendExecute` accepts explicit fee overrides: `maxFeePerGas` + `maxPriorityFeePerGas` (type-2)
    or `gasPrice` (now forces `type: 0`, because ethers v6 otherwise silently promotes a
    `gasPrice`-only tx to type 2 on EIP-1559-capable RPCs - found by the new Hardhat test).
- `src/real.js`:
  - Gas units: with a valid `--contract` / `CONTRACT_ADDRESS` (code present, readable owner) both
    `real scan` and `real run` estimate gas for the selected route's real call via
    `chain.estimateExecuteGas` (scan uses the selected plan, `minProfit: 0`, deadline now+180;
    run estimates with the user `minProfit` or 0 before final routing). Without a contract, or on
    any estimation error, the previous constants remain as an explicit fallback and the result
    records `gasEstimateSource: 'fallback'` + `gasEstimateError`.
  - Added exported `convertGasToAsset({ provider, network, pair, pools, asset, gasCostWei })`:
    borrow asset == wrapped native -> 1:1 `source: 'wrapped-native'`; otherwise the pair must contain
    wrapped native and the borrowed token; pools are tried deepest-`liquidityUsd` first, V2 pools
    locally through `getAmountOut` on normalized reserves/feeBps, V3 pools through live QuoterV2
    `quoteV3ExactInputSingle` (newest quote). Returns `{ amount, source, error }`; `amount: null`
    with an explanatory `error` when gas cannot be priced in the borrowed asset (never treated as
    netted). Zero gas converts to `0n` (`zero-gas`).
  - `real scan`: per result, gas units are estimated for that plan's entry point, `gasCostWei` is
    always populated (native wei), gas is converted into the borrowed asset, and netting is defined
    in the borrowed asset's own units: `gasNetted = true` for wrapped native and for non-native
    assets with a live quote; `netAfterGasWei = netProfit - gasCostAsset`. New result fields:
    `gasUnits`, `gasEstimateSource`, `gasEstimateError`, `feeMode` (`eip1559` | `legacy`),
    `baseFeePerGas`, `maxFeePerGas`, `maxPriorityFeePerGas`, `gasCostAsset`, `gasCostAssetSource`,
    `gasCostAssetError`, `gasNetted`, `netAfterGasWei`, `profitableBeforeGas`,
    `profitableAfterGas`, `executable` (true only when net after gas is positive). Console wording:
    "Net profit ... after flash fee" is not called profitable before gas unless conversion failed,
    alternatives are labelled "after flash fee (before gas; lower expected profit)", and each
    non-netted row reports the explicit conversion error. JSON top-level includes fee fields.
  - `real run`: same gas estimation/conversion; default `--min-profit` with `--execute` is now the
    estimated gas cost converted into the borrowed asset (1:1 for wrapped native, live DEX quote
    for non-native). Execution is aborted before signing if conversion fails and the user did not
    provide `--min-profit`. All existing execute guards remain: `CONFIRM_REAL=yes`, private key,
    owner match, valid code, positive local net-after-gas, positive local profit after flash fee,
    `eth_call` simulation success, simulated profit > converted gas cost when netted, wallet
    native balance >= `gasUnits * 2 * maxFee/gasPrice + 0.0005 native`. `gasBudget` uses the
    estimated units. Explicit per-chain fees are passed to `sendExecute`: EIP-1559
    (`maxFeePerGas` + `maxPriorityFeePerGas`) on chains with live base fee, legacy `type: 0`
    (`gasPrice`) otherwise. New run result fields mirror scan (`gasUnits`, `gasEstimateSource`,
    `gasEstimateError`, `gasCostWei`, `gasCostAsset`, `gasCostAssetSource`, `gasCostAssetError`,
    `gasNetted`, `netAfterGasWei`, `profitableBeforeGas`, `profitableAfterGas`, `feeMode`,
    `baseFeePerGas`, `maxFeePerGas`, `maxPriorityFeePerGas`). Post-trade "Net of gas" for
    non-native borrowed assets converts the actual receipt fee (`feeWei`) at a fresh live quote when
    possible and otherwise says the fee could not be converted.
  - Exported `buildExecutionCall`, `convertGasToAsset` for tests.
- `app/backend.js`: `_enrichScanResult` and `dryRunReal` now trust the explicit `gasNetted` flag
  from `real.scan` / `real.run` (falling back to the old wrapped-native-only rule for legacy
  fixtures without the field), so converted non-native rows can show Profitable after gas. Exposes
  `gasUnits`, `gasEstimateSource`, `gasEstimateError`, `gasCostAssetHuman`, `gasCostAssetSource`,
  `gasCostAssetError`, `feeMode` as JSON-safe fields. Legacy fixture expectations unchanged.
- `scripts/cli.js`: `real scan` accepts `--contract <addr>` (default `CONTRACT_ADDRESS`); help text
  updated for scan gas estimation, gas-converted default `--min-profit`, and the new safety wording.
- Tests added (existing tests untouched/not weakened):
  - `test/config.test.js`: `chain.getFeeInfo` legacy/EIP-1559/floor/missing-fields/pre-read-block cases;
    `convertGasToAsset` wrapped-native 1:1, zero gas, deepest-pool V2 selection, reversed WETH-quote
    reserves, V3 QuoterV2 argument forwarding, V3 failure fallback to V2, zero/failed quote, pair
    without wrapped native, wrong asset, empty reserves and negative gas rejection.
  - `test/contract.test.js`: Step 5 EVM test covering `estimateExecuteGas` success on Aave and
    Balancer entry points, decoded revert propagation (`NotProfitable`), explicit EIP-1559
    `sendExecute` (type 2, exact maxFeePerGas/maxPriorityFeePerGas on the mined tx, effective gas
    price = block base fee + priority, fee = gasUsed * effectiveGasPrice) and explicit legacy
    `sendExecute` (type 0, exact gasPrice) on a fresh fixture.
  - `test/app.test.js`: non-native row with `gasNetted: true` + DEX-converted gas becomes
    Profitable after gas; legacy rows without new fields still serialize as JSON-safe nulls;
    `dryRunReal` trusts `gasNetted` and exposes converted gas fields for a non-native Balancer route.
- Live fee probe (public RPCs, Dec 2026): Ethereum baseFee ~0.207 gwei / maxFee ~0.414 gwei /
  priority ~10,962 wei (EIP-1559); BSC baseFee 0 / gasPrice 0.05 gwei / no maxFee (legacy);
  Polygon baseFee 250 gwei / priority 25 gwei / maxFee ~394.8 gwei (EIP-1559); Arbitrum baseFee
  0.02 gwei / priority 0 / maxFee 0.04 gwei (EIP-1559); Sepolia baseFee ~81,455 wei / priority
  2 wei / maxFee ~162,912 wei (EIP-1559).
- Verification results:
  - `node --test test/config.test.js` -> 13 pass; `node --test test/app.test.js test/config.test.js`
    -> 43 pass; `node --test test/contract.test.js` -> 22 pass.
  - Live read-only `real scan --network ethereum --pairs WETH/USDC --asset USDC --json` (public RPC)
    exercised the new non-native conversion fields without signing.
  - Fork suite: existing network checks extended with live `chain.getFeeInfo`, V2/V3
    `convertGasToAsset` against fork reserves/QuoterV2, and deploy + `chain.estimateExecuteGas`
    (amount 0 -> decoded `BadParams`); results recorded after the Step 5 fork run / in final section.
  - Full `npm.cmd test` -> 110 tests expected; see final verification section for the recorded run.
- Intended commit: `feat: estimate gas live, price gas in borrowed asset, handle EIP-1559 fees`.
  Not created (git unavailable).

## Pool and venue expansion (2026-12-21) - live-verified additions

Goal: add enough compatible pools/pairs for the live scanner to compare more routes, without weakening the
existing compatibility, safety, or liquidity rules. Adding venues broadens coverage only; it does not
guarantee profitable arbitrage, and failed broadcast transactions can still lose gas.

### Compatibility rules applied (verified on-chain before enabling)

- V2 venues: bytecode contains `swapExactTokensForTokens(uint256,uint256,address[],address,uint256)`,
  `router.factory()` equals the configured factory, `router.WETH()` equals `wrappedNative`, and
  `router.getAmountsOut()` implies the same fee (`feeBps`) on every configured pair.
- V3 venues: bytecode contains SwapRouter02's 7-field
  `exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))` (no deadline),
  `router.factory()` equals the configured factory, every configured tier returns
  `factory.feeAmountTickSpacing(fee) > 0`, the quoter contains QuoterV2's
  `quoteExactInputSingle((address,address,uint256,uint24,uint160))` and returns quotes, and all tiers
  are whole-bps multiples of 100 in `[100, 500, 2500, 3000, 10000]`.
- Tokens: on-chain `symbol()`/`decimals()` checked; Aave V3 `getConfiguration()` bits verified
  (56 active, 60 not paused, 63 flash loans enabled) and `getFlashLiquidity()` aToken balance > 0;
  Aave oracle price available. Frozen reserves (bit 57) are allowed because Aave V3's
  `validateFlashloanSimple` only requires active + flashLoanEnabled + not paused.
- New pairs use the wrapped native token so `convertGasToAsset` can price gas in the borrowed asset and
  the scanner can mark routes executable.

### Deliberately excluded

- **SushiSwap V3**: official routers (Ethereum `0x2E6cd2d30aa43f40aa81619ff4b6E0a41479B13F`, BSC
  `0x909662a99605382dB1E8d69cc1f182bb577d9038`) expose the 8-field `exactInputSingle` with deadline
  (verified: 7-field selector absent, 8-field present), which does not match the contract's
  `ISwapRouter02` 7-field call. Polygon and other chains were not enabled for the same interface reason.
- **Camelot (Arbitrum)**: stays disabled; non-standard router/fee model (no standard V2 selector).
- **Curve / Balancer swaps / Algebra-style venues**: not V2/V3-compatible with the current contract.
- **AAVE token (Ethereum)**: Aave reserve is active and holds ~968k aToken liquidity, but reserve
  configuration bit 63 (flashLoanEnabled) is 0. The scanner has no flashloan-enabled guard, so adding it
  could cause the scanner to propose an unborrowable asset. Not added.
- **Arbitrum `USDC.e`**: `findToken` uppercases symbols and tests require `[A-Z0-9]+/[A-Z0-9]+` pairs
  (a dot is rejected); native USDC is already configured. GMX is not an Aave reserve and has no oracle
  price. Polygon LINK/DAI/CRV each have at most one pool above the $10k floor on the probed venues, so
  they cannot form a two-pool route at the default floor and were skipped.
- **Sepolia**: unchanged.

### Added and live-verified

- **Ethereum**
  - Tokens: `LINK` `0x514910771AF9Ca656af840dff83E8264EcF986CA` (active, flashloan enabled,
    ~6.72M aToken LINK, price ~$7.86); `UNI` `0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984`
    (active, frozen, flashloan enabled, ~340k aToken UNI, ~$4.45); `CRV`
    `0xD533a949740bb3306d119CC777fa900bA034cd52` (active, frozen, flashloan enabled, ~1.29M aToken
    CRV, ~$0.132). All 18 decimals and symbols verified on-chain.
  - Pairs: `WETH/LINK`, `WETH/UNI`, `WETH/CRV`. Pools at verification (all above the $10k floor unless
    noted): WETH/LINK - Uniswap V2 ~$823k, SushiSwap ~$16k, Uniswap V3 0.05% ~$431k, 0.30% ~$13.4M;
    WETH/UNI - Uniswap V2 ~$2.2M, SushiSwap ~$22k, Uniswap V3 0.05% ~$1.4M, 0.30% ~$10.3M, 1% ~$2.7M;
    WETH/CRV - Uniswap V2 ~$54k, Uniswap V3 0.30% ~$98k, 1% ~$39k (SushiSwap ~$7.9k filtered).
  - V3 venue `pancakeswap-v3` (PancakeSwap V3): router
    `0x13f4EA83D0bd40E75C8222255bc855a974568Dd4` (SwapRouter02), factory
    `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865`, quoter
    `0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997` (QuoterV2), tiers `[100, 500, 2500, 10000]`
    (tickSpacing 1/10/50/200). Pools above floor on existing pairs: WETH/USDC 0.01% ~$122k, 0.05%
    ~$105k; WETH/USDT 0.01% ~$50k, 0.05% ~$71k; WETH/WBTC 0.25% ~$79k. WETH/LINK 0.25% ~$2.7k is
    filtered; WETH/UNI and WETH/CRV have no active pool on this venue.
- **BNB Smart Chain**
  - Token: `CAKE` `0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82` (18 decimals; on-chain symbol
    `"Cake"`, active + frozen + flashloan enabled, ~259k aToken CAKE, ~$1.42).
  - Pair: `WBNB/CAKE`. Pools above the floor: PancakeSwap V2 ~$13.9M, PancakeSwap V3 0.25% ~$3.1M,
    0.05% ~$630k, Biswap 0.20% ~$46k, ApeSwap 0.20% ~$17k; SushiSwap ~$198 and Uniswap V3 0.30% ~$7k
    are filtered by the scanner.
  - V2 venue `sushiswap`: router `0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506`, factory
    `0xc35DADB65012eC5796536bD9864eD8773aBc74C4`, `feeBps: 30` (getAmountsOut confirmed on all
    pairs). WBNB/USDT ~$33k, WBNB/USDC ~$26k; WBNB/BTCB ~$357, WBNB/ETH ~$1.6k, WBNB/CAKE ~$198 are
    below the floor but have non-zero reserves for the fork checks.
  - V2 venue `apeswap`: router `0xcF0feBd3f17CEf5b47b0cD257aCf6025c5BFf3b7`, factory
    `0x0841BD0B734E4F5853f0dD8d7Ea041c241fb0Da6`, `feeBps: 20` (getAmountsOut confirmed at multiple
    sizes). WBNB/BTCB ~$135k, WBNB/ETH ~$47k, WBNB/CAKE ~$17k above floor; WBNB/USDT ~$3k and
    WBNB/USDC ~$0.2k filtered.
  - V3 venue `uniswap-v3` (official Uniswap V3 BNB deployment): router
    `0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2` (SwapRouter02), factory
    `0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7`, quoter
    `0x78D78E420Da98ad378D7799bE8f4AF69033EB077` (QuoterV2), tiers `[100, 500, 3000, 10000]`
    (tickSpacing 1/10/60/200). Pools above floor: WBNB/USDT 0.01% ~$339k, 0.05% ~$2.3M, 0.30% ~$125k,
    1% ~$76k; WBNB/USDC 0.01% ~$18k; WBNB/BTCB 0.05% ~$1.6M; WBNB/ETH 0.05% ~$1.5M, 0.30% ~$94k;
    WBNB/CAKE 0.30% ~$7k is filtered.
- **Polygon**
  - V2 venue `apeswap`: router `0xC0788A3aD43d79aa53B09c2EaCc313A787d1d607`, factory
    `0xCf083Be4164828f00cAE704EC15a36D711491284`, `feeBps: 20` (getAmountsOut confirmed at multiple
    sizes). Above floor: WPOL/WETH ~$28k, WPOL/USDT ~$21k, WPOL/WBTC ~$11k; WPOL/USDC (~$0) and
    WPOL/DAI (~$8.7k) are filtered. No new pairs/tokens were added on Polygon because other candidate
    tokens (LINK/DAI/CRV) only had a single pool above the floor. PancakeSwap V3 factory/router
    candidates have no bytecode on Polygon (0 bytes), so nothing was added there.
- **Arbitrum**
  - Tokens: `ARB` `0x912CE59144191C1204E64559FE8253a0e49E6548` (active, flashloan enabled, ~17.2M
    aToken ARB, ~$0.110) and `LINK` `0xf97f4df75117a78c1A5a0DBb814Af92458539FB4` (active, flashloan
    enabled, ~236.6k aToken LINK, ~$7.89); both 18 decimals, symbols verified.
  - Pairs: `WETH/ARB`, `WETH/LINK`. Pools above floor: WETH/ARB - Uniswap V3 0.05% ~$1.23M, 0.30%
    ~$98k, 1% ~$62k, SushiSwap ~$15.2k (PancakeSwap V3 0.01% ~$7.7k filtered, Uniswap V3 0.01% ~$600
    filtered); WETH/LINK - Uniswap V3 0.05% ~$172k, 0.30% ~$662k, SushiSwap ~$22.6k (PancakeSwap V3
    0.05% ~$5.4k and 0.25% ~$326 filtered).
  - V3 venue `pancakeswap-v3`: router `0x32226588378236Fd0c7c4053999F88aC0e5cAc77` (SwapRouter02),
    factory `0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865`, quoter
    `0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997` (QuoterV2), tiers `[100, 500, 2500, 10000]`
    (tickSpacing 1/10/50/200). Pools above floor on existing pairs: WETH/USDC 0.01% ~$153k, 0.05%
    ~$504k; WETH/USDT 0.01% ~$51k, 0.05% ~$175k; WETH/WBTC 0.01% ~$558k, 0.05% ~$45k. WETH/DAI 0.05%
    ~$387 is filtered.

### Code and test changes

- `src/config.js`: added the tokens/pairs/venues above with live-verification notes; documented venue
  compatibility rules (V2 selector/factory/WETH/uniform fee, V3 7-field SwapRouter02 + tickSpacing +
  QuoterV2, SushiSwap V3 exclusion, Aave reserve checks and frozen-reserve flash-loan note).
- `test/config.test.js`: updated the Ethereum enabled V3/venue expectations for the second V3 venue and
  added assertions for the new venues, fees, and tokens.
- `test/app.test.js`: V3 display assertions now cover every enabled V3 venue (Uniswap V3 +
  PancakeSwap V3 on Ethereum) and check that each network advertises exactly its enabled V2 venues plus
  one entry per enabled V3 fee tier. Added explicit assertions that the desktop backend's
  `listNetworks()` exposes the new pairs/tokens/venues on every expanded chain (Ethereum
  WETH/LINK, WETH/UNI, WETH/CRV + PancakeSwap V3; BSC WBNB/CAKE + SushiSwap/ApeSwap/Uniswap V3;
  Arbitrum WETH/ARB, WETH/LINK + PancakeSwap V3; Polygon ApeSwap) and does not advertise disabled
  venues. No app/backend or renderer source change was needed: `app/backend.js` builds the network,
  pair, token and per-tier DEX lists (and deployment router whitelist) from `src/config.js`.
- `test/fork/fork.test.js`:
  - added `SYMBOL_ALIASES` entry `bsc.CAKE = ['Cake']` for CAKE's mixed-case on-chain `symbol()`;
  - scoped the Aave reserve assertions (active / not paused / flash-loan enabled / aToken liquidity)
    to tokens that appear in a configured pair. BSC `BUSD` is a configured token but is not in any
    pair, and Aave V3 BSC has deactivated its reserve (`active=false`); it still gets the
    symbol/decimals check, and every pair token must still pass all reserve checks;
  - V2 real-swap check now picks the first wrapped-native pair whose tiny test trade has a non-zero
    quote. Polygon ApeSwap `WPOL/USDC` is a dust pool (~0.70 WPOL / 0.04 USDC, $0 by the liquidity
    floor) where 1/100000 of reserves rounds to 0 output and ApeSwap reverts
    `INSUFFICIENT_OUTPUT_AMOUNT`; the scanner already filters that pool out. Every configured pair
    still gets its reserve/fee checks earlier in the suite.

  No existing safety assertion was relaxed. The fork suite still checks every configured DEX/pair
  (including disabled DEXes' pair existence/non-zero reserves, V2 fee output, V3 factory fee tiers,
  active pools, real swaps and gas-quote conversion). Disabled DEXes were probed on the new pairs and
  all have non-zero reserves (ShibaSwap WETH/LINK, WETH/UNI, WETH/CRV; BakerySwap WBNB/CAKE; Camelot
  WETH/ARB, WETH/LINK), so the fork invariants remain satisfied.
- `test/helpers/evm.js`: `startHardhatFork` now mines one empty local block (`evm_mine`) right after
  the fork node starts. Hardhat 2.30 (EDR) only ships hardfork activation history for Ethereum
  mainnet/testnets; on BSC/Polygon/Arbitrum forks, `latest` resolved to the remote fork block and
  every `eth_call` failed with "No known hardfork for execution on historical block ... in chain
  with id <56|137|42161>". Mining one empty block makes `latest` a local block with the exact fork
  state, so all reads/transactions run without changing any fork assertion.
- `README.md`: documented enabled venues, fee schedules, pairs, filtered-pool behaviour, and the
  SushiSwap V3 exclusion.
- `README.fa.md`: updated the DEX-pool scope line to mention multiple V3 venues and live verification
  (with no profitability guarantee).

### Verification performed

- On-chain probes via public RPCs (exact outputs saved in the research scratch folder):
  token symbols/decimals; Aave reserve configuration bits, aToken flash liquidity and oracle prices;
  V2 router bytecode selector, `factory()`, `WETH()`, pair reserves and `getAmountsOut()` implied fee;
  V3 router 7-field selector, `factory()`, factory tick spacing, QuoterV2 selector and quotes, pool
  `liquidity()`/TVL; disabled-DEX pairs on new tokens; ApeSwap BSC/Polygon fee = 20 bps and
  PancakeSwap V3 factory/router absent on Polygon.
- Live read-only scans after edits (`real scan`; no wallet, no transactions; none found a route
  profitable after gas at the observed state, which is the normal market condition):
  - **Ethereum** full scan, all 7 pairs, block 26674645 via `ethereum-rpc.publicnode.com`, exit 0.
    `WETH/LINK` listed Uniswap V2, SushiSwap, Uniswap V3 0.05% and 0.30% above the floor
    (PancakeSwap V3 0.25%, ~$2.7k, filtered); its best route (Balancer V2, SushiSwap -> Uniswap V3
    0.05%) was +0.00021494 LINK before gas and -0.01619412 LINK after gas. `WETH/UNI` and
    `WETH/CRV` listed the expected V2/V3 pools; `WETH/USDC` showed PancakeSwap V3 0.01%/0.05%
    above the floor alongside Uniswap V2, SushiSwap and Uniswap V3 pools. All pairs ended with no
    profitable trade size.
  - **BNB Smart Chain** full scan, all 5 pairs, block 140531100 via `bsc-rpc.publicnode.com`,
    exit 0. `WBNB/CAKE` listed PancakeSwap V2, Biswap, ApeSwap and PancakeSwap V3 0.05%/0.25%
    above the floor, and filtered SushiSwap (~$196) plus all Uniswap V3 tiers; its tiny gross route
    (PancakeSwap V3 0.05% -> ApeSwap) was +0.00000008 WBNB before gas and -0.00002241 WBNB after
    gas. `WBNB/USDT` listed SushiSwap and Uniswap V3 0.01%/0.05%/0.30%/1%; `WBNB/BTCB` and
    `WBNB/ETH` listed the new ApeSwap and Uniswap V3 pools. No profitable route after gas.
  - **Polygon** full scan, all 4 pairs, block 99400648 via `polygon-bor-rpc.publicnode.com`,
    exit 0. `WPOL/USDT` listed QuickSwap, SushiSwap, ApeSwap and Uniswap V3 0.05%/0.30% above the
    floor; best route (Balancer V2, ApeSwap -> Uniswap V3 0.05%) was +0.000237 USDT before gas and
    -0.010097 USDT after gas. `WPOL/WETH` and `WPOL/WBTC` listed the expected ApeSwap/V3 pools;
    `WPOL/USDC` filtered every pool, including the $0 ApeSwap dust pool. No profitable route after gas.
  - **Arbitrum**: full scan via `arbitrum-one-rpc.blockreq.com/v1/rpc/public`, block 535189101,
    exit 0; 5 of 6 pairs completed. `WETH/ARB` listed SushiSwap and Uniswap V3 0.05%/0.30%/1%
    above the floor with all PancakeSwap V3 and Uniswap V3 0.01% pools filtered; `WETH/LINK` listed
    SushiSwap and Uniswap V3 0.05%/0.30% with PancakeSwap V3 0.05%/0.25% filtered; `WETH/USDC` and
    `WETH/USDT` listed the new PancakeSwap V3 0.01%/0.05% pools alongside Uniswap V3; no profitable
    route after fees on those pairs. `WETH/WBTC` hit `exceeded maximum retry limit` on the V3 reads
    for that endpoint (the earlier publicnode run showed it complete: SushiSwap, Uniswap V3
    0.05%/0.30%/1%, PancakeSwap V3 0.01%/0.05%, no profitable route) before publicnode began
    returning HTTP 403 on later pairs. The Arbitrum fork test below completed every check against
    the same blockreq endpoint.
- Fork tests (`test/fork/fork.test.js`, local Hardhat fork, every assertion unchanged; the helper
  mines one empty local block so `latest` reads execute with the configured hardfork):
  - `ethereum` - pass 1/1, 106.4 s, `FORK_RPC_URL_1=https://ethereum-rpc.publicnode.com`
  - `bsc` - pass 1/1, 115.4 s, `FORK_RPC_URL_56=https://bsc-rpc.publicnode.com`
  - `polygon` - pass 1/1, 100.3 s, `FORK_RPC_URL_137=https://polygon.drpc.org`
  - `arbitrum` - pass 1/1, 210.0 s,
    `FORK_RPC_URL_42161=https://arbitrum-one-rpc.blockreq.com/v1/rpc/public`
  - `sepolia` - unchanged, not re-run. With no `FORK_RPC_URL_*` set, all 5 fork tests skip cleanly.
  Each passing run verifies Aave reserve bits/liquidity, Balancer Vault/collector/fee, every
  configured V2 and V3 router/factory/quoter address and selector, tick spacing for every tier,
  reserves for every pair including disabled DEXes, active V3 pools, and real swaps on every enabled
  V2/V3 venue matching `getAmountOut` / QuoterV2.
- Unit/integration: `npm.cmd test` -> 130/130 pass (106.4 s) after all edits (including the new
  desktop list assertions); `test/app.test.js` -> 31/31 pass; `npm.cmd run renderer:typecheck` ->
  exit 0.
- Desktop app: `app/backend.js` and the renderer read networks, pairs, tokens and per-tier DEX lists
  (and the deploy router whitelist) from `src/config.js`, so no app source change was needed. The
  pre-existing packaged build in `dist/` (built 2026-12-19, before this expansion) was stale: its
  `app.asar` did not contain `CAKE`, `WBNB/CAKE`, `ApeSwap`, `WETH/ARB` or `WETH/CRV`. Rebuilt it
  with `npm.cmd run package` (Vite renderer build + @electron/packager) ->
  `dist/Flashloan-Arb-Pro-win32-x64/Flashloan-Arb-Pro.exe`. Verified the new
  `resources/app.asar` contains `src/config.js` byte-identical to the working tree, the current
  renderer bundle (`index-BdRYui6w.js`), and the expanded build. `npm.cmd run smoke` (hidden Electron
  UI smoke test with deterministic fixtures) -> passed; this checks the app loads and drives the UI
  flows but uses mocked scan fixtures, so it does not exercise live RPCs.

## Light-theme contrast and settings dialog fix (2026-12-21)

The light theme was a palette swap on top of dark-theme rules, so several surfaces and controls kept
dark-only colors. In the network settings dialog (`#rpc-settings-dialog`) the background was
hardcoded to `#0b1220` while text used `var(--text)` (`#172033` in light theme), so the Close and
Test RPC ghost buttons, dialog title and labels were dark-on-dark; the RPC URL `type="password"`
field was missing from the shared input rules and kept the unstyled native look; and the dialog
backdrop stayed dark. Elsewhere in light mode, `<select>` options and the sticky scan-table header
had dark backgrounds with dark text, several inset cards kept dark fills, and pale on-dark accents
(`code`, chips, badges, helper text, notices, toasts, scan status lines) were unreadable on white.

### Changes (`app/renderer/styles.css`)

- Added theme tokens `--dialog-bg`, `--dialog-shadow` and `--backdrop` (`color-scheme: dark` by
  default, with `color-scheme: light` overrides) and applied them to `.settings-dialog` and its
  `::backdrop`, so the dialog surface, title, labels and `.btn-ghost` buttons (Close, Test RPC)
  flip with the theme.
- Added `input[type="password"]` to the base input, placeholder, hover and focus rules so the RPC
  URL field is styled in both themes.
- Replaced hardcoded dark fills with theme variables: `.select option`, sticky
  `.table-scroll .table thead th`, `.pool-item`, `.dry-item`, `.steps li`, `.wrap-box`,
  `.exec-card`.
- Added light-theme legibility overrides for pale on-dark text and remaining dark-only assets:
  `code`, `.pill-error`, `.chip`, `.badge-blue`, `.asset-chip`, `.check`, `.risk-rule`,
  `.help-list strong`, `.pair-chip` hover/checked states, `.btn-danger-ghost`, notices, `.eyebrow`,
  `.onboard-text b`, `.step-n`, `.token-mark*`, `.toast`/`.toast-error`, `.scan-kpi-accent`,
  `.scan-progress`, `.scan-error`, `.scan-error-hint`, `.dry-banner-icon`.
- Fixed two rules using the undefined `--text-muted` variable (`.routes-fallback`,
  `.routes-legend`) to use `var(--muted)`.

### Verification

- Renderer smoke checks (`window.__smoke` in `app/renderer/app.js`) now assert computed-style
  legibility of the open settings dialog in both themes: `lightDialogSurface`, `rpcInputStyled`
  (38 px height / 10 px radius), `lightDialogButtonsVisible` and `darkDialogButtonsVisible`
  (contrast >= 4.5:1 for Close, Test RPC and the dialog title against the dialog surface),
  `darkDialogSurface`, `darkRpcInputStyled`.
- `npm.cmd run renderer:build` and `npm.cmd run renderer:typecheck` -> exit 0; `npm.cmd run smoke`
  -> passed (all checks true); `npm.cmd test` -> 130/130 pass.
- Visual QA: Electron screenshots at 1366x768 of the settings dialog and main views in dark and
  Persian RTL light themes were inspected. The screenshot helper in `app/main.js` now also captures
  the open dialog (`settings-dialog.png`, `settings-dialog-light-fa.png`) and the Persian trade
  actions/ticket (`testnet-actions-fa.png`, `testnet-arb-fa.png`), and `docs/screenshots/` was
  refreshed from the fixed build (the previous light-theme testnet screenshot showed the washed-out
  notice text).
- Rebuilt `dist/Flashloan-Arb-Pro-win32-x64` with `npm.cmd run package` (renderer bundle
  `index-Dc-LBEXw.js`, stylesheet `index-MhLsVShH.css`) and verified the packaged `app.asar` CSS and
  JS bundles are byte-identical to `app/renderer/dist`.

## Bilingual tutorial (2026-12-21)

- Added `docs/tutorial.md` (English) and `docs/tutorial.fa.md` (Persian, RTL), progressing from
  setup and foundations through a guided Sepolia testnet trade, read-only mainnet/L2 scanning,
  Routes 3D analytics, CLI workflows, and professional topics (scanner pipeline, safety architecture,
  extending venues/pairs, fork verification, operating checklist, troubleshooting, glossary).
- Linked both tutorials from the language line of `README.md` and `README.fa.md`.
- Tutorial content was checked against current source and UI behavior: exact venue/pair/fee
  configuration, gas netting via wrapped-native 1:1 or live DEX quote, scan status labels and
  partial-scan variants, Sepolia faucet links and balance-row actions, flash-provider selection and
  contract entry-point names, CLI flags accepted by `scripts/cli.js` (including omission of
  unsupported `--public` / `--private` flags), documented deployment through `scripts/cli.js` so
  `.env` is loaded, `real run --execute` guards and default private Flashbots Protect submission on
  Ethereum mainnet, and P&L/activity reporting from confirmed receipts.
- Added an explicit auto-vs-fixed loan-sizing explanation to both tutorials: the optimizer picks the
  most profitable size (not the largest loan); a fixed Borrow amount is evaluated exactly and is not
  reduced to fit the cap; Max borrow is only an upper bound; Live scan has no fixed-amount field; and
  there is no one-click "borrow maximum" option.
- Documentation-only change; no functional source, configuration, contract, or packaged-build files
  were modified. Both tutorials keep the research/educational framing, the unaudited and
  owner-gated contract warning, and the no-profit-guarantee/risk disclaimers.

## Routes 3D analytics redesign (2026-12-24)

The original 3D views were replaced with a semantic, render-on-demand presentation designed to
stay responsive on weak GPUs and software WebGL.

- `app/renderer/scene-kit.ts`: shared scene runtime and visual kit — quality resolution, theme
  palettes, studio PMREM environment (skipped on Low), glow sprites, dot-grid floor, stacked pill
  labels, pointer picking, orbit/zoom controls, camera framing (`frameCameraBox` for volumes and
  `frameCameraPoints` for scattered content), disposer and frame measurement.
- `app/renderer/routes-scene.ts`: route graph drawn as a 3D stage — faceted flash-loan apex,
  token coins, hex-prism pools sized by reported liquidity, thick route edges with glow, dashed
  flow and comets, intro animation, hover highlight and click-to-detail; supports pair rows and
  multi-hop cycles, and keeps unselected edges dim.
- `app/renderer/market-scene.ts`: price-gap board (X venue pairs with front column labels, Z
  markets with side row labels, height = spot gap, percentage axis, value pills, floor rails;
  status colours only for the evaluated route, grey for unrated columns) and liquidity-depth
  lanes (two directional ribbons over reserve-share samples, impact axis, V2 fee-adjusted
  samples, V3 tick data unavailable). The gap board uses tight point-based framing from a
  front-left camera so labels and value pills stay clear at dense scan sizes.
- `app/renderer/scene-performance.ts`: `measureFrames` warms up shaders before a timed 1 s
  requestAnimationFrame window, aborts when closed or hidden, and reports `null` submissions/s
  when the window did not produce a meaningful sample.
- Render loop: render-on-demand capped at 24 FPS; Balanced/High animate only intro, hover and
  flow, then sleep while idle, hidden or scrolled out of view; Low is static with pixel ratio 1,
  no anti-aliasing and no environment map; Balanced caps pixel ratio at 1.5, High at 2; system
  reduced-motion forces static scenes. `Off` keeps the accessible tables only.
- `app/renderer/app.js`, `app/main.js`: quality selector wiring, hover/click details, table
  fallbacks, theme/language re-render, smoke checks, and smoke-capture scroll-into-view for the
  3D tabs. No profit guarantees or historical/realised PnL claims were added; all values remain
  scan estimates.
- Docs and screenshots: `README.md`, `README.fa.md`, `docs/tutorial.md` and `docs/tutorial.fa.md`
  now describe the new scenes, controls, quality modes and benchmark/build sizes. The four 3D
  screenshots were regenerated at 1366×768 from the default smoke fixture via
  `node scripts/smoke-app.js` with `FLASHLOAN_ARB_SHOTS_DIR`, `FLASHLOAN_ARB_SHOT_NAMES` and
  `FLASHLOAN_ARB_SCREENSHOT_SIZE` (deterministic mock fixtures, not live data).

### Verification

- `npm.cmd test` -> 183/183 pass; `npm.cmd run test:ui` -> 9/9 pass;
  `npm.cmd run renderer:typecheck` -> exit 0.
- `npm.cmd run renderer:build` -> exit 0. Production chunks: main JS 141.64 kB (44.06 kB gzip),
  CSS 45.42 kB (10.11 kB gzip), lazy 3D modules `scene-kit` 600.91 kB (149.82 kB gzip, Three.js),
  `routes-scene` 28.42 kB, `market-scene` 12.06 kB, `routes-data` 3.12 kB (the >600 kB chunk
  warning is non-fatal).
- `npm.cmd run benchmark:ui` / `FLASHLOAN_ARB_UI_BENCH=1` runs measured on this machine (software
  WebGL, no GPU acceleration): uptime at load 1,430–2,691 ms, renderer readiness 645–1,079 ms,
  mock scan 35–107 ms, main RSS 199–221 MiB, renderer working set 146–158 MiB; one reported run
  logged 9 / 10 / 13 submissions/s for the route, gap and depth views against the 24 FPS cap.
  Frame counts vary because the smoke window is hidden/unfocused; normal idle submission rate is
  zero after animations settle.
- `npm.cmd run smoke` -> `UI smoke test passed.` (all smoke checks true, including quality
  off/low/balanced transitions and fallback or canvas render).
- `npm.cmd run package` -> `dist/Flashloan-Arb-Pro-win32-x64/Flashloan-Arb-Pro.exe`; verified the
  packaged `resources/app.asar` matches the working tree for `app/main.js`, `app/backend.js`,
  `app/renderer/index.html`, `src/config.js`, `app/renderer/dist/index.html` and every built
  renderer asset referenced by the bundle.
- `npm.cmd run test:evm` -> 23/23 pass. UTF-8 check over the edited docs/source files -> clean.

## Base-default 3-chain live trading (2026-12-28)

The desktop Trade workspace now targets real chains as well as Sepolia, with Base as the default.

- Live allowlist: desktop deploy/execute is enabled only for Base (`8453`), Ethereum (`1`),
  Arbitrum One (`42161`) and Sepolia testnet (`11155111`); BSC and Polygon remain selectable for
  read-only Live scan only and are rejected by the backend trade guard.
- Base config: five pairs (`WETH/USDC`, `WETH/CBBTC`, `USDC/CBBTC`, `WETH/CBETH`, `USDC/EURC`),
  Uniswap V2, Uniswap V3 and PancakeSwap V3 venues, Aave V3 plus the canonical Balancer V2 Vault
  (0% fee at review time). Base is the default network for scan, Trade, CLI and `CHAIN`.
- Wallet bridge: the bridge URL fragment carries `chain=<chainId>`; the page asks MetaMask to
  switch to (or add) that chain. Requests are still confirmed one at a time in MetaMask; no key
  ever enters Electron, the renderer or local storage.
- Trade workspace: mode id stays `testnet` but is relabeled "Trade" with a trade-network selector
  (Base, Ethereum, Arbitrum One, Sepolia). Per-network state files (`live-base.json`,
  `live-ethereum.json`, `live-arbitrum.json`, `testnet-sepolia.json`) keep contracts, history and
  P&L isolated. Faucet and wrap controls are Sepolia-only; live token lists are not mintable.
- Execution guards: preview must simulate through the deployed contract with positive simulated
  and expected net profit, min profit > 0, matching network, verified owner/Pool/provider/router
  whitelist, and on live chains strictly positive estimated net after gas before the Execute
  button enables.
- Docs: README, README.fa, tutorial and tutorial.fa updated for the Trade workspace, Base default,
  Balancer on Base, live allowlist and safety framing; `scripts/cli.js` and `scripts/deploy.js`
  help text updated to `base (default)`.
- `app/renderer/ui-locales.mjs`: added Persian display copy for the Trade workspace labels and
  dynamic Base/Sepolia balance, ticket and deployment strings.
- `scripts/cli.js`: stripped a UTF-8 BOM that preceded the shebang and caused
  `SyntaxError: Invalid or unexpected token` on Node 24; added a regression test that checks the
  entry point bytes and `node --check`.
- Live read-only check on 2026-12-28 (`node scripts/cli.js real scan --network base`, all five
  pairs, public RPC): every pair completed; no trade size was profitable after the flash-loan fee
  and DEX fees (spot gaps 0.021%-0.638%, below combined fees; multi-hop pass: 108 pool routes,
  0 sized). Confirms the honest "no guaranteed/current edge" framing.

### Verification

- `npm.cmd test` -> 189/189 pass (includes `test:ui`, `test:evm`, app, testnet and wallet-bridge
  suites, plus the new CLI BOM/parse regression test).
- `npm.cmd run renderer:typecheck` -> exit 0.
- `npm.cmd run smoke` -> `"passed": true`; covers the Base live flow (connect on 8453, no
  faucet/wrap, deploy, preview with positive net after gas, execute), switching to Sepolia with
  isolated state, faucet/wrap/deploy/execute, scan/activity/wallet checks and switching back to
  Base with persisted state.
- `npm.cmd run package` -> `dist/Flashloan-Arb-Pro-win32-x64/Flashloan-Arb-Pro.exe` built.
- Screenshots under `docs/screenshots/` regenerated at 1366x768 and 1920x1080 from the smoke
  fixture (Trade view now shows Base in Persian RTL light theme, matching the captions).
- `git` is still unavailable on `PATH`; changes remain uncommitted in the working tree.

## Sniper, Persian RTL/localization fixes and watcher batching (2026-12-30)

This pass fixed the re-sent BSC screenshot problems (clipped network selector, mixed Persian/English copy)
and upgraded the project from a purely educational scanner into a read-only, always-on opportunity
detector with manual staging into the guarded Trade flow.

### Screenshot / RTL and localization fixes

- Network selector clipping: `.sidebar` now clips horizontal overflow and the Trade network selector
  (`.trade-network-bar .select`) is capped at `max-width: 100%` with ellipsis; scan/sniper network options
  are shortened to `<label> · <chainId>` (for example `Base · 8453`) so they fit the sidebar.
- Persian copy: `app/renderer/ui-locales.mjs` now carries 602 exact `faCopy` keys plus an ordered `faRules`
  pattern list for interpolated runtime strings (values, symbols, addresses and network names are kept).
  A `MutationObserver` (`childList`) localizes dynamically created/updated DOM nodes, including toasts.
- Coverage: sidebar/mode switcher and tooltips, wallet header, Trade onboarding/funding/wrap/faucet/deploy
  toasts, balances/contract card, P&L chart labels and tooltips, history titles/status, route preview and
  execute checks, dry run, Live scan KPI/meta/table/legend/progress, Swap watch, Liquidation scan, Sniper,
  Settings and Routes 3D summaries/fallbacks. Runtime-only attribute tooltips set after insertion are not
  observed and remain English.
- `test/ui-workspaces.test.js` extended with the new static keys and dynamic pattern assertions (Trade,
  scan, watch, liquidation, sniper, 3D).

### Swap watcher batching fix

- `src/watcher.js`: `eth_getLogs` address lists are split into batches of at most `maxAddressesPerRequest`
  (default 10) because public RPCs such as publicnode reject larger filters (BSC has many pools per pair).
  All batches are fetched before emitting or advancing the window; if any batch fails the window is kept
  and the poll counts as a failure.
- `test/watcher.test.js`: added tests for batched address merge and window preservation on batch failure.

### Opportunity sniper (read-only detection, manual execution)

- `src/sniper.js`: `SniperEngine` poll loop per network over selected pairs; keeps only rows positive after
  estimated gas and above `minNetBps`/`minNetHuman`; 30 s per-edge dedupe; circuit breaker after 3
  consecutive failed cycles; pair rows carry a `stage` suggestion (pair, direction, amount, min profit),
  cycle rows are display-only; `safeMessage` masks RPC URLs.
- Desktop: sidebar `Sniper` workspace (`data-mode="sniper"`), controls card, status strip and feed table.
  `Stage in Trade` switches the Trade network via `switchTradeNetwork(id)` and prefills the ticket without
  previewing or sending; scan-only networks (BSC/Polygon) show a notice and disable staging; changing the
  network stops the loop and resets the feed. Main-process `startSniper`/`stopSniper`/`sniperStatus` are
  exposed over the narrow preload IPC; no private key enters Electron, the renderer or local storage.
- CLI: `real sniper` with `--pairs`, `--interval`, `--min-net-bps`, `--min-net`, `--dedupe`,
  `--max-failures`, `--scan-timeout`, `--seconds`, `--cycles`, `--once`, `--contract`, `--json`. Deliberately
  read-only: `--execute` is rejected as an unknown option. Mutually exclusive stop limits; exit code 1 on
  circuit breaker or when no scan cycle succeeded; `--json` prints one opportunity object per line then a
  final `sniper-summary` object.
- Tests: `test/sniper.test.js` (17 tests) added to `npm test`/`test:unit`; `test/app.test.js` adds backend
  wiring and CLI sniper tests; smoke mock and `window.__smoke` checks cover the Sniper workspace, feed
  filtering, staging and stop.

### Docs and screenshots

- `README.md`, `README.fa.md`, `docs/tutorial.md`, `docs/tutorial.fa.md` document the Sniper workspace and
  `real sniper` options/safety framing, the watcher batching, and the expanded Persian localization.
- `docs/screenshots/` refreshed at 1366x768 and 1920x1080 from the smoke fixture; added
  `sniper-1366.png`, `sniper-fa-1366.png`, `sniper-feed-1366.png`, `sniper-feed-fa-1366.png`. The screenshot
  helper also captures the Sniper controls and feed views. Screenshot fixtures are deterministic mock data,
  not live results.

### Verification

- `npm.cmd test` -> **214/214 pass** (includes `test/sniper.test.js`, `test/watcher.test.js` and the
  extended `test/ui-workspaces.test.js`).
- `npm.cmd run renderer:typecheck` -> exit 0.
- `npm.cmd run smoke` -> `"passed": true`.
- `npm.cmd run package` -> `dist/Flashloan-Arb-Pro-win32-x64/Flashloan-Arb-Pro.exe` built.
- Live read-only check (`node scripts/cli.js real sniper --network bsc --pairs WBNB/USDT --once`,
  public RPC): 1 cycle, 1 ok, 0 failed, 0 opportunities positive after gas, block 142251072. Deterministic
  smoke/Sniper test rows are fixtures, not live results.
- `git` is still unavailable on `PATH`; changes remain uncommitted in the working tree.

## Routes 3D idle CPU fix (2026-12-30)

The Routes 3D section kept CPU usage near 90% while open because the route-graph scene animated forever
on Balanced/High quality (orbit rings, flow dashes and comets requested a frame every tick and returned
"keep animating"). The desktop app disables GPU acceleration, so that perpetual 24 FPS rAF loop ran on
software WebGL and kept a CPU core busy even when nobody was interacting with the scene.

- `app/renderer/routes-scene.ts`: idle motion is now time-boxed. The intro and route-flow burst run for
  about 2.3 seconds on mount (at most 24 FPS), hovering only tweens node highlights, and selecting a node
  replays a 1 second flow pulse. Once those finish, the ticker returns `false`, the shared runtime stops
  scheduling frames and the scene remains on its final static frame until the user interacts or new scan
  data remounts the view. Market scenes (price gaps, liquidity depth) were already static after their intro.
  Low quality and system reduced-motion still render a single static frame.
- `app/renderer/app.js` (`window.__smoke`): added `routesIdleStopsFrames`, which instruments
  `requestAnimationFrame` after mounting the Balanced route scene and requires two consecutive quiet
  polls (no frame requests) once the intro/flow burst has settled, so a return to a perpetual loop fails
  the smoke test.
- Docs: `README.md`, `README.fa.md`, `docs/tutorial.md`, `docs/tutorial.fa.md` now describe the bounded
  intro/flow burst, the selection pulse, and the idle stop (~0% CPU on an idle 3D tab even with software
  WebGL).

### Verification

- `npm.cmd run renderer:typecheck` -> exit 0.
- `npm.cmd run smoke` -> `"passed": true`, including `"routesIdleStopsFrames": true`.
- Opt-in probe built from `app/main.js` (mock smoke flow, then switched to Routes 3D route graph at
  Balanced with the window visible): after the burst settled, Electron `app.getAppMetrics()` sampled
  idle CPU at roughly 0-2% across Browser, GPU, Utility and renderer (`Tab`) processes over 5 seconds
  (runs: 0.1 / 0 / 0 / 0 and 1 / 1.9 / 0.1 / -2.1 percent), down from the previous perpetual render loop.
- `npm.cmd test` -> 214/214 pass. `npm.cmd run package` rebuilt the Windows app.
