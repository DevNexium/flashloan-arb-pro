# Flashloan-Arb-Pro

**Aave V3 flash-loan arbitrage research console for Ethereum-compatible networks.** The project combines an Electron desktop app, a Node.js CLI, exact-integer AMM simulation, live read-only scanning, and a guarded Solidity executor.

> This is research and educational software, not a production searcher or investment product. Arbitrage is highly competitive; profitability is not guaranteed, and failed transactions can lose gas.

**Languages:** English | [فارسی](README.fa.md)

**Tutorial (from zero to professional):** [English](docs/tutorial.md) | [فارسی](docs/tutorial.fa.md)

## Support the project

If Flashloan-Arb-Pro is useful to you, you can support its development with a donation. Thank you!

| Network / asset | Address |
| --- | --- |
| ETH (Ethereum) | `0xb64A303b380C48988308ceD358CB0358971Fc34D` |
| BNB (BNB Smart Chain) | `0xb64A303b380C48988308ceD358CB0358971Fc34D` |
| SOL (Solana) | `2AUxNLnszk46FBbf7hGaaJSKW9U1Aosb7MDotTHno89D` |
| USDC (Solana) | `2AUxNLnszk46FBbf7hGaaJSKW9U1Aosb7MDotTHno89D` |

Please send each asset only on the network listed above and double-check the address before sending.

## Product overview

Flashloan-Arb-Pro provides these distinct workflows:

| Workflow | What it does | Sends transactions? |
| --- | --- | --- |
| **Desktop Trade** | Default network **Base**; also **Ethereum**, **Arbitrum One** (live mainnets) and **Sepolia** (testnet). Reads live state and uses the local MetaMask bridge for contract deploy, route preview (`eth_call`) and guarded flash-loan trades — one MetaMask confirmation per transaction, never automatic. | Yes, on Base, Ethereum, Arbitrum One and Sepolia, only after you approve each transaction in MetaMask. |
| **Live scan** | Read-only scan of configured pools and lending liquidity, two-swap pair route estimates and multi-hop cycle routes, with scan health and per-pair diagnostics. BSC and Polygon stay scan-only. | No. |
| **Opportunity sniper** | Always-on, read-only detection loop (`real sniper` + desktop **Sniper** tab). Repeatedly scans the selected pairs and keeps only rows that stay positive after estimated gas; shows route, borrow size and edge, and stages a pair opportunity into the Trade ticket on trade-enabled networks for manual MetaMask confirmation. | No. Detection only — staging prefills the Trade ticket; you still preview and confirm in MetaMask. |
| **Swap watch** | Streams decoded Swap events for the configured pools over HTTP `eth_getLogs` polling (plus an optional WebSocket pending router-call feed on the CLI). | No. |
| **Liquidation scan** | Read-only Aave V3 scan (`real liq` + desktop card): discovers accounts from Pool activity events or takes an explicit account, filters by health factor, and estimates repay → seize economics from live oracle prices. | No. |
| **CLI simulator** | Runs a deterministic local market scenario with a synthetic price gap. | No. |
| **CLI real run / deploy** | Builds and simulates a contract call; broadcasting requires explicit opt-in and the configured safety checks. | Only with `--execute` and the required guards. |

An experimental **headless observer** can subscribe to WebSocket block and pool-log events outside Electron. It currently records telemetry only: it does not rebuild pool state, identify profitable routes, or submit transactions.

## Desktop screenshots

These screenshots are captured at the listed renderer sizes by the Electron smoke harness. The wallet and on-chain values in them are deterministic mock fixtures for visual QA; they are not live balances or trading results.

| Live scan · 1366×768 | Trade (Base) · Persian RTL, light · 1366×768 |
| --- | --- |
| ![Live scan at 1366 by 768](docs/screenshots/scan-dashboard-1366.png) | ![Trade dashboard in Persian RTL and light theme](docs/screenshots/testnet-dashboard-fa-light-1366.png) |

| Routes 3D · 1366×768 | Routes 3D · Persian RTL · 1366×768 |
| --- | --- |
| ![Routes 3D at 1366 by 768](docs/screenshots/routes-3d-1366.png) | ![Routes 3D in Persian RTL at 1366 by 768](docs/screenshots/routes-3d-fa-1366.png) |

