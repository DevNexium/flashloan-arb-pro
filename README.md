# flashloan-arb

**English** | [فارسی](README.fa.md)

flashloan-arb is a tool for exploring and testing flash-loan arbitrage mechanics funded by Aave V3 or Balancer V2 flash loans on Uniswap V2/V3-style DEXs. It is an educational and experimentation project, not a production trading system, and it does not promise or guarantee profitable trades.

It keeps four workflows clearly separate:

1. **Windows desktop app — Sepolia Testnet Console:** a GUI for Ethereum Sepolia (chain 11155111) that reads real testnet data and takes real on-chain actions (deploy, faucet, wrap, flash-loan arbitrage) signed by **your own MetaMask**. See [Desktop app](#desktop-app-testnet-console).
2. **CLI simulator (`simulate`):** local "not real" paper trading against a simulated two-pool market. No wallet, no RPC, no transactions.
3. **Read-only multi-chain scanner:** the desktop app's **Live scan** workspace and CLI `real scan` read live DEX reserves and flash-loan liquidity on Aave V3 and Balancer V2 on Ethereum / BNB Smart Chain / Polygon / Arbitrum, optimise the trade across providers and show profit/loss estimates without signing or broadcasting anything.
4. **Explicitly guarded real-network execution:** CLI `real run` and `deploy` are dry-run by default, simulate/check before sending, and can broadcast a real transaction only when you explicitly opt in. Mainnet broadcasting is never available from the desktop app.

All modes share the same integer (BigInt) AMM maths, so what the simulator shows is what the contract is modelled to do.

> **Read the [Safety and limitations](#safety-and-limitations) section before using real mode.** The contract is unaudited, real arbitrage is competitive, and you can lose money on gas. Test with tiny amounts first - and try the free Sepolia testnet in the desktop app before touching mainnet.

## Download (Windows desktop app)

Grab the latest packaged build from **[GitHub Releases](https://github.com/johnathan8608/flashloan-arb/releases/latest)**: download `FlashLoanArb-<version>-win32-x64.zip`, extract the whole folder, and run `FlashLoanArb.exe` (no Node.js needed). The executable is not code-signed, so Windows SmartScreen may warn you the first time - choose **More info -> Run anyway**. See [Desktop app](#desktop-app-testnet-console) for the Testnet and Live scan walkthrough.

## Support

If you find this project useful, you can optionally support its development using one of the addresses below. Send only the listed asset on the specified network. Crypto transfers are generally irreversible, so check the asset and network carefully before sending.

- **ETH — Ethereum mainnet:** `0xb64A303b380C48988308ceD358CB0358971Fc34D`
- **SOL — Solana:** `2AUxNLnszk46FBbf7hGaaJSKW9U1Aosb7MDotTHno89D`
- **BNB — BNB Smart Chain (BSC):** `0xb64A303b380C48988308ceD358CB0358971Fc34D`
- **USDC — Solana (SPL):** `2AUxNLnszk46FBbf7hGaaJSKW9U1Aosb7MDotTHno89D`

Support is optional. These addresses are for receiving support only; they are not an investment offer and no returns are promised.

---

## How the strategy works

1. Flash-borrow an asset from the cheapest configured provider for that asset and size: **Aave V3** (`flashLoanSimple`, live 0.05% premium) or **Balancer V2** (canonical Vault `flashLoan`, live ProtocolFeesCollector fee, 18-decimal fixed point and Vault-capped at 1% - currently 0% on the supported chains). The scanner compares both providers on expected net profit using each provider's live liquidity cap and exact fee rounding; Aave V3 is used alone with a warning if the Balancer fee cannot be read.
2. Swap the borrowed asset to the other token on **DEX A** (Uniswap V2 style router or Uniswap V3 `SwapRouter02` `exactInputSingle` with an explicit fee tier; PancakeSwap V3 uses its own SwapRouter02-compatible router on BSC).
3. Swap only the proceeds received in step 2 back to the borrowed asset on **DEX B** (any pre-existing intermediate-token balance in the contract is left untouched).
4. Repay the selected provider's flash loan + premium/fee (Aave pulls `amount + premium` via allowance after the callback; Balancer is repaid directly inside `receiveFlashLoan`). The contract requires the remaining profit to be at least `minProfit`; otherwise the whole transaction reverts and only gas is spent.
5. Profit is forwarded to the owner wallet as the borrowed token in the same transaction (the `ArbExecuted` event records it; the desktop app reads realised profit from that event). Any pre-existing contract balance is untouched and recoverable by the owner with `sweep`/`sweepNative`.

The tool supports any pair of configured tokens where at least two enabled venues (V2 or V3, including different V3 fee tiers of the same venue) have a pool. Both borrow directions (borrow base token vs. borrow quote token) are optimised, because fee-on-input and price impact make the better direction depend on the trade. V2-only routes use the exact integer `getAmountOut` optimiser; routes containing a V3 leg use `QuoterV2.quoteExactInputSingle` via `eth_call` and only swap through the deployed contract's whitelisted routers. `real scan` and `real run` (when `--asset` is not given) check both directions automatically; use `--asset` to pin one.

---

## Requirements and setup

- Node.js >= 20 (developed and tested on Node 24.19), npm.
- Windows, macOS or Linux.

```powershell
npm.cmd install          # use npm.cmd on Windows if PowerShell blocks npm.ps1
npm.cmd run compile      # compiles contracts/FlashLoanArbitrage.sol -> artifacts/
node scripts/cli.js help
npm.cmd run app          # launch the desktop Testnet console from source
npm.cmd run package      # build the standalone Windows app -> dist\FlashLoanArb-win32-x64\FlashLoanArb.exe
```

On Windows PowerShell, if `npm` is blocked by the execution policy, use `npm.cmd` (or `node scripts/cli.js ...` directly, which needs no npm). The commands below are written with `node scripts/cli.js`; equivalent npm scripts are in `package.json` (`simulate`, `scan`, `test`, `compile`).

---

## CLI simulator ("not real")

Simulates two or more constant-product pools, Aave's 0.05% flash premium, DEX fees, and gas in native currency. State is persisted in `state/paper-<chain>.json`, so subsequent runs resume from the simulated account and the post-trade pool reserves. This is a local teaching/demo tool only - it is separate from the desktop app, which no longer has a paper mode.

```powershell
node scripts/cli.js simulate                              # 1 round, Ethereum WETH/USDC scenario
node scripts/cli.js simulate --network bsc --rounds 5 --random --seed 7
node scripts/cli.js simulate --network polygon --reset
node scripts/cli.js simulate --json
```

| Option | Meaning |
| --- | --- |
| `--network <name>` | `ethereum` (default), `bsc`, `polygon`, `arbitrum` |
| `--rounds <n>` | Number of rounds in this session (default 1, max 10000) |
| `--random` | Before each round apply a random price shock of up to `--shock-bps` to one pool |
| `--shock-bps <n>` | Max shock size in basis points (default 200 = +/-2%) |
| `--seed <n>` | Seed for `--random`; same seed -> identical sequence |
| `--reset` | Reset the simulated account and pools |
| `--state-dir <dir>` | Where to store simulator state (default `./state`) |
| `--scenario <file>` | Custom scenario JSON (see below) |
| `--json` | Machine-readable output |

On the first round the built-in scenario has a deliberate price gap so a trade executes and you can see the whole flow. After the trade the simulated pools converge, so later rounds trade only when a `--random` shock is large enough to beat fees + premium + gas.

### Custom scenario file

Top-level keys override the built-in scenario for the chosen network; `pools` replaces the pool list. Reserves are human-readable token amounts.

```json
{
  "name": "my-scenario",
  "tokenX": "WETH",
  "tokenY": "USDC",
  "priceXUsd": 3000,
  "priceYUsd": 1,
  "nativeUsd": 3000,
  "gasPriceGwei": 2,
  "gasUnits": 450000,
  "premiumBps": 5,
  "maxFlash": "200",
  "paperNative": "10",
  "pools": [
    { "name": "Uniswap V2", "feeBps": 30, "reserveX": "1000", "reserveY": "3000000" },
    { "name": "SushiSwap",  "feeBps": 30, "reserveX": "1200", "reserveY": "3780000" }
  ]
}
```

`tokenX` / `tokenY` must be configured on the selected network. `feeBps` is an integer `0..9999`. A scenario with aligned pools produces no trades; a scenario whose gap cannot cover premium + gas shows the opportunity but skips the trade.

---

## CLI real network (mainnets)

### 1. Read-only scan (no key, nothing sent)

```powershell
node scripts/cli.js real scan
node scripts/cli.js real scan --network bsc --pairs WBNB/USDT,WBNB/USDC
node scripts/cli.js real scan --network polygon --pairs WPOL/USDC --json
node scripts/cli.js real scan --network ethereum --asset USDC   # pin the borrowed token
```

For every pair it reads reserves directly from each DEX's factory/pair (`getReserves`, or V3 pool state via QuoterV2 for quotes), reads flash-loan capacity and live fees for **Aave V3** (aToken balance, `FLASHLOAN_PREMIUM_TOTAL`) and **Balancer V2** (Vault token balance, `getProtocolFeesCollector().getFlashLoanFeePercentage()`), and reads the RPC gas price. It optimises size and route separately for each provider and borrow direction, picks the candidate with the highest expected profit converted to quote-token units, then prints the pools, the spot gap, the best route, the chosen provider and fee, profit before/after estimated gas, and the other candidates. Nothing is ever signed. If the Balancer fee read fails, Balancer is disabled for that scan with a warning (never assumed to be zero).

Each scan and route-discovery pass captures one block and pins contract `eth_call` reads to that block, so reserve, liquidity, oracle and quote data describe a single snapshot. Before `real run` simulates a ready route against the contract, it returns to current chain state. V3 quote work is issued with a maximum of eight concurrent requests and a per-scan cache capped at 8,192 entries; cache eviction only causes a quote to be fetched again. The async V3 optimizer evaluates independent sample points together while preserving the same sample/refinement grid. Its result remains a sampled estimate because V3 price impact is quoted by the deployed pool state.

`npm run benchmark:scan` runs the deterministic CPU-side V2 route optimizer benchmark at 8, 16, 24 and 40 synthetic pools (or pass pool counts as arguments). It reports route evaluations, median duration/CPU time and process memory. This isolates optimizer cost; it does not measure live RPC behavior, Electron process memory, or renderer responsiveness.

### 2. Dry run for one pair (no key, nothing sent)

```powershell
node scripts/cli.js real run --network ethereum --pair WETH/USDC
node scripts/cli.js real run --pair WETH/USDC --first shibaswap --second uniswap-v2 --amount 0.5
node scripts/cli.js real run --network ethereum --pair WETH/USDC --asset USDC
```

Without `--first/--second` the best route (and, unless `--asset`/`--amount` pins it, the best borrow direction) is chosen automatically. If `CONTRACT_ADDRESS` is set, the script also simulates the exact contract call with `eth_call` and shows what the contract would actually realise; otherwise it shows the local AMM estimate and says so.

### 3. Deploy the contract (dry run first)

```powershell
node scripts/cli.js deploy --network ethereum            # dry run: checks Aave provider/pool, prints gas estimate
node scripts/cli.js deploy --network ethereum --execute  # real deployment
```

Deployment uses the configured Aave V3 `PoolAddressesProvider` and the enabled venue routers (V2 + V3) as constructor arguments: `(poolAddressesProvider, initialRouters)`. The deployer wallet becomes the immutable owner and the constructor whitelists every router (the owner can later change the whitelist with `setRouterAllowed(router, allowed)`). For `--execute`, `PRIVATE_KEY` and `CONFIRM_REAL=yes` must be set. The script verifies that `provider.getPool()` matches the configured Aave Pool and that every router has code before sending.

### 4. Real execution

```powershell
node scripts/cli.js real run --network ethereum --pair WETH/USDC --execute
```

`--execute` is refused unless **all** of the following hold:

1. `CONFIRM_REAL=yes` in the environment / `.env`.
2. `PRIVATE_KEY` is set and the wallet is the contract owner (owner-only).
3. `CONTRACT_ADDRESS` (or `--contract`) points to deployed code on the selected chain.
4. The local estimate is profitable after estimated gas, and the on-chain `eth_call` preflight of `executeArbitrage` succeeds and returns a profit covering the gas estimate.
5. The wallet holds enough native currency for the gas budget.
6. For a borrowed asset that is not the wrapped native token, `--min-profit` is required (gas cannot be auto-converted into that token).

If the preflight reverts, the revert reason (decoded from the contract's custom errors, e.g. `NotProfitable(profit, minProfit)`) is printed and nothing is sent.

#### Real options

| Option | Applies to | Meaning |
| --- | --- | --- |
| `--network <name>` | scan, run, deploy | `ethereum` (default), `bsc`, `polygon`, `arbitrum` (env `CHAIN`). `sepolia` is also configured and works for read-only scans / dry runs. |
| `--rpc <url>` | scan, run | RPC override (env `RPC_URL`, `RPC_URL_<CHAIN>`, else public default) |
| `--asset <symbol>` | scan, run | Pin the flash-borrowed token (default: optimise both directions) |
| `--max-amount <n>` | scan, run | Cap the flash loan size in human units of the borrowed asset |
| `--json` | scan, run | Machine-readable output |
| `--pairs a/b,c/d` | scan | Pairs to scan (default: all configured pairs) |
| `--pair BASE/QUOTE` | run | Single pair to trade (default: first configured pair) |
| `--first <dex>` / `--second <dex>` | run | Force swap 1 (borrowed -> other) / swap 2 (other -> borrowed) DEXes; pass both or neither |
| `--amount <n>` | run | Fixed borrow size (default: optimiser's best size) |
| `--min-profit <n>` | run | On-chain profit floor enforced by the contract, in borrowed asset units. Default for `--execute`: estimated gas cost (wrapped-native asset only) |
| `--deadline <seconds>` | run | Swap deadline from the latest block time (default 180) |
| `--contract <addr>` | run | Contract address override (default: `CONTRACT_ADDRESS`) |
| `--execute` | run, deploy | Actually sign and broadcast |

### Environment variables (`.env`)

Copy `.env.example` to `.env`. Never commit `.env`, never share `PRIVATE_KEY`, and use a dedicated wallet with only the gas money it needs. The desktop app never reads `PRIVATE_KEY`; only the CLI `deploy --execute` / `real run --execute` paths do.

---

## Desktop app (Testnet console)

A Windows desktop app (Electron) with two workspaces: **Testnet** (default) and **Live scan**.

- **Double-click ready build:** `dist\FlashLoanArb-win32-x64\FlashLoanArb.exe` (portable folder, no Node.js needed - keep the whole `FlashLoanArb-win32-x64` folder together if you copy it elsewhere).
- **Run from source:** `npm.cmd run app`
- **Rebuild the executable:** `npm.cmd run package` (outputs `dist\FlashLoanArb-win32-x64\FlashLoanArb.exe`)

### Workspace 1 - Testnet (Sepolia, real transactions via MetaMask)

Sepolia is a real Ethereum testnet: pool reserves, balances, receipts and events are read live from chain 11155111, and every action is a real on-chain transaction. Test ETH and tokens have **no real value**; the UI never shows USD figures for testnet.

**How signing works - the wallet bridge.** Electron cannot talk to a browser extension directly. When you press **Connect MetaMask**, the app opens a small local bridge page in your normal desktop browser (Chrome, Edge, Brave, Firefox) at `http://127.0.0.1:<port>/#token=<one-time token>`. Keep that tab open while you use the app:

- the page discovers the injected wallet (EIP-6963, preferring MetaMask) and long-polls the desktop app over loopback for requests;
- each request (connect accounts, switch chain, `eth_sendTransaction`) is forwarded to MetaMask and you approve it in the extension;
- the token is a random per-session secret carried in the URL fragment, required in an `x-bridge-token` header on every API call; the bridge sends no CORS headers and binds to `127.0.0.1` only, so other tabs and sites cannot drive it;
- the app never sees or stores your private key or seed phrase.

What the Testnet workspace does:

| Area | What it does |
| --- | --- |
| **Wallet header** | Connect MetaMask, switch it to Sepolia (adds the chain via `wallet_addEthereumChain` if MetaMask does not know it), forget the local connection, or reopen the bridge tab. Chain status is checked on the live bridge. |
| **P&L dashboard** | **Realised P&L** in the borrowed token from confirmed `ArbExecuted` events only (never an estimate, never a fake `0.00` before the first confirmed trade), confirmed/reverted/pending trade counts, **gas spent** in test ETH (`gasUsed x effectiveGasPrice` from receipts), wallet ETH balance, and a cumulative realised-P&L chart. |
| **Balances & testnet faucet** | Live balances for ETH and every configured Sepolia token. Mint test USDC / USDT / DAI / WBTC / LINK / AAVE from the Aave testnet faucet with one MetaMask transaction (`mint(token, to, amount)`), or **wrap** up to 1 test ETH per transaction into WETH (`WETH.deposit()`). WETH is not mintable - wrap ETH instead. Links to Sepolia ETH faucets appear when your wallet has no gas. |
| **Contract** | **Deploy contract** sends a contract-creation transaction with the Aave `PoolAddressesProvider` constructor argument, after checking `provider.getPool()` matches the configured Sepolia Pool. The deployment is verified on-chain (code exists, `owner()`, `POOL()`), the owner must be your connected account, and only then is the address saved. |
| **Arbitrage ticket** | Pick a pair (WETH/USDC, USDC/USDT, USDC/DAI, USDT/LINK, DAI/AAVE), a borrow asset limited to that pair's tokens, optional borrow amount / max borrow, and a required positive min profit. **Preview route** re-reads live Uniswap V2 and SushiSwap reserves and simulates `executeArbitrage` with `eth_call` against your deployed contract. **Execute via MetaMask** is enabled only when the preview succeeded with positive simulated and expected profit and a positive min-profit guard, the wallet is connected on Sepolia, the contract is deployed and owned by the wallet, and the form inputs still match the preview - editing any field disables Execute until you preview again. Before sending, the backend re-checks the contract, owner, simulation, min-profit guard and wallet ETH balance. |
| **On-chain activity** | Every transaction the app asked MetaMask to sign (deploy, faucet, wrap, execute) with block, status (Confirmed / Pending / Reverted / Verification failed / Not sent), realised P&L, gas fee and an Etherscan Sepolia link. Pending entries are reconciled from their receipts on refresh/auto-refresh; a mined deployment whose on-chain code/owner/pool verification fails is recorded as failed and its contract address is not saved. |

Testnet backend guarantees (`app/backend.js`):

- `executeTestnetArbitrage` refuses to send when the contract is missing or has no code, the owner differs from the wallet, the minimum profit is missing/zero (a positive guard is required), the `eth_call` simulation reverted or did not run, the route is not profitable at the current block, or the wallet cannot cover the estimated gas. A rejected MetaMask prompt is recorded as "Not sent" with no tx hash.
- Realised P&L is derived only from the confirmed `ArbExecuted` event of the receipt; a successful transaction without the event counts as zero realised profit (never the estimate). Pending and reverted transactions never add profit; reverted trades still count their gas.
- `app/main.js` re-checks the bridge chain id (`11155111`) immediately before every wallet action.

### Workspace 2 - Live scan (read-only, mainnets & L2s)

- **Live scan** of selected pairs on Ethereum / BNB Smart Chain / Polygon / Arbitrum, both borrow directions: flash-loan provider chosen (Aave V3 or Balancer V2), provider liquidity, pool gap, provider fee/premium, profit before gas, net after gas (only when the borrowed token is wrapped native, so gas is actually netted) and a status badge. **Profitable after gas** is used only when gas was netted (wrapped-native borrow) and the result stays positive after it; positive results for any other borrowed token are labelled **Profit before gas** (amber) because gas is paid separately in the native coin and is not deducted; remaining badges are **Loss before gas**, **Loss after gas** and **No edge**. The borrow-asset filter only offers tokens that belong to the selected pairs; choose **Dry run** on a row to carry the pair into the next card.
- **Dry run** optimises one pair and, when `CONTRACT_ADDRESS` is configured, simulates the actual contract call with `eth_call`.

### Safety of the desktop app

- Testnet mode **only** targets Sepolia (chain 11155111). It signs exclusively through your MetaMask via the local wallet bridge; the UI process never reads `PRIVATE_KEY`.
- Live scan mode is **read-only**: the app never signs and never broadcasts on mainnet networks. Guarded real mainnet execution stays in the CLI (`real run --execute`).
- The renderer window is sandboxed (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`) with a strict CSP (`default-src 'self'; connect-src 'none'`), builds all dynamic DOM with `textContent`, and opens external links only through the main process after an `https:` check.
- Inline scripts are not allowed; `app/preload.js` exposes a narrow IPC API (`window.api`) for the renderer.

### Where things are stored and configured

- **Testnet state:** `testnet-sepolia.json` (saved contract address, deployed owner/pool, and the transaction history used to render P&L and reconcile pending receipts). In the packaged app it lives in `%APPDATA%\flashloan-arb\state\` (press **Open state folder** in the app to see it); when run from source it uses the project's `state\` folder. Delete the file (or just the contract entry) to start fresh on another deployment.
- **Wallet bridge:** starts on demand at `127.0.0.1` with a random port and one-time token; the browser tab for it can be reopened with **Bridge tab**. It closes when the app exits.
- **`.env`:** the app loads it from the project folder (from source), or from the folder containing `FlashLoanArb.exe` or `%APPDATA%\flashloan-arb\.env` (packaged). Use it for RPC overrides (`RPC_URL`, `RPC_URL_<CHAIN>`, e.g. `RPC_URL_SEPOLIA`) and `CONTRACT_ADDRESS` (enables the `eth_call` contract simulation in Live scan dry runs). Leave `PRIVATE_KEY` and `CONFIRM_REAL` out of the packaged app's `.env` - the app never needs them.
- **RPC Settings:** the desktop app can test and save one or more custom endpoints per configured chain. Values are stored in `state/rpc-settings.json` (or the packaged app's user-data state folder), outside tracked source files. The UI masks endpoint paths, which may contain provider API keys. Do not share this file or screenshots of URL entry fields.
- **Scan timeout:** `SCAN_TIMEOUT_MS` configures the default per-pair timeout in milliseconds (default `120000`, valid range 1,000–600,000). Desktop users can set it in the Live scan panel.
- **`FLASHLOAN_ARB_STATE_DIR`:** optional environment variable to use a different state folder.

### End-to-end smoke test (hidden Electron window)

```powershell
npm.cmd run smoke
```

One-pair Ethereum scan with a custom RPC (PowerShell):

```powershell
$env:RPC_URL_ETHEREUM = 'https://your-provider.example/v2/your-api-key'
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC --scan-timeout 120000
Remove-Item Env:\RPC_URL_ETHEREUM
```

This scan is read-only and does not sign or send transactions. RPC URLs can contain API credentials; do not paste them into logs, screenshots, or shared state files.

`npm run smoke` drives the real UI in a hidden window using throwaway state/profile folders. With `FLASHLOAN_ARB_SMOKE_MOCK=1` (set by `scripts/smoke-app.js`) only the wallet bridge and Sepolia transactions are swapped for an in-memory mock (`scripts/smoke-mock.js`): it checks the empty onboarding state, connects a mock MetaMask, mints faucet tokens, wraps ETH, deploys the contract, previews a simulated route, verifies Execute is disabled after editing a field and re-enabled after a fresh preview, executes the arbitrage, and checks the realised P&L hero, chart, history rows, borrow-asset filters and layout. It then switches to the Live scan workspace, scans and dry-runs on a **real public RPC**, and checks the result card renders. No real wallet or testnet funds are needed. Set `FLASHLOAN_ARB_SHOTS_DIR=<folder>` to also save PNG screenshots of the main screens.

The packaged `FlashLoanArb.exe` does not ship `scripts/smoke-mock.js`; running the packaged app normally uses the real wallet bridge and real Sepolia chain.

---

## Contract safety model (`contracts/FlashLoanArbitrage.sol`)

- **Owner-only** `executeArbitrage`, `executeArbitrageAdvanced`, `executeArbitrageBalancer`, `executeArbitrageAdvancedBalancer`, `setRouterAllowed`, `sweep`, `sweepNative`; the Aave callback `executeOperation` is callable only by the Aave Pool and the Balancer callback `receiveFlashLoan` only by the canonical Balancer Vault `0xBA12222222228d8Ba445958a75a0704d566BF2C8`.
- **Callback authentication and in-flight guard**: `executeOperation` requires `msg.sender == POOL`, `initiator == address(this)`, an owner-initiated call in flight, and a callback `(asset, amount, params)` hash matching the parameters encoded by that call. `receiveFlashLoan` requires `msg.sender == BALANCER_VAULT`, an owner-initiated call in flight, single-token arrays, the same `(asset, amount, userData)` hash guard, a non-zero asset/amount, and a Vault-supplied fee matching the fee recomputed from `BALANCER_VAULT.getProtocolFeesCollector().getFlashLoanFeePercentage()` with Balancer `FixedPoint.mulUp` rounding (collector code and a 1% fee cap are also checked). Reentrancy, mismatched/tampered callbacks and fees revert (`NotInitiator`, `NotInFlight`, `BadParams`, `FeeMismatch`, `Reentrancy`).
- **Router whitelist**: both entry points only swap through routers the owner whitelisted with `setRouterAllowed` (deployment whitelists the configured routers; zero addresses/EOAs and unlisted routers revert with `RouterNotAllowed`). V3 legs validate the fee tier (non-zero, below 1,000,000, whole-bps) and use SwapRouter02's 7-field `exactInputSingle`; V2 legs reject a non-zero fee field.
- **Non-reentrant** entry point and callback.
- **Atomic `minProfit` floor and pre-existing balance protection**: profit is measured against the contract's balance before the flash loan started, so pre-existing tokens inside the contract can never be counted or taken as profit. Leg 2 swaps only the intermediate tokens actually delivered by leg 1 (`midAfter - midBefore` in legacy; balance delta in advanced), so any pre-existing intermediate-token balance is left untouched; zero output, missing/insufficient output and unexpected balance reductions revert with `BadParams` / `InsufficientOutput`. If `profit < minProfit`, the transaction reverts with `NotProfitable(profit, minProfit)`.
- **Slippage floor**: advanced legs carry `amountOutMin` (the scanner uses a 50 bps buffer below the quote) enforced by the router call and re-checked on the contract's balance delta.
- **Profit is forwarded to the owner** as the borrowed token in the same transaction and is reported via the `ArbExecuted(asset, amount, premium, profit)` event. Pre-existing contract balances are untouched and recoverable by the owner only, with `sweep(token)` / `sweepNative()`.
- **USDT-style safe approvals**: approvals are reset to zero before being set, and tokens whose `approve`/`transfer`/`transferFrom` return no data are supported.
- **Strict parameter checks** (`BadParams`): non-zero routers/tokens, valid swap direction (leg 1 starts with the borrowed asset, leg 2 starts with leg 1's output and ends with the borrowed asset), deadline not expired, non-zero amount. The legacy entry point additionally requires two different V2 routers and a valid 2+-token path whose first/last tokens match the borrowed asset and shared intermediate.
- **Profit forwarding and balances at rest**: the contract holds borrowed funds only transiently during the flash loan. Realised trading profit (balance after repayment minus the pre-loan balance) is forwarded to the owner in the borrowed token in the same transaction and reported via `ArbExecuted`. Pre-existing token/native balances are never counted as profit, remain in the contract, and can be recovered only by the owner with `sweep` / `sweepNative`. A failed trade reverts completely, costing only gas.

Compiled with solc 0.8.30, optimizer on, `evmVersion: paris` (works on all configured chains, including Sepolia). Runtime bytecode is about 13.5 KB (limit 24 KB).

---

## Networks and configured DEXes

All addresses were checked against live chain state (router `factory()`, `factory.getPair()`, Aave `provider.getPool()`, Balancer Vault `getProtocolFeesCollector()` / collector `vault()` and live flash fee, token symbols/decimals).

**Balancer V2 deployment (identical on all five configured networks, verified on fork):** canonical Vault `0xBA12222222228d8Ba445958a75a0704d566BF2C8`, ProtocolFeesCollector `0xce88686553686DA562CE7Cea497CE749DA109f9F`. The Vault holds token balances (its flash-loan capacity) for each configured asset; BSC BUSD and BTCB had zero Vault balance when verified, so the scanner simply limits Balancer to zero capacity for those assets and still evaluates Aave V3.

| Chain | Aave V3 Pool | Pairs | DEXes (fee) |
| --- | --- | --- | --- |
| Ethereum (1) | `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2` | WETH/USDC, WETH/USDT, WETH/DAI, WETH/WBTC | Uniswap V2 (0.30%), SushiSwap (0.30%), ShibaSwap (0.30%) |
| BNB Smart Chain (56) | `0x6807dc923806fE8Fd134338EABCA509979a7e0cB` | WBNB/USDT, WBNB/USDC, WBNB/BTCB, WBNB/ETH | PancakeSwap V2 (0.25%), Biswap (0.10%), BakerySwap (0.30%) |
| Polygon PoS (137) | `0x794a61358D6845594F94dc1DB02A252b5b4814aD` | WPOL/USDC, WPOL/USDT, WPOL/WETH, WPOL/WBTC | QuickSwap (0.30%), SushiSwap (0.30%) |
| Arbitrum One (42161) | `0x794a61358D6845594F94dc1DB02A252b5b4814aD` | WETH/USDC, WETH/USDT, WETH/WBTC, WETH/DAI | SushiSwap (0.30%), Camelot (0.30%) |
| Sepolia testnet (11155111) - desktop Testnet mode | `0x6Ae43d3271ff6888e7Fc43Fd7321a503ff738951` | WETH/USDC, USDC/USDT, USDC/DAI, USDT/LINK, DAI/AAVE | Uniswap V2 (0.30%), SushiSwap (0.30%) |

Sepolia details (in `src/config.js`):

- Aave `PoolAddressesProvider` `0x012bAC54348C0E635dCAc9D5FB99f06F24136C9A`, Aave faucet `0xC959483DBa39aa9E78757139af0e9a2EDEb3f42D` (the app calls `mint(token, to, amount)`; faucet limits: USDC/USDT/DAI `1000`, WBTC `0.5`, LINK `100`, AAVE `10`), WETH `0xC558DBdd856501FCd9aaF1E62eae57A9F0629a3c` (Aave test WETH, wrapped from test ETH, cap 1 ETH per wrap transaction).
- Structurally, every Sepolia pair has both a Uniswap V2 and a SushiSwap pool with non-zero reserves.
- Test ETH faucets linked in the app: Alchemy Sepolia faucet, Google Cloud Web3 faucet, Aave testnet faucet.

Addresses, tokens, pairs and DEXes live in `src/config.js`. Default RPCs are public endpoints (rate-limited, not for production latency). Set `RPC_URL` or `RPC_URL_<CHAIN>` to one or more comma-separated endpoints; each endpoint is checked against the expected chain id and the lowest-latency healthy endpoint is preferred. Transient timeouts and HTTP 429 responses are retried with backoff before failover.

Live scans default to a **120-second timeout per pair**. Set `SCAN_TIMEOUT_MS` (1,000–600,000 ms) or pass `--scan-timeout <ms>` in the CLI. The desktop Live scan has a per-pair timeout field, completed/total progress and Cancel control. Pair failures remain visible as incomplete rows with RPC-call and elapsed-time diagnostics; they are never presented as “No edge.” Reads use Multicall3 when available and fall back to individual RPC calls if batching fails.

---

## Safety and limitations

- **Unaudited software.** Review the contract and scripts yourself before putting real money at risk. Start with small `--max-amount` values and a dedicated wallet. Use the free Sepolia testnet desktop mode first.
- **Testnet tokens have no value.** Sepolia is for exercising the real flow (faucet, wrap, deploy, simulated preview, MetaMask confirmation, on-chain receipts and P&L from events) without risking money. Testnet conditions (liquidity, price gaps, gas) differ from mainnet; a profitable Sepolia trade proves the mechanics, not mainnet profitability.
- **MetaMask / wallet bridge.** The bridge tab is a local web page that can ask your MetaMask to sign the specific transactions you trigger in the app while the tab is open. Treat the bridge tab like the app itself: only use it with the genuine local app, close it when done, and check every MetaMask prompt (chain, contract address, data, value) before approving. The app never asks for your seed phrase or private key.
- **Real arbitrage is hard.** Major pools on these chains are kept aligned by professional bots. Scans usually find no executable opportunity after fees, premium and gas, and when a gap appears it may be gone by the time your transaction lands.
- **Realistic expectations and go-live gate.** Competition, latency, RPC/server costs, builder bids, failed transactions and gas can erase a gross spread. A periodic scan is not evidence of an executable opportunity. Before a future live bot mode is considered, require at least two weeks of positive paper net P&L and a backtest that agrees after gas, bids and infrastructure assumptions. Neither that backtester nor the live paper accounting is implemented yet.
- **MEV / frontrunning.** Public transactions can be seen and outbid or sandwiched. Profit estimates are before MEV, slippage from other trades, and gas price spikes. The `minProfit` floor makes the trade revert rather than lose principal on-chain, but gas spent on reverted or outbid transactions is lost.
- **Scope.** Two-pool, two-swap atomic arbitrage on configured V2 routers and Uniswap V3-style concentrated-liquidity pools (SwapRouter02 `exactInputSingle` per configured fee tier, quoted via QuoterV2) for the configured tokens, funded by Aave V3 or the canonical Balancer V2 Vault. Balancer V2 Gauge/relayer/multihop flash loans are not used; only the Vault's single-token `flashLoan` path is supported. V3 legs do not model tick crossing/tick liquidity distribution beyond what QuoterV2 returns; a very large trade can revert or fall outside the 50 bps slippage floor. Multi-hop paths, Curve, and cross-chain flows are not supported. When a pool's USD depth cannot be read from the Aave oracle the liquidity filter is skipped with a warning rather than applied silently.
- **Fee assumptions.** DEX fees are configured per DEX in `src/config.js` (e.g. 0.25% for PancakeSwap V2, 0.10% for Biswap). Aave's premium is read live for the scan (`FLASHLOAN_PREMIUM_TOTAL`), with 0.05% as the config default. Balancer's flash-loan fee is read live from its `ProtocolFeesCollector` (18-decimal fixed point; rounded up per wei like the Vault's `FixedPoint.mulUp`) and must be at most 1%; the optimizer uses that exact amount-dependent fee, including on `eth_call` simulation. If the Balancer fee cannot be read, Balancer is skipped for that scan/run with a warning instead of assuming a zero fee.
  - **Flash-loan capacity.** Aave capacity is the aToken's balance of the borrowed asset; Balancer capacity is the canonical Vault's ERC20 balance of the asset. The optimizer caps the trade size per provider and never plans a loan larger than that provider's live balance.
- **Gas estimate.** `real scan` assumes 450,000 gas and `real run` assumes 500,000 gas for profitability checks. Actual usage is lower, but the estimate is kept conservative.
- **RPC trust.** The tool trusts the RPC endpoint for reserves and state. A lagging or malicious RPC can show false opportunities; the on-chain `minProfit` check and `eth_call` simulation are the final guards.
- **Non-native profit assets.** When borrowing a non-wrapped-native token (e.g. USDC), gas is paid in the chain's native token and is not automatically deducted; CLI `real run --execute` requires `--min-profit`, and the testnet ticket requires entering a positive minimum-profit floor greater than 0 before previewing/executing. The contract forwards realised profit to the owner wallet in the borrowed token and P&L displays profit in that token and gas in native ETH separately.
- **Private key handling.** `PRIVATE_KEY` is read from `.env`/environment only by the CLI scripts and used locally to sign mainnet transactions. Use a dedicated hot wallet; never use a wallet holding savings. The desktop app never reads it.

## Headless bot observer (experimental, paper-only)

The observer runs in a separate Node process, outside Electron. `packages/core` exposes the shared engine modules, `packages/bot` contains the event pipeline/runtime, and `packages/desktop` points to the existing Electron entry point while old imports remain compatible. These are incremental package boundaries, not a complete source relocation.

Set a WebSocket RPC and optionally pool addresses to subscribe to. The observer listens to new blocks and V2 `Sync` / V3 `Swap` logs; it does not yet reconstruct pool state, run an opportunity strategy, or submit transactions. It is telemetry, not an arbitrage bot.

```powershell
$env:BOT_WS_URL = "wss://your-provider.example/ws/API_KEY"
$env:BOT_POOL_ADDRESSES = "0xPoolAddress1,0xPoolAddress2"
node scripts/cli.js bot observe
# In another terminal
node scripts/cli.js bot status
node scripts/cli.js bot report
node scripts/cli.js bot kill
node scripts/cli.js bot unkill
```

Events are appended to `state/bot/events.jsonl` by default. `state/bot/KILL` is the persistent kill switch, and the consecutive-failure breaker stops processing after five failures by default (`--max-failures N`). The default executor is paper-only and this process does not read a private key. Multiple WebSocket-provider failover, reconnect/resubscription, local tick state, paper P&L, SQLite reports, metrics, alerts and private bundle submission remain future work.

---

## Tests

```powershell
npm.cmd test           # unit tests + app/backend tests + testnet + wallet bridge + EVM contract tests
npm.cmd run test:unit  # AMM maths, simulator, configuration, UI backend, testnet helpers, wallet bridge (fast, no EVM, no Electron)
npm.cmd run test:evm   # contract tests against mock Aave V3 pool / DEX routers
npm.cmd run smoke      # end-to-end hidden Electron UI test (mocked wallet + testnet tx, live RPC for Live scan)
npm.cmd run package    # build dist\FlashLoanArb-win32-x64\FlashLoanArb.exe
```

- `test/amm.test.js` - exact `getAmountOut`, premium rounding, optimiser vs. brute force, pool updates, convergence.
- `test/simulator.test.js` - CLI simulator, persistence/resume/reset, reproducible random shocks, USD economics, custom scenario validation.
- `test/config.test.js` - config consistency, RPC precedence, token/DEX lookup, scenario validity, amount formatting, fee invariants.
- `test/app.test.js` - offline tests for the desktop backend (`app/backend.js`): network list, borrow-asset validation, live scan / dry-run view models against stubbed results (including gas-netting label regressions for wrapped-native vs non-wrapped-native borrows), and Sepolia testnet functions against a fake JSON-RPC provider and fake wallet bridge (connect, view/P&L derivation, deploy with verification and pending/rejected/reverted paths, faucet mint, wrap, arbitrage preflight failures, arbitration execution, event decoding, pending reconciliation, owner/chain guards).
- `test/testnet.test.js` - testnet state persistence, P&L derivation from receipts/events (including pending/reverted/legacy rows), history formatting, `fmtSigned`, address/hash validators.
- `test/wallet-bridge.test.js` - the real local wallet bridge HTTP server (`app/wallet-bridge.js`): token gating (401), static page CSP and no CORS headers, long-poll/result relay with errors and pending status, hello/status updates, `connect()` chain switch and 4902 add-chain path, wrong-chain/no-account/rejection errors, `sendTransaction` payloads (including deploy without `to`, hex quantities, validation), timeouts and `close()` semantics.
- `test/contract.test.js` - deploys the real compiled bytecode on a local Hardhat node with mock contracts and verifies exact profit forwarding, `ArbExecuted`, the `NotProfitable` revert and atomicity, access control, `BadParams`, USDT-style tokens, pre-existing balance protection (including pre-existing intermediate tokens and zero intermediate output), `sweep`/`sweepNative`, and the `chain.simulateExecute` / `chain.sendExecute` helpers.

The contract tests use Hardhat only as a local EVM node; no real network is touched. If port 8547 is busy, set `EVM_TEST_PORT`. `npm.cmd test` runs all suites except the Electron smoke test (`npm.cmd run smoke`).

---

## Project layout

```
contracts/FlashLoanArbitrage.sol     flash-loan arbitrage contract
contracts/mocks/Mocks.sol            mock ERC20 / USDT / Aave pool / V2 router for tests
scripts/cli.js                       CLI entry point (simulate, real scan, real run, deploy, compile)
scripts/compile.js                   solc-js compiler -> artifacts/FlashLoanArbitrage.json
scripts/deploy.js                    guarded deployment script
scripts/smoke-app.js                 hidden Electron end-to-end UI smoke test (npm run smoke)
scripts/smoke-mock.js                in-memory mock wallet bridge + Sepolia backend used only by the smoke test
scripts/package-app.js               @electron/packager build -> dist/FlashLoanArb-win32-x64
app/main.js                          Electron main process (window, IPC handlers, chain guard, state folder, .env)
app/preload.js                       contextBridge API exposed to the UI as window.api
app/backend.js                       UI backend: Sepolia testnet actions/P&L view models + read-only scan / dry-run
app/testnet.js                       testnet state file, receipt-derived P&L, history formatting
app/wallet-bridge.js                 local 127.0.0.1 wallet bridge HTTP server (long-poll, token-gated)
app/wallet-bridge/                   browser bridge page (index.html, bridge.js) that forwards requests to MetaMask
app/renderer/                        UI page, styles and renderer logic (index.html, styles.css, app.js)
src/config.js                        networks (incl. Sepolia), tokens, DEXes, faucets, RPC resolution
src/amm.js                           BigInt Uniswap V2 maths + trade optimiser
src/simulator.js                     CLI simulator engine and state persistence
src/scenarios.js                     built-in and custom scenario loader
src/chain.js                         live-chain helpers (reserves, Aave liquidity, eth_call, send)
src/real.js                          real scan / run logic, eth_call simulation, prepareOnly tx builder
src/format.js, src/logger.js         formatting and terminal colors
test/                                node:test suites (unit, UI backend, testnet, wallet bridge, EVM contract tests)
artifacts/FlashLoanArbitrage.json    compiled ABI/bytecode
dist/FlashLoanArb-win32-x64/         packaged desktop app (created by npm run package; FlashLoanArb.exe inside)
```

---

## Troubleshooting

- **`npm` blocked in PowerShell** - use `npm.cmd` or call `node scripts/cli.js` / `node scripts/deploy.js` directly.
- **Desktop app will not start / `Electron failed to install correctly`** - some npm configurations skip Electron's postinstall binary download. Run `node node_modules/electron/install.js`, or download the official `electron-v<version>-win32-x64.zip` and either extract it into `node_modules\electron\dist` (with a `path.txt` containing `electron.exe`) or put the zip in a folder and set `ELECTRON_ZIP_DIR` to that folder - `npm.cmd run package` picks it up automatically.
- **Packaging fails while downloading Electron** - put the matching `electron-v<version>-win32-x64.zip` in `%TEMP%\opencode`, the project's `.cache\electron` folder, or the folder named by `ELECTRON_ZIP_DIR`; `npm.cmd run package` uses the first local copy it finds instead of downloading.
- **Connect MetaMask does nothing / bridge tab not answering** - make sure the bridge tab opened in a normal desktop browser (not inside another app's embedded view) with the MetaMask extension installed and unlocked, then press **Bridge tab** to reopen it. The bridge listens only on `127.0.0.1` and requires the one-time token in its URL; do not edit or copy that URL into untrusted pages. If MetaMask is on another network, press **Connect MetaMask** again or use the chain prompt to switch/add Sepolia (chain 11155111).
- **"MetaMask is not on Sepolia (chain 11155111)"** - switch MetaMask to Sepolia and retry; wallet actions are blocked on any other chain.
- **No Sepolia ETH for gas** - claim test ETH from one of the faucet links shown in the funding notice (Alchemy, Google Cloud, Aave), then press Refresh. For tokens, use the faucet buttons in **Balances & testnet faucet**; for WETH, wrap test ETH (max 1 ETH per transaction).
- **Deploy refuses: PoolAddressesProvider mismatch / no code after deploy** - the configured Aave provider must return the configured Sepolia Pool; the app verifies code, owner and pool from the receipt before saving the contract address. If the deployment reverted, only gas was spent and the previous contract (if any) stays selected.
- **Execute via MetaMask is disabled** - it needs: wallet connected on Sepolia, contract deployed and owned by that wallet, a fresh preview whose `eth_call` simulation and expected profit are both positive, and unchanged form inputs. Press **Preview route** again after any edit.
- **"The route is not profitable at the current block; nothing was sent."** - normal: Sepolia pools usually agree after fees and the Aave premium. Try another pair, a different borrow asset, or wait for a price gap.
- **Desktop app shows no live data / RPC errors or timeouts** - the app needs internet access to the public RPCs; set a private RPC in `.env` (`RPC_URL` or `RPC_URL_SEPOLIA`; next to `FlashLoanArb.exe` or in `%APPDATA%\flashloan-arb\.env` for the packaged app) if public endpoints are rate-limiting you. LlamaRPC/Cloudflare endpoints were not reachable from the development environment, so publicnode endpoints are the defaults.
- **`CONFIRM_REAL` abort** - set `CONFIRM_REAL=yes` in `.env` only when you really intend to broadcast from the CLI. Remove it when done.
- **No opportunity found (CLI)** - that is the normal state on mainnets. Use the desktop Testnet workspace or the CLI simulator to exercise the flow, and re-run `real scan` later. Try other `--pairs` or chains.
- **`NotOwner`** - the `PRIVATE_KEY` wallet (CLI) or connected MetaMask account (desktop) is not the contract owner (the deployer). Use the owner wallet or deploy your own contract.
- **Tests cannot start Hardhat** - make sure `npm.cmd install` completed (Hardhat is a devDependency). The test helper finds Hardhat via `node_modules/hardhat/internal/cli/bootstrap.js`.
