# Flashloan-Arb-Pro

**Aave V3 flash-loan arbitrage research console for Ethereum-compatible networks.** The project combines an Electron desktop app, a Node.js CLI, exact-integer AMM simulation, live read-only scanning, and a guarded Solidity executor.

> This is research and educational software, not a production searcher or investment product. Arbitrage is highly competitive; profitability is not guaranteed, and failed transactions can lose gas.

**Languages:** English | [فارسی](README.fa.md)

## Product overview

Flashloan-Arb-Pro provides four distinct workflows:

| Workflow | What it does | Sends transactions? |
| --- | --- | --- |
| **Desktop Testnet console** | Reads Sepolia state and uses the local MetaMask bridge for deploy, faucet, wrap, and guarded test trades. | Yes, on Sepolia, after MetaMask approval. |
| **Live scan** | Reads configured pools and lending liquidity, estimates two-swap routes, and reports scan health and per-pair diagnostics. | No. |
| **CLI simulator** | Runs a deterministic local market scenario with a synthetic price gap. | No. |
| **CLI real run / deploy** | Builds and simulates a contract call; broadcasting requires explicit opt-in and the configured safety checks. | Only with `--execute` and the required guards. |

An experimental **headless observer** can subscribe to WebSocket block and pool-log events outside Electron. It currently records telemetry only: it does not rebuild pool state, identify profitable routes, or submit transactions.

## Desktop screenshots

These screenshots are captured at the listed renderer sizes by the Electron smoke harness. The wallet and on-chain values in them are deterministic mock fixtures for visual QA; they are not live balances or trading results.

| Live scan · 1366×768 | Testnet · Persian RTL, light · 1366×768 |
| --- | --- |
| ![Live scan at 1366 by 768](docs/screenshots/scan-dashboard-1366.png) | ![Testnet dashboard in Persian RTL and light theme](docs/screenshots/testnet-dashboard-fa-light-1366.png) |

| Routes 3D · 1366×768 | Routes 3D · Persian RTL · 1366×768 |
| --- | --- |
| ![Routes 3D at 1366 by 768](docs/screenshots/routes-3d-1366.png) | ![Routes 3D in Persian RTL at 1366 by 768](docs/screenshots/routes-3d-fa-1366.png) |

[Live scan at 1920×1080](docs/screenshots/scan-dashboard-1920.png)

## What the scanner models

- Configured networks: Ethereum, BNB Smart Chain, Polygon, Arbitrum, and Sepolia.
- Configured DEX pools: Uniswap V2-style pools and selected Uniswap V3-style pools/fee tiers.
- Flash-loan liquidity: Aave V3 and Balancer V2 where configured; fees and capacity are read from chain when possible.
- Route scope: one borrowed asset, two swaps, and two pools. V3 swap quotes use QuoterV2; they are not reconstructed from locally maintained tick state.
- Scan reliability: comma-separated RPC failover, chain-id checks, request timeouts/retries, Multicall3 reads with individual-call fallback, independent pair timeouts, partial results, cancellation, and per-pair diagnostics.

The scanner’s estimate is not a transaction guarantee. State can change before inclusion, and public RPC latency and gas conditions affect results.

## Requirements

- Node.js 20 or later and npm.
- Windows, macOS, or Linux for CLI and tests. The packaged desktop build is currently configured for Windows.
- A responsive RPC endpoint for live scans. A WebSocket endpoint is needed for `bot observe`.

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

Use `--rpc` for an endpoint for one command, or configure `RPC_URL` / `RPC_URL_<CHAIN>` in `.env`. Multiple endpoints can be comma-separated. The scanner checks chain IDs, masks endpoint secrets in output, and tries healthy alternatives after transient failures.

```powershell
$env:RPC_URL_ETHEREUM = "https://rpc-one.example/API_KEY,https://rpc-two.example/API_KEY"
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC
```

The per-pair timeout defaults to 120 seconds. Configure `SCAN_TIMEOUT_MS` or pass `--scan-timeout <ms>` (1,000–600,000). A failed pair is reported as failed/incomplete; it is not counted as “No edge.”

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

Launch from source with `npm run app`. The desktop app keeps chain access in Electron’s main process and uses a narrow preload API; the renderer does not receive private keys or make direct network requests. The local MetaMask bridge supports the Sepolia test workflow. The Live scan workspace is read-only.

RPC settings are stored in the application state directory, separate from Git. RPC secrets are masked in the UI. Packaged state is stored under Electron’s user-data directory; the existing `flashloan-arb` state-folder name is retained for compatibility with previous installations.