| Sniper feed · 1366×768 | Sniper feed · Persian RTL · 1366×768 |
| --- | --- |
| ![Opportunity sniper feed at 1366 by 768](docs/screenshots/sniper-feed-1366.png) | ![Opportunity sniper feed in Persian RTL at 1366 by 768](docs/screenshots/sniper-feed-fa-1366.png) |

[Live scan at 1920×1080](docs/screenshots/scan-dashboard-1920.png)

| Activity · 1366×768 | Wallet · Persian RTL, light · 1920×1080 |
| --- | --- |
| ![Activity timeline](docs/screenshots/activity-1366.png) | ![Persian wallet overview](docs/screenshots/wallet-fa-1920.png) |

| Price gaps · 1366×768 | Liquidity depth · 1366×768 |
| --- | --- |
| ![Price gap visualization](docs/screenshots/price-gaps-1366.png) | ![Liquidity depth visualization](docs/screenshots/liquidity-depth-1366.png) |

## What the scanner models

- Configured networks: Ethereum, BNB Smart Chain, Polygon, Arbitrum, Base, and Sepolia.
- Configured DEX pools: Uniswap V2-style pools and selected Uniswap V3-style pools/fee tiers. Every venue and pair in [`src/config.js`](src/config.js) was checked against live chain state before being enabled (standard router selector, `router.factory()`/`WETH()`, uniform V2 fee via `getAmountsOut()`, or SwapRouter02 7-field `exactInputSingle`, enabled factory fee tiers and QuoterV2 for V3).
- Flash-loan liquidity: Aave V3 and Balancer V2 where configured; fees and capacity are read from chain when possible.
- Route scope: one borrowed asset, two swaps across two pools for a pair, plus multi-hop cycles (3–4 hops, up to 8 legs in the contract) that start and end on the borrowed asset. Every scan runs the cycle pass over the pairs it fetched; `real run --route A,B,C,A` executes one fixed cycle. V3 swap quotes use QuoterV2; they are not reconstructed from locally maintained tick state.
- Scan reliability: comma-separated RPC failover, chain-id checks, request timeouts/retries, Multicall3 reads with individual-call fallback, independent pair timeouts, partial results, cancellation, and per-pair diagnostics.

| Network | Enabled V2 venues (fee) | Enabled V3 venues (fee tiers) | Configured pairs |
| --- | --- | --- | --- |
| Ethereum | Uniswap V2 (0.30%), SushiSwap (0.30%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%), PancakeSwap V3 (0.01% / 0.05% / 0.25% / 1%) | WETH/USDC, WETH/USDT, WETH/DAI, WETH/WBTC, WETH/LINK, WETH/UNI, WETH/CRV, USDC/USDT |
| BNB Smart Chain | PancakeSwap V2 (0.25%), Biswap (0.20%), SushiSwap (0.30%), ApeSwap (0.20%) | PancakeSwap V3 (0.01% / 0.05% / 0.25% / 1%), Uniswap V3 (0.01% / 0.05% / 0.30% / 1%) | WBNB/USDT, WBNB/USDC, WBNB/BTCB, WBNB/ETH, WBNB/CAKE, USDC/USDT |
| Polygon | QuickSwap (0.30%), SushiSwap (0.30%), ApeSwap (0.20%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%) | WPOL/USDC, WPOL/USDT, WPOL/WETH, WPOL/WBTC, USDC/USDT |
| Arbitrum | SushiSwap (0.30%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%), PancakeSwap V3 (0.01% / 0.05% / 0.25% / 1%) | WETH/USDC, WETH/USDT, WETH/WBTC, WETH/DAI, WETH/ARB, WETH/LINK, USDC/USDT |
| Base | Uniswap V2 (0.30%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%), PancakeSwap V3 (0.01% / 0.05% / 0.25% / 1%) | WETH/USDC, WETH/CBBTC, USDC/CBBTC, WETH/CBETH, USDC/EURC |
| Sepolia (testnet) | Uniswap V2 (0.30%), SushiSwap (0.30%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%) | WETH/USDC, WETH/USDT, USDC/USDT, USDC/DAI, USDT/LINK, DAI/AAVE |

