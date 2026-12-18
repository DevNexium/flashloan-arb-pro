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