Build a Windows folder package with:

```powershell
npm.cmd run package
```

The renamed executable is `dist\Flashloan-Arb-Pro-win32-x64\Flashloan-Arb-Pro.exe`. Packaging may need to download the Electron runtime if a compatible local archive is unavailable.

## Safety model and limitations

- The Solidity contract checks the Aave callback sender and initiator, restricts privileged calls to the owner, validates routes, enforces a minimum profit atomically, and exposes owner recovery functions. Review the source and tests; the contract has not been independently audited.
- The testnet ticket requires entering a positive minimum-profit floor greater than 0. Once the flash loan and premium are repaid, the contract forwards realised profit to the owner wallet in the borrowed token; pre-existing balances remain in the contract.
- The contract enforces the required positive min profit on-chain; a transaction that does not meet the floor reverts atomically.
- Swap calls use output protections. A revert protects principal atomically but still costs gas when broadcast.
- CLI broadcasting is opt-in. Desktop transaction signing is through MetaMask on Sepolia; read-only scanning does not sign.
- No profitability is promised. Competition, stale state, slippage, provider latency, gas, and transaction inclusion can erase a quoted spread.
- The bot observer is telemetry-only. It has no event-driven local pool state, arbitrage strategy, private bundle executor, multi-builder bidding, or live paper P&L database.
- The simulator is synthetic. It is not a backtest and does not use historical chain data.
- Current route scope is two pools and two swaps. Multi-hop/triangular search, locally reconstructed V3 ticks, cross-chain arbitrage, Base/Optimism adapters, and production operations tooling are not implemented.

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

`npm test` includes unit, app/backend, wallet bridge, and local EVM contract tests. `npm run smoke` exercises the Electron UI with mocked wallet/testnet actions and a live public RPC scan. It needs network access for the scan stage. Optional screenshots can be captured by setting `FLASHLOAN_ARB_SHOTS_DIR`.

## Project structure

| Path | Purpose |
| --- | --- |
| `app/` | Electron main process, preload, renderer, testnet backend and MetaMask bridge. |
| `src/` | Shared AMM maths, chain adapters, configuration, scanner and simulator. |
| `packages/core/` | Compatibility package surface for shared engine modules. |
| `packages/bot/` | Headless event observer and paper-only runtime interfaces. |
| `packages/desktop/` | Desktop package entry-point boundary. |
| `contracts/` | Solidity executor and local mock contracts. |
| `scripts/` | CLI, compilation, packaging, deployment and smoke tooling. |
| `test/` | Unit, integration, wallet bridge and EVM tests. |

## Desktop UI architecture and status

The Electron renderer is built with Vite and checked with TypeScript (`npm run renderer:build`, `npm run renderer:typecheck`). Electron still loads a local file and communicates through the existing narrow preload API; the renderer has no direct network access. CSS tokens define the dark-default and light palettes, typography, spacing, borders, motion, and responsive layouts. Inter, Vazirmatn, and Roboto Mono are bundled locally. Settings persist the theme, language, and 3D quality in renderer preferences; Persian mode currently translates the workspace shell and Routes 3D navigation and enables RTL, while most screen copy remains English.

Routes 3D is lazy-loaded as a separate Three.js chunk. It maps the latest scan’s reported tokens, flash-liquidity source, DEX pools, fees, and liquidity where available; failed or empty scans do not receive placeholder data. The 2D scan table remains the source for exact diagnostics. WebGL failure and the Off quality setting show a text fallback. The contract and transaction behavior are unchanged.

Current measured build output (Vite production build): main JavaScript 77.1 kB, route data adapter 1.9 kB, lazy Three.js route chunk 568.4 kB (139.9 kB gzip), CSS 37.5 kB (8.6 kB gzip), plus local font files. The route module loads only when Routes 3D is opened. Startup time, Electron process memory during scanning, and 3D frame rate have not yet been measured, so no FPS or memory target is claimed. Screenshot capture at 1366×768 and 1920×1080 is supported by the smoke harness via `FLASHLOAN_ARB_SCREENSHOT_SIZE` and `FLASHLOAN_ARB_SHOTS_DIR`.

Intentionally outstanding: a full Persian translation of every screen, reusable component-library/React migration, sortable/virtualized scan tables, chart and price-history screens, the liquidity-depth surface and price-gap heat map, and formal startup/RSS/FPS benchmarks. No realized-P&L or route-history data is fabricated to fill those gaps.

## License

See [LICENSE](LICENSE).