Base is the default network for scans, CLI commands and the desktop Trade workspace. The USDC/USDT pairs (and WETH/USDT on Sepolia) are bridge pairs: they close a wrapped-native triangle such as WETH → USDC → USDT → WETH so the multi-hop cycle pass has a route to evaluate; on Base the cycle is WETH → USDC → CBBTC → WETH. On Base the flash-loan providers are Aave V3 and Balancer V2 — the canonical Balancer V2 Vault is deployed on Base (0% flash-loan fee at verification) — and SushiSwap has no usable Base deployment, so venue coverage comes from Uniswap V2 plus the two V3 factories.

In-app deployment and trading are enabled only on **Base, Ethereum and Arbitrum One** (live mainnets) plus **Sepolia** (testnet). BNB Smart Chain and Polygon remain available for read-only Live scan, opportunity sniper, swap watch, liquidation scan and CLI research, but the desktop backend refuses to deploy or execute on them. Each network keeps its own deployment address, history and state file; this is separate per-chain trading, not atomic cross-chain arbitrage.

Individual pools below `minPoolLiquidityUsd` ($10,000 on mainnets) are reported as filtered and excluded from route search, so a listed venue may contribute no pool on a thin pair. Disabled venues kept for auditability are ShibaSwap (Ethereum), BakerySwap (BSC), and Camelot (Arbitrum, non-standard router). SushiSwap V3 is not listed because its official routers expose the 8-field `exactInputSingle` with a deadline, which the contract's SwapRouter02 7-field call cannot use. Adding venues and pairs broadens coverage but does not guarantee a profitable route: major pools are usually aligned within fees and gas.

The scanner’s estimate is not a transaction guarantee. State can change before inclusion, and public RPC latency and gas conditions affect results.

## Requirements

- Node.js 20 or later and npm.
- Windows, macOS, or Linux for CLI and tests. The packaged desktop build is currently configured for Windows.
- A responsive RPC endpoint for live scans, the opportunity sniper and the Swap watch. A low-latency or private RPC helps sniper freshness. A WebSocket endpoint is optional for `bot observe` and for `real watch --ws` (pending router-call feed).

## Install and run

```powershell
npm.cmd install
npm.cmd run compile
node scripts/cli.js help
npm.cmd run app
```

On Windows, use `npm.cmd` if PowerShell blocks `npm.ps1`.

## CLI workflows

### Local simulator

The simulator uses a built-in synthetic market. It is useful for exercising the local AMM maths and state persistence; it is not a historical backtest or a measure of live performance.

```powershell
node scripts/cli.js simulate
node scripts/cli.js simulate --network bsc --rounds 5 --random --seed 7
node scripts/cli.js simulate --network polygon --reset
```

### Live read-only scan

```powershell
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC --scan-timeout 120000 --json
```

Every scan also runs a multi-hop cycle pass over the pairs it fetched (for example WETH → USDC → USDT → WETH when both pairs are selected). Cycle rows are appended with a `cycle: true` marker and a full path label; they follow the same liquidity floor and diagnostics as pair rows. Scan output is an estimate from one snapshot, not a guarantee that the route will be profitable when mined.

To build and simulate one fixed cycle instead of a pair:

```powershell
node scripts/cli.js real run --network ethereum --route WETH,USDC,CBBTC,WETH
```

Use `--rpc` for an endpoint for one command, or configure `RPC_URL` / `RPC_URL_<CHAIN>` in `.env`. Multiple endpoints can be comma-separated. The scanner checks chain IDs, masks endpoint secrets in output, and tries healthy alternatives after transient failures.

```powershell
$env:RPC_URL_ETHEREUM = "https://rpc-one.example/API_KEY,https://rpc-two.example/API_KEY"
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC
```

The per-pair timeout defaults to 120 seconds. Configure `SCAN_TIMEOUT_MS` or pass `--scan-timeout <ms>` (1,000–600,000). A failed pair is reported as failed/incomplete; it is not counted as “No edge.”

### Live Swap watch

`real watch` streams Swap events from the pools of the selected pairs (default: all configured pairs) using plain HTTP `eth_getLogs` polling — the same transport as `real scan`, so any RPC that works for scanning works here. Each log is decoded per pool (V2 and V3) into pair, venue, direction, human amounts, block, and transaction, deduplicated by transaction hash + log index, with a short re-read window for reorgs.

```powershell
node scripts/cli.js real watch --network base --pairs WETH/USDC,USDC/CBBTC
node scripts/cli.js real watch --network ethereum --duration 60 --json
node scripts/cli.js real watch --network ethereum --ws "wss://your-provider.example/ws/API_KEY" --duration 30
```

Options: `--interval <ms>` (250–600000, default 4000), `--from-block <n>`, `--duration <seconds>`, `--max-failures <n>` (consecutive RPC failures before the circuit breaker stops the watcher), and `--json` for one JSON object per swap on stdout (status goes to stderr). The optional `--ws` flag adds a pending router-call feed: it labels known swap selectors in transactions sent to the configured routers, but does not decode amounts, see private transactions, or guarantee a transaction will be mined.

The watch is read-only: it never signs or sends anything. Swap data can arrive late or be affected by short reorgs, and a swap on screen is not an opportunity or a profit.

### Opportunity sniper

`real sniper` is a read-only detection loop that repeatedly runs the live scanner on the selected pairs and reports only rows whose estimated net result stays positive **after gas**. It never signs, approves or sends anything, holds no private key, and deliberately has **no `--execute` flag**. Acting on an opportunity stays manual: stage a pair row from the desktop **Sniper** tab into the Trade ticket (Base, Ethereum, Arbitrum One or Sepolia) and confirm the transaction in MetaMask, or run `real run --execute` yourself with the usual guards.

```powershell
node scripts/cli.js real sniper --network base --once
node scripts/cli.js real sniper --network bsc --pairs WBNB/USDT --interval 20000 --min-net-bps 10 --seconds 300
node scripts/cli.js real sniper --network base --cycles 5 --min-net 0.01 --json
```

Options: `--pairs <a/b,c/d>` (default: all configured pairs), `--interval <ms>` (2,000–600,000, default 15000), `--min-net-bps <n>` (minimum edge after gas in basis points, default 0), `--min-net <amount>` (minimum net-after-gas profit in borrowed-token units), `--dedupe <ms>` (suppress the same edge after it was reported, default 30000), `--max-failures <n>` (consecutive failed scan cycles before the circuit breaker stops the loop, default 3), `--scan-timeout <ms>`, `--contract <addr>`, and `--json` (one JSON object per opportunity followed by one `sniper-summary` line on stdout; status goes to stderr). Stop limits `--once`, `--cycles <n>` and `--seconds <n>` are mutually exclusive; without one the loop runs until Ctrl+C. The command exits with status 1 when the circuit breaker trips or no scan cycle succeeded.

The sniper is still an estimate from one snapshot per cycle: it does not model competition, private order flow, or state changes before inclusion, public RPC latency limits how fresh a cycle can be, and a failed or reverted transaction still costs gas. Nothing in it guarantees profit.

### Live liquidation scan

`real liq` is a read-only Aave V3 liquidation scanner. It discovers candidate accounts from `Supply` / `Borrow` / `Withdraw` / `Repay` / `LiquidationCall` events over a block window (or takes a single account with `--user`), reads each account’s health factor at a block-pinned snapshot, and estimates repay → seize economics per debt/collateral pair using live oracle prices, the collateral reserve’s liquidation bonus and protocol fee, and Aave’s close-factor rules (50% of total debt while the health factor is above 0.95, otherwise 100%). eMode bonuses and the eMode protocol-fee waiver are applied when the account’s category matches the collateral reserve.

```powershell
node scripts/cli.js real liq --network base --min-hf 1.05
node scripts/cli.js real liq --network ethereum --user 0xYourAccountHere --json
```

Options: `--window-blocks <n>` (default 3000), `--from-block <n>` / `--to-block <n>`, `--min-hf <n>` (default 1.0), `--max-candidates <n>` (default 100), `--rpc <url>`, and `--json` for machine-readable output (the caveats list is included).

The scanner never signs, sends, or approves anything. Its numbers are estimates at the scan block: gas, MEV competition, price movement between scan and inclusion, isolation mode, siloed borrowing, and debt ceilings are not modeled, and oracle prices can be stale. A failed or reverted liquidation still costs gas; nothing here guarantees a position can be liquidated profitably.

### Headless event observer (experimental)

The observer uses a separate Node process and a WebSocket endpoint. It appends block and configured V2 `Sync` / V3 `Swap` events to `state/bot/events.jsonl`. It has a file kill switch and a consecutive-failure breaker. It does not calculate P&L or trade.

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

Keep provider credentials in your local environment and out of shared logs. The observer’s JSONL log is local telemetry, not a durable accounting ledger.

### Contract dry run

`real run` is a dry run unless explicitly enabled. Dry runs can read network state and simulate the configured contract call using `eth_call`.

```powershell
node scripts/cli.js real run --network ethereum --pair WETH/USDC --amount 0.01
```

Real broadcasting is an advanced, separately guarded CLI feature. It requires an explicitly configured key and contract, `CONFIRM_REAL=yes`, a valid owner, successful simulation, gas estimation, and the contract’s on-chain profit floor. Never place a wallet secret in chat, source control, screenshots, or logs. Mainnet use is not recommended based on a scan result; this project does not provide a production bot, audited contract, historical backtester, or two-week live-paper performance gate.

## Desktop application

Launch from source with `npm run app`. The desktop app keeps chain access in Electron’s main process and uses a narrow preload API; the renderer does not receive private keys or make direct network requests.

The **Trade** workspace opens on **Base** and has a **Trade network** selector for Base, Ethereum, Arbitrum One and Sepolia Testnet. Connecting opens a local MetaMask bridge tab with the expected chain hint (`#token=…&chain=<chainId>`); the bridge asks MetaMask to switch to that chain and, if MetaMask does not know it yet, to add it. The bridge page also works without a chain hint and then defaults to Sepolia for backward compatibility. Per network you get live balances, on-chain contract verification (owner, Aave Pool, provider and every enabled router’s `isRouterAllowed`), a route ticket with `eth_call` preview, and one-by-one MetaMask execution. On live networks the app refuses to send unless the deployed contract is owned by the connected account, its pool/provider and routers match the chain, the `eth_call` simulation succeeds, the minimum-profit guard is > 0 and the estimated net profit after gas is positive. Sepolia additionally keeps the faucet-mint, WETH-wrap and test-token helpers; those controls are hidden on live networks. Each network stores its own state file (`live-base.json`, `live-ethereum.json`, `live-arbitrum.json`, `testnet-sepolia.json`). The contract is unaudited and owner-gated: live transactions use real funds, failed or reverted transactions still cost real gas, and nothing here guarantees a profit.

The Live scan workspace is read-only and includes a Swap watch card that streams live decoded Swap events for the selected pairs (one watcher at a time; it stops when you switch network or stop it) and a Liquidation scan card that finds underwater Aave V3 accounts and estimates repay → seize economics from live oracle prices — an estimate only, nothing is sent.

The **Sniper** workspace runs a read-only detection loop in the main process over the selected network and pairs. Each cycle scans the market and lists only opportunities that remain positive after estimated gas, with route, borrow size, edge, net-after-gas profit and block; the same edge is deduplicated for 30 seconds, and three consecutive failed scan cycles trip a circuit breaker that stops the loop. On trade-enabled networks (Base, Ethereum, Arbitrum One, Sepolia) **Stage in Trade** switches the Trade network and prefills the ticket with the pair, direction, borrow size and minimum profit — it does not preview or send anything, so you still review, preview and confirm in MetaMask. On scan-only networks (BSC, Polygon) the sniper still detects and lists opportunities, but staging is disabled. Changing the network stops the sniper and resets the feed.

RPC settings are stored in the application state directory, separate from Git. RPC secrets are masked in the UI. Packaged state is stored under Electron’s user-data directory; the existing `flashloan-arb` state-folder name is retained for compatibility with previous installations.

Build a Windows folder package with:

```powershell
npm.cmd run package
```

The renamed executable is `dist\Flashloan-Arb-Pro-win32-x64\Flashloan-Arb-Pro.exe`. Packaging may need to download the Electron runtime if a compatible local archive is unavailable.

## Safety model and limitations

- The Solidity contract checks the Aave callback sender and initiator, restricts privileged calls to the owner, validates routes, enforces a minimum profit atomically, and exposes owner recovery functions. Review the source and tests; the contract has not been independently audited.
- Live trading on Base, Ethereum or Arbitrum One uses real funds and real gas. Failed or reverted transactions lose gas, the contract is unaudited and owner-gated, and no profit is guaranteed. Each network needs its own deployment; there is no atomic cross-chain arbitrage.
- The testnet ticket requires entering a positive minimum-profit floor greater than 0; live networks enforce the same floor and additionally refuse to send unless the estimated net profit after gas is positive. Once the flash loan and premium are repaid, the contract forwards realised profit to the owner wallet in the borrowed token; pre-existing balances remain in the contract.
- The contract enforces the required positive min profit on-chain; a transaction that does not meet the floor reverts atomically.
- Swap calls use output protections. A revert protects principal atomically but still costs gas when broadcast.
- CLI broadcasting is opt-in (`CONFIRM_REAL=yes`, `PRIVATE_KEY`, `CONTRACT_ADDRESS`). Desktop transaction signing goes through MetaMask on Base, Ethereum, Arbitrum One and Sepolia, one confirmation per transaction with no autonomous loop; read-only scanning never signs, and BSC/Polygon are rejected for in-app deployment and execution.
- No profitability is promised. Competition, stale state, slippage, provider latency, gas, and transaction inclusion can erase a quoted spread.
- The bot observer is telemetry-only. It has no event-driven local pool state, arbitrage strategy, private bundle executor, multi-builder bidding, or live paper P&L database.
- The opportunity sniper (`real sniper` and the desktop Sniper tab) is a read-only detection loop. It reports only routes positive after estimated gas, holds no key, and has no `--execute` flag or automatic execution path; staging only prefills the Trade ticket. Its numbers are single-snapshot estimates that exclude competition and pre-inclusion state changes, public RPC latency bounds freshness, and a failed or reverted transaction still costs gas. Nothing in it guarantees a profitable trade.
- The Swap watch (`real watch` and the desktop watch card) reports observed events only. It does not rebuild pool state, estimate profit, or signal execution; events can arrive late or be re-read across short reorgs, and the optional pending feed cannot see private transactions.
- The liquidation scan (`real liq` and the desktop card) is a read-only research tool. It never sends transactions, its estimates exclude gas, competition and price movement, and they are computed from oracle prices at the scan block; isolation mode, siloed borrowing and debt ceilings are not modeled. Nothing in it guarantees a liquidation is possible or profitable.
- The simulator is synthetic. It is not a backtest and does not use historical chain data.
- Current route scope is two pools and two swaps per pair, plus multi-hop cycles of 3–4 hops over the pairs configured on one network (the contract accepts up to 8 legs). Locally reconstructed V3 ticks, cross-chain arbitrage, and production operations tooling are not implemented.

Dependency audit status (2026-12-19): `npm audit --omit=dev` reports no production vulnerabilities. Full `npm audit` reports 15 transitive development-tool findings (10 low, 4 moderate, 1 high) from the current Hardhat 2 dependency tree. npm’s suggested fix is a breaking upgrade to Hardhat 3; it was not applied because this repository’s local EVM tests and scripts are built on Hardhat 2.

## Configuration

Copy `.env.example` to `.env` and set only values needed for your workflow. Do not commit `.env`.

| Variable | Purpose |
| --- | --- |
| `RPC_URL` | Default RPC override; comma-separated endpoint list is supported. |
| `RPC_URL_<CHAIN>` | Per-network RPC override, such as `RPC_URL_ETHEREUM` or `RPC_URL_SEPOLIA`. |
| `CHAIN` | Default CLI network. |
| `SCAN_TIMEOUT_MS` | Default per-pair live scan timeout in milliseconds. |
| `BOT_WS_URL` | WebSocket endpoint for the telemetry-only headless observer. |
| `BOT_POOL_ADDRESSES` | Optional comma-separated pool addresses for event subscriptions. |
| `BOT_STATE_DIR` | Optional observer state/log directory. |
| `CONTRACT_ADDRESS` | Deployed executor address used for dry-run simulation. |
| `PRIVATE_KEY` | CLI-only signing key for explicitly enabled deployment/execution. Keep it out of the desktop app and source control. |
| `CONFIRM_REAL` | Must equal `yes` to enable CLI transaction broadcasting. |

## Development checks

```powershell
npm.cmd test
npm.cmd run smoke
npm.cmd run compile
```

`npm test` includes unit, app/backend, wallet bridge, local EVM contract, and UI adapter tests. `npm run smoke` exercises the Electron UI with deterministic mock wallet, trading and scan data: the Base live Trade flow (connect chain 8453, deploy, preview, execute), switching to Sepolia (isolated state, wrong-chain handling, faucet, wrap, deploy, preview, execute) and back to Base, then the read-only scan/analysis workspaces. The smoke run does not require a public RPC. Set `FLASHLOAN_ARB_SHOTS_DIR` to capture screenshots and `FLASHLOAN_ARB_SCREENSHOT_SIZE` to select a size such as `1366x768` or `1920x1080`.

Use `npm run test:ui` for the presentation data tests, `npm run renderer:typecheck` for the TypeScript checks, and `npm run benchmark:ui` for an opt-in mocked UI measurement.

## Project structure

| Path | Purpose |
| --- | --- |
| `app/` | Electron main process, preload, renderer, trade backend (Base, Ethereum, Arbitrum One, Sepolia) and MetaMask bridge. |
| `src/` | Shared AMM maths, chain adapters, configuration, scanner and simulator. |
| `packages/core/` | Compatibility package surface for shared engine modules. |
| `packages/bot/` | Headless event observer and paper-only runtime interfaces. |
| `packages/desktop/` | Desktop package entry-point boundary. |
| `contracts/` | Solidity executor and local mock contracts. |
| `scripts/` | CLI, compilation, packaging, deployment and smoke tooling. |
| `test/` | Unit, integration, wallet bridge and EVM tests. |

## Desktop UI architecture and status

Vite builds the renderer and TypeScript checks its typed visualization and shared workspace components. CSS tokens provide dark and light palettes, responsive layouts, and locally bundled Inter, Vazirmatn, and Roboto Mono fonts. Settings retain the theme, language, and 3D quality. Persian mode enables RTL (including the sidebar and the network selector layout) and translates static and dynamic workspace copy across Trade, Live scan, Sniper, watch/liquidation, 3D and history while keeping token symbols, addresses, numbers and status distinctions intact. A few runtime-only attribute tooltips remain in English.

Activity shows the recorded trade history of the selected trade network with status and text filters and CSV export. Wallet shows the connected account and available balances from the current trade-network snapshot. The scan table supports filtering, sorting, and virtualized rows in pages of 250. These views use existing data and do not change transaction behavior.

Routes 3D includes a route graph, a price-gap board, and a liquidity-depth view. The route graph draws the first executable result in the latest scan (or the first complete pair or multi-hop cycle) as a 3D stage: a faceted flash-loan source, token coins, hex-prism pools sized by reported liquidity, and thick route edges with animated flow comets while the selected route is highlighted; hover highlights a node, and clicking a node shows its exact scan details in **Route details**. Price gaps compare reported spot prices on a bar board (`X`: venue pairs, `Z`: markets, `Y`: gap) with front column labels, side row labels, a percentage axis and value pills, and show route status only where a route was evaluated. Depth samples model V2 constant-product price impact from reported reserves and fees as two lane ribbons (one per swap direction) with reserve-share ticks and an impact axis. V3 tick liquidity is unavailable in the snapshot. Every view supports drag to orbit, scroll to zoom, click to select, and **Reset view**. **3D quality** (Settings → Appearance) controls cost: **Low** renders static frames with pixel ratio 1, no anti-aliasing and no environment map; **Balanced** and **High** run a short bounded intro and route-flow burst at up to 24 FPS (plus a brief pulse when a node is selected and short hover tweens), render only on demand, stop scheduling frames completely once that burst settles so an idle 3D tab costs about 0% CPU even with software WebGL, and pause when the page is hidden or the canvas is offscreen; system reduced-motion preferences force static scenes. Accessible data tables remain available when WebGL is unavailable or 3D is off. No historical prices or realised profits are inferred from scan estimates.

The production build measured about 142 kB of main JavaScript, 45 kB of CSS, and about 645 kB of lazy-loaded 3D code (Three.js and the scene modules) before compression. `npm run benchmark:ui` reports process uptime at load, renderer readiness, memory sampled near a mock scan, and render submissions per second for each 3D view. One run on a software-rendered test machine without GPU acceleration measured 1,690 ms uptime at load, 645 ms renderer readiness, 203 MiB main RSS, and 151 MiB renderer working set; the route, gap, and depth views measured 9, 10, and 13 submissions/s against the 24 FPS cap, and the 70 ms mock scan was 20 ms from the nearest memory sample. Results depend on the machine and do not measure live RPC latency or GPU completion.

Remaining work includes translating all dynamic messages, migrating the remaining legacy renderer to shared components, and adding historical price data. V3 depth requires tick data that the current snapshot does not contain.

## License

See [LICENSE](LICENSE).
