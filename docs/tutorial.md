# Flashloan-Arb-Pro — From Zero to Professional

A complete, hands-on tutorial for the **Flashloan-Arb-Pro** research console: install it, run your first
flash-loan trade on **Base** (the default network) and on **Sepolia** testnet, scan live mainnet pools on
Base, Ethereum and Arbitrum One (plus the scan-only BSC/Polygon networks), watch for net-positive
opportunities with the read-only **Sniper**, read the 3D analytics, use the CLI, and finally work at a
professional level — extending configurations, verifying contracts, and understanding the risks.

> **Research and educational software only.** This project is not a production trading bot, not an
> audited contract, and not an investment product. Arbitrage is highly competitive: profitability is never
> guaranteed, quoted spreads can disappear before inclusion, and a reverted transaction still costs gas.
> Use a dedicated low-balance wallet, keep secrets out of logs/screenshots/source control, and never trade
> money you cannot afford to lose.

**Languages:** English | [فارسی](tutorial.fa.md) · [README](../README.md)

---

## Learning roadmap

| Level | You will learn | Where |
| --- | --- | --- |
| 0. Foundations | What a flash loan, AMM, route, premium and gas netting are | Section 1 |
| 1. Setup | Install, launch from source, build/run the packaged Windows app, configure appearance and RPC | Section 2 |
| 2. Trade beginner | Pick a trade network, connect MetaMask, deploy, preview and execute on Base (live) or practice the full flow with free tokens on Sepolia testnet | Section 3 |
| 3. Live research | Run read-only scans on Base, Ethereum, Arbitrum, BSC or Polygon, read the table correctly, cancel, filter, dry-run, analyze history and monitor net-positive edges with the Sniper | Section 4 |
| 4. Visual analytics | Route graph, price gaps, liquidity depth and accessible tables | Section 5 |
| 5. CLI operator | Paper simulator, live scan, Swap watch, liquidation scan, `real sniper`, dry run, deploy, guarded `--execute`, telemetry observer | Section 6 |
| 6. Professional | Scanner pipeline, safety architecture, extending venues/pairs, fork verification, operating checklists | Section 7 |
| Reference | Commands, environment variables, networks, glossary, troubleshooting | Section 8 |

---

## 1. Foundations

### 1.1 What Flashloan-Arb-Pro is

Flashloan-Arb-Pro is an **Aave V3 / Balancer V2 flash-loan arbitrage research console** for
Ethereum-compatible chains. It brings together these workflows plus one experimental utility:

| Workflow | What it does | Sends a transaction? |
| --- | --- | --- |
| **Desktop Trade** (Base by default; also Ethereum, Arbitrum One and Sepolia testnet) | Live balances, contract deploy, route preview and guarded flash-loan trades signed one at a time by your own MetaMask. Sepolia additionally has faucet mint and test-ETH wrap helpers. | **Yes** — on Base, Ethereum, Arbitrum One and Sepolia only, after you approve each transaction in MetaMask |
| **Desktop Live scan** | Read-only scan of configured DEX pools and lending liquidity; estimates two-swap pair routes, multi-hop cycle routes, gas and per-pair diagnostics. Dry runs and gas estimates can additionally simulate with `eth_call` when a contract address is configured via `CONTRACT_ADDRESS`. Includes the **Swap watch** card that streams decoded Swap events for the selected pairs and the **Liquidation scan** card that finds underwater Aave V3 accounts and estimates repay → seize economics (read-only, nothing is sent) | No |
| **Desktop Sniper** | Read-only detection loop over the selected network and pairs. Each cycle scans and keeps only opportunities positive after estimated gas; **Stage in Trade** prefills the Trade ticket on Base, Ethereum, Arbitrum One or Sepolia (disabled on scan-only BSC/Polygon) so you can preview and confirm manually in MetaMask | No — staging only prefills the ticket; nothing is sent without your MetaMask confirmation |
| **Desktop Routes 3D** | Visual exploration of the latest scan: route graph, price gaps, liquidity depth | No |
| **CLI simulator** | Deterministic local market scenario on a synthetic gap | No |
| **CLI `real scan` / `real sniper` / `real run` / `deploy`** | Live read-only scan and sniper detection loop, `eth_call` dry run, and (only with explicit opt-in) real deployment/broadcast. `real sniper` has no `--execute` flag | Only with `--execute` and every guard satisfied (never for `real sniper`) |
| **Headless observer (`bot observe`)** | Experimental WebSocket telemetry collector (blocks + pool events) | No — it never trades |

### 1.2 The five ideas you must understand first

1. **Flash loan.** You borrow an asset (for example WETH) from a lender without collateral, use it inside
   one transaction, and must repay the borrowed amount plus the lender's premium before the transaction
   ends. Aave V3's premium here is **5 bps = 0.05%**. When configured, Balancer V2 is also considered as a
   lender; its fee is read live from the Vault. If the transaction cannot repay, the whole transaction
   reverts atomically.
2. **Arbitrage route.** Flashloan-Arb-Pro models **one borrowed asset and two swaps across two
   pools** (for example: borrow WETH → swap WETH→USDC on Uniswap V2 → swap USDC→WETH on SushiSwap → repay
   the flash loan + premium). Profit is whatever borrowed asset remains after repayment. On top of that,
   every scan runs a **multi-hop cycle pass**: it walks the configured pairs as a graph and evaluates
   closed cycles of 3–4 hops that start and end on the borrowed asset (for example WETH → USDC → USDT →
   WETH, or WETH → USDC → cbBTC → WETH on Base). The Solidity contract accepts cycles of up to 8 legs,
   and the CLI can force one fixed cycle with `real run --route A,B,C,A`.
3. **AMMs and fees.** V2-style pools use the constant-product formula `x × y = k` and a fixed fee per venue
   (for example 0.30% for Uniswap V2, 0.25% for PancakeSwap V2, 0.20% for Biswap/ApeSwap). V3-style pools
   use discrete fee tiers (for example 0.01% / 0.05% / 0.30% / 1%) and are quoted through QuoterV2. Large
   orders move the price (price impact), so the optimal borrow size is usually **smaller** than the pool.
4. **Gas netting.** Gas is paid in the chain's native coin (ETH, BNB, POL). The scanner nets gas in the
   borrowed asset whenever it can price it there: 1:1 when the borrowed token **is** the wrapped native
   coin (WETH, WBNB, WPOL), or through a live DEX quote of the gas amount when the pair contains the
   wrapped native token and you borrow the other side (for example USDC in WETH/USDC). If that pricing is
   unavailable (pair without wrapped native, empty reserves, failed quote), profit stays **gross of gas**:
   the row is labelled **Profit before gas** and the Net after gas column shows a dash with "gas paid
   separately". Never treat "Profit before gas" as take-home profit.
5. **Simulation is not execution.** A scan is a block-pinned estimate. `eth_call` simulates against the
   current state and sends nothing. Only a signed transaction changes state — and by the time it is mined,
   the price gap may be gone. This gap between estimate and inclusion is where most beginner profits die.

### 1.3 How the pieces fit together

- **Electron desktop app** — chain access stays in Electron's main process behind a narrow preload API; the
  renderer never receives private keys and cannot make direct network requests (CSP `connect-src 'none'`).
- **Local wallet bridge** — Electron cannot talk to browser extensions directly. For Trade, the app starts
  a small local server on `127.0.0.1` (random port, per-session token) and opens a tiny page in your normal
  browser. The page URL fragment carries the expected chain (`#token=…&chain=<chainId>`), so the bridge
  asks MetaMask to switch to — or add — the selected trade network. That page forwards requests to
  MetaMask; you approve every action inside MetaMask. Keys never leave MetaMask and never enter this app.
- **CLI (`scripts/cli.js`)** — the same scanning and routing logic is available headlessly, plus the guarded
  real-execution path and deployment tooling.
- **Executor contract (`contracts/FlashLoanArbitrage.sol`)** — owner-gated Solidity contract with four swap
  entry points: Aave V3 legacy (V2-only) / advanced (V2+V3), and Balancer V2 legacy / advanced.

---

## 2. Install and launch

### 2.1 Requirements

- **Node.js 20 or later** and npm (Node 24 LTS is fine).
- Windows, macOS or Linux for the CLI and tests. The ready-made packaged desktop build is currently
  produced for **Windows**.
- A responsive **HTTPS RPC endpoint** for live scans (public defaults exist, but rate limits are common;
  a private RPC with failover URLs is strongly recommended for serious research).
- A WebSocket RPC endpoint only for the experimental `bot observe` command.
- **MetaMask browser extension** for the Trade workflow, using a normal desktop browser (Chrome, Edge,
  Brave or Firefox). Use a dedicated low-balance wallet for live networks (Base, Ethereum, Arbitrum One);
  never use a wallet holding funds you cannot afford to lose.

> On Windows PowerShell, if `npm` is blocked by execution policy, use `npm.cmd` as shown throughout this
> tutorial.

### 2.2 Option A — run from source (recommended for learning)

Open a terminal in the project folder:

```powershell
npm.cmd install
npm.cmd run compile
node scripts/cli.js help
npm.cmd run app
```

- `npm.cmd install` downloads dependencies.
- `npm.cmd run compile` compiles `FlashLoanArbitrage.sol` into `artifacts/FlashLoanArbitrage.json`; the app
  and CLI need this artifact for deployment, dry runs and `ArbExecuted` parsing.
- `node scripts/cli.js help` prints every CLI command and option.
- `npm.cmd run app` builds the renderer with Vite and opens Electron. The first build takes a few seconds;
  later launches are faster.

### 2.3 Option B — run or build the packaged Windows app

If a packaged build already exists, double-click:

```text
dist\Flashloan-Arb-Pro-win32-x64\Flashloan-Arb-Pro.exe
```

To rebuild it from source (Vite build + Electron packager):

```powershell
npm.cmd run package
```

Notes about the packaged app:

- It stores its state under Electron's user-data directory (`…\state` inside the app's user-data folder,
  typically under `%APPDATA%`; the exact folder is one click away with **Open state folder** in the app).
- It looks for an optional `.env` next to the executable, then in Electron's user-data folder.
- RPC settings, `.env` files and state never belong in Git. Never commit `.env`.

### 2.4 Your first launch — a 60-second tour

The window has three areas:

1. **Left sidebar**
   - **Workspace switcher:** `Trade` (Base · real trades via MetaMask), `Live scan`, `Sniper`
     (net-positive watch · manual staging), `Routes 3D`, `Activity`, `Wallet`. On first launch the app
     opens Live scan (or the last workspace you used); click **Trade** to deploy or trade, or **Sniper**
     to run the read-only opportunity detector.
   - **Network** selector (visible in scan/analysis workspaces): choose Base (default), Ethereum,
     BNB Smart Chain, Polygon, Arbitrum or Sepolia. It shows chain ID, gas token, DEX fees/fee tiers and
     the RPC endpoint (masked) for the selected network.
   - **Trade network** block (in the Trade workspace): the currently selected trade network, RPC host,
     block, gas price, Aave premium and configured pairs. The full selector sits at the top of the Trade
     workspace.
   - **Safety** note, **Settings** button and **Open state folder** button, plus the version/state path.
2. **Top bar** — workspace title/subtitle, a status pill (`Idle` / busy state) and, once loaded, the wallet
   box with your shortened account, the targeted trade network or bridge state, **Connect MetaMask** /
   **Reconnect** (or **Switch to Base** etc. when MetaMask is on another chain), **Forget** and
   **Bridge tab** buttons.
3. **Main workspace** — the contents of the selected workspace.

Open **Settings** and set your preferences:

| Setting | Values | Effect |
| --- | --- | --- |
| **Theme** | Dark / Light | Immediately switches the whole UI, including the settings dialog, tables, inputs, dropdowns and toast messages |
| **Language** | English / فارسی | فارسی enables RTL layout (sidebar and network selector included) and translates static and dynamic workspace copy across Trade, Live scan, Sniper, watch/liquidation, 3D and history while keeping symbols, addresses, numbers and status distinctions intact. A few runtime-only attribute tooltips remain in English. |
| **3D quality** | High / Balanced / Low / Off | Controls Three.js rendering cost in Routes 3D: High/Balanced run a short bounded intro and route-flow burst at up to 24 FPS (plus brief hover/selection tweens) and then stop drawing when idle; Low draws static frames with pixel ratio 1, no anti-aliasing and no environment map; Off shows the accessible data tables only |

The settings dialog also contains **Network RPC settings** (Section 4.7). Theme, language, 3D quality, the
selected workspace and network, and recent scan summaries persist between launches.

#### Visual tour (mock fixtures)

These screenshots come from the automated smoke harness. Wallet balances and on-chain values shown in
them are deterministic mock fixtures for visual QA — they are not live balances or trading results.

| Live scan · 1366×768 | Trade on Base · Persian RTL, light theme |
| --- | --- |
| ![Live scan dashboard](screenshots/scan-dashboard-1366.png) | ![Trade dashboard on Base in Persian RTL and light theme](screenshots/testnet-dashboard-fa-light-1366.png) |

| Routes 3D · 1366×768 | Price gaps · 1366×768 |
| --- | --- |
| ![Routes 3D route graph](screenshots/routes-3d-1366.png) | ![Price gaps visualization](screenshots/price-gaps-1366.png) |

| Liquidity depth · 1366×768 | Activity · 1366×768 |
| --- | --- |
| ![Liquidity depth visualization](screenshots/liquidity-depth-1366.png) | ![Activity timeline](screenshots/activity-1366.png) |

| Sniper feed · 1366×768 | Sniper feed · Persian RTL · 1366×768 |
| --- | --- |
| ![Opportunity sniper feed](screenshots/sniper-feed-1366.png) | ![Opportunity sniper feed in Persian RTL](screenshots/sniper-feed-fa-1366.png) |

### 2.5 Optional `.env` for CLI work and mainnet `eth_call` simulation

Copy the example file and fill in only what you need:

```powershell
Copy-Item .env.example .env
```

| Variable | Purpose |
| --- | --- |
| `RPC_URL` | Global mainnet RPC override (ignored by testnets). Comma-separated failover list supported. |
| `RPC_URL_<NETWORK>` | Per-network override: `RPC_URL_BASE`, `RPC_URL_ETHEREUM`, `RPC_URL_BSC`, `RPC_URL_POLYGON`, `RPC_URL_ARBITRUM`, `RPC_URL_SEPOLIA` |
| `CHAIN` | Default CLI network when `--network` is omitted (falls back to `base`) |
| `SCAN_TIMEOUT_MS` | Default per-pair live scan timeout (1,000–600,000 ms) |
| `BOT_WS_URL` | WebSocket endpoint for the experimental telemetry observer |
| `BOT_POOL_ADDRESSES` | Optional comma-separated pool addresses for `bot observe` |
| `BOT_STATE_DIR` | Optional observer state/log folder |
| `CONTRACT_ADDRESS` | Deployed executor address used for `eth_call` simulation and `eth_estimateGas` |
| `PRIVATE_KEY` | CLI-only signing key for explicitly enabled deployment/execution. Never put it in the desktop app, logs, screenshots or source control. |
| `CONFIRM_REAL` | Must be exactly `yes` to enable any CLI broadcasting (`deploy --execute`, `real run --execute`) |
| `PRIVATE_RPC_URL_<NETWORK>` | Optional private-submission RPC for `--execute`, e.g. `PRIVATE_RPC_URL_ETHEREUM` (or `PRIVATE_RPC_URL_1`). On Ethereum mainnet, Flashbots Protect is the built-in default. |

Where `.env` is read from:

- **CLI (`scripts/cli.js`)** — `.env` in the project root.
- **Desktop app from source** — `.env` in the project root.
- **Packaged desktop app** — `.env` next to the executable, then `.env` in Electron's user-data folder.

**RPC precedence:** CLI `--rpc` (or a saved desktop RPC for that network, see Section 4.7) → `RPC_URL`
(mainnets only) → `RPC_URL_<NETWORK>` → built-in public RPC. Multiple URLs are separated with commas; the
scanner checks chain IDs, masks secrets in output, and fails over after transient errors.

> Keep `CONFIRM_REAL` and `PRIVATE_KEY` unset while learning. Everything in Sections 3–5 works without
> them.

---

## 3. Guided Trade walkthrough — Base live and Sepolia testnet

**Goal:** execute a real flash-loan arbitrage transaction through the Trade workspace and read the
resulting P&L. Start on **Base** (the default trade network, live funds) or practise first on **Sepolia
testnet** (real blocks, worthless test ETH).

### 3.1 Choosing a trade network

The **Trade** workspace opens on **Base**. The **Trade network** selector at the top lists:

| Trade network | Chain ID | Type | Funds | In-app deploy & execute | Faucet / wrap helpers |
| --- | --- | --- | --- | --- | --- |
| **Base** (default) | 8453 | Live mainnet | Real ETH, USDC, cbBTC, cbETH, EURC | Yes | No — hidden on live networks |
| **Ethereum** | 1 | Live mainnet | Real ETH and configured ERC-20 tokens | Yes | No |
| **Arbitrum One** | 42161 | Live mainnet | Real ETH and configured ERC-20 tokens | Yes | No |
| **Sepolia Testnet** | 11155111 | Testnet | Worthless test ETH and test tokens | Yes | Faucet mint + wrap test ETH |

- **BNB Smart Chain and Polygon** are not offered for trading. They remain selectable in **Live scan** (and
  from the CLI) for read-only research, but the desktop backend refuses to deploy or execute on them.
- Each network keeps its own state file in the app state folder: `live-base.json`, `live-ethereum.json`,
  `live-arbitrum.json` and `testnet-sepolia.json`. Switching the trade network resets the view, the wallet
  connection state (the top bar asks you to switch MetaMask to the new chain) and the history table; past
  activity is reloaded from the matching file.
- This is **separate per-chain trading**, not cross-chain arbitrage: a route never spans two chains, and
  each network needs its own contract deployment and owner.
- On live networks the app shows an amber risk banner and hides faucet/wrap controls. The contract is
  unaudited and owner-gated, failed or reverted transactions lose real gas, and nothing here guarantees a
  profit.

Configured trade pairs: Base `WETH/USDC`, `WETH/CBBTC`, `USDC/CBBTC`, `WETH/CBETH`, `USDC/EURC`; Ethereum
`WETH/USDC`, `WETH/USDT`, `WETH/DAI`, `WETH/WBTC`, `WETH/LINK`, `WETH/UNI`, `WETH/CRV`, `USDC/USDT`;
Arbitrum One `WETH/USDC`, `WETH/USDT`, `WETH/WBTC`, `WETH/DAI`, `WETH/ARB`, `WETH/LINK`, `USDC/USDT`;
Sepolia `WETH/USDC`, `WETH/USDT`, `USDC/USDT`, `USDC/DAI`, `USDT/LINK`, `DAI/AAVE`. On every network the
flash-loan lenders are Aave V3 and Balancer V2 (the canonical Balancer Vault, offered when its live fee and
Vault liquidity are readable). On Base, venue coverage comes from Uniswap V2 plus the Uniswap V3 and
PancakeSwap V3 factories; SushiSwap has no usable Base deployment.

### 3.2 Live trade on Base (the default live flow)

> **Real funds warning.** Base is a live mainnet. Every transaction uses real ETH for gas and real tokens
> for the trade. The executor contract is unaudited and owner-gated. If the trade reverts you lose gas; if
> the price moves the route may not clear your floor. Never trade money you cannot afford to lose, and
> start with a dedicated low-balance wallet.

**Step 1 — Connect MetaMask on Base.**

1. Open **Trade** in the sidebar. The **Trade network** selector is already on **Base**, the banner is the
   amber live-network notice, and the wallet box shows `Base · chain 8453`.
2. Click **Connect MetaMask** (or **Open bridge tab**). The bridge tab opens with the expected chain in its
   URL fragment (`#token=…&chain=8453`) and its header shows the target chain.
3. In MetaMask approve the connection, the request to switch to **Base (chain 8453)**, and — if MetaMask
   does not know Base yet — the request to add it (chain id `0x2105`, RPC `https://base-rpc.publicnode.com`,
   explorer `https://basescan.org`).
4. Return to the app. The top bar shows your shortened address and `MetaMask · Base · bridge open`. If
   MetaMask is still on another chain the box shows `Chain <n> · switch to Base (8453)`; click the button
   to switch. Approval, deploy and execute are disabled for as long as the chain does not match.

The same flow works for **Ethereum** (chain 1) and **Arbitrum One** (chain 42161) — pick the network in the
**Trade network** selector first, then connect. Every request is still approved one at a time inside
MetaMask; the app never sees your seed phrase or private key.

**Step 2 — Fund the wallet with ETH and the tokens you want to route.**

On live networks the faucet column and the wrap box are hidden. The balances table shows your live native
ETH and each configured token (on Base: WETH, USDC, CBBTC, CBETH, EURC) with the tag `ERC-20 token` or
`Wrapped native`. If the wallet has no ETH for gas, an amber funding notice explains that every
transaction — including failed or reverted ones — costs real gas. Send ETH (and any tokens you need) to
the account on that chain, then press **Refresh**. Trading tokens must already be in the wallet; the app
never swaps them for you outside the arbitrage transaction.

**Step 3 — Deploy the executor contract.**

In the **FlashLoanArbitrage contract** card click **Deploy contract**:

- Before asking you to pay gas, the app checks `PoolAddressesProvider.getPool()` against the configured
  Aave Pool for that chain, checks that every enabled router (on Base: Uniswap V2, Uniswap V3 and
  PancakeSwap V3) has contract code, and checks that the wallet holds the native coin for gas.
- One MetaMask transaction creates the contract (the `to` field is empty). The constructor receives the
  Aave **PoolAddressesProvider** and the whitelist of all enabled routers; the deployer becomes the
  **owner** — the only address allowed to call the execution functions, `sweep` and `sweepNative`.
- After the receipt, the app verifies the deployment on-chain: code exists, `owner()`, `POOL()` and
  `ADDRESSES_PROVIDER()` match your account and the chain configuration, and `isRouterAllowed(router)` is
  true for every enabled router (`DEX routers whitelisted: 3 of 3 allowed`). The badge changes to
  **Verified on-chain** and **View on explorer** opens Basescan (or Etherscan / Arbiscan). An unverifiable
  deployment is never treated as successful.
- The deployment is stored in that network's state file only. Deploying on Base does not deploy anything
  on Ethereum, Arbitrum One or Sepolia — each chain needs its own deployment.

**Step 4 — Preview a route with `eth_call`.**

Scroll to the **Flash-loan arbitrage ticket — Base** card (the heading follows the selected trade network):

| Field | Meaning | Recommended for the first try |
| --- | --- | --- |
| **Pair** | Market on the selected chain to evaluate | `WETH/USDC` |
| **Borrow asset** | Which token to flash-borrow. `Both directions (auto)` evaluates both sides of the pair; the list also lets you pin a single token. | `Both directions (auto)` |
| **Borrow amount** (optional) | Fixed borrow size. Leave empty to let the optimizer choose the best size. | leave empty |
| **Max borrow** (optional) | Upper bound for the optimizer (also capped by the selected lender's live flash-loan capacity). | leave empty |
| **Min profit** (required, > 0) | Minimum profit in the borrowed token that the contract will accept **after** repaying the flash loan + premium. Enforced on-chain and included in the preview simulation. | a small positive number, e.g. `0.0001` for WETH or `0.01` for USDC — below the profit you expect |

Press **Preview route (eth_call)**. The app re-reads the live pools, chooses the lender (Aave V3, or
Balancer V2 when its live fee and Vault liquidity give the better route), optimizes the borrow size and
simulates the matching contract call against the contract deployed on that chain. Nothing is sent and no
MetaMask popup appears. The result grid shows the same fields as on Sepolia (route, borrow amount,
expected net profit before gas, **net after gas**, flash premium, gas estimate, swap-leg outputs,
min-profit guard, network/block and the contract simulation result).

> **Live networks require a positive estimate after gas.** The preview must show a positive **net after
> gas** — and the gas cost must be priceable in the borrowed asset (1:1 for wrapped native, or through a
> live DEX quote on the pair). If the app cannot convert gas into the borrowed token, or the estimate after
> gas is zero or negative, **Execute via MetaMask** stays disabled and the backend refuses to send even if
> the gross spread is positive.

**Step 5 — Execute via MetaMask.**

Once a valid preview is on screen, press **Execute via MetaMask**. The confirmation summary shows the
chain, pair, borrow amount, route, simulated profit, expected net profit before gas, estimated net after
gas, min-profit guard and gas estimate. At send time the app re-checks the route, contract owner, Aave
Pool / provider, router whitelist, `eth_call` simulation, positive simulation profit, positive net after
gas and wallet gas balance. If anything fails, nothing is sent. Confirm exactly one MetaMask transaction.
Inside the transaction the contract borrows from the chosen lender, swaps through the whitelisted routers,
repays `amount + premium`, checks `profit >= minProfit` atomically and forwards the profit (in the borrowed
token) to the owner wallet. A reverted transaction rolls back the trade but still costs real gas on Base.

**Step 6 — Read the P&L dashboard and history.**

The dashboard works exactly like the Sepolia one described below, with real values: **Realised P&L** comes
only from `ArbExecuted` events in confirmed receipts, **Gas spent** is summed in the chain's native coin
(ETH on Base, Ethereum and Arbitrum One), **Wallet balance** is the native balance on that chain, and the
history table links every transaction to Basescan, Etherscan or Arbiscan. History is stored per network in
`live-base.json` / `live-ethereum.json` / `live-arbitrum.json`.

#### Live checklist (Base, Ethereum, Arbitrum One)

- [ ] **Trade network** shows the intended chain and the wallet box shows `MetaMask · Base · bridge open`
      (or Ethereum / Arbitrum One); the address is the owner account.
- [ ] Wallet holds real ETH for gas and the tokens you plan to route.
- [ ] Contract deployed and verified on that chain (owner, Aave Pool, provider and every router allowed).
- [ ] Min profit is > 0; preview succeeded with a positive **net after gas**; inputs untouched since the
      preview.
- [ ] You understand that a failed or reverted transaction loses real gas, the contract is unaudited and
      owner-gated, and nothing guarantees a profit.

### 3.3 Guided Sepolia testnet walkthrough (practice)

**Goal:** practise the full workflow on the Sepolia testnet — real blocks, real gas in worthless test ETH,
zero real money. Select **Sepolia Testnet** in the **Trade network** selector: the banner turns blue, the
faucet column and wrap box appear, and the app loads the separate `testnet-sepolia.json` state.

> Each network keeps its own deployment and history. A contract deployed on Base is not used on Sepolia —
> deploy again on Sepolia (and vice versa).

Configured Sepolia pairs are `WETH/USDC`, `USDC/USDT`, `USDC/DAI`, `USDT/LINK` and `DAI/AAVE`, using
Uniswap V2 and SushiSwap pools. The configuration also lists Uniswap V3 fee tiers on Sepolia, so scans and
route searches can quote active V3 pools when available. Flash-loan liquidity comes from Aave V3 (and
Balancer V2 when its fee and Vault liquidity are available).

> On Sepolia the legacy behaviour is kept: a route whose gas cannot be priced in the borrowed token can
> still be executed after preview. On live networks that is refused.

#### Sepolia Step 1 — Connect MetaMask through the local bridge

1. Install the MetaMask browser extension and create/import a wallet you use for testing. Never use a
   wallet holding real funds for experiments.
2. In the app, open **Trade** in the sidebar, choose **Sepolia Testnet** in the **Trade network** selector,
   and click **Connect MetaMask** (or **Open bridge tab**). If MetaMask is still on Base, the wallet box
   shows `Chain 8453 · switch to Sepolia (11155111)` — use the connect/switch button.
3. A new tab opens in your default browser at a local `127.0.0.1` address with `&chain=11155111` in its
   fragment. This is the **wallet bridge**. Keep it open while you use Trade.
4. In MetaMask, approve the connection request and the request to switch to **Sepolia (chain 11155111)**.
   If Sepolia is not in MetaMask yet, the bridge asks MetaMask to add it.
5. Return to the app. The top bar should show your shortened address (for example `0x7a3F...2345`) and
   `MetaMask · Sepolia · bridge open`.

Useful controls:

- **Bridge tab** / **Open bridge tab** reopens the local bridge page if you closed it.
- **Forget** disconnects the app's view of the wallet (you can reconnect later).
- **Reconnect** re-runs the connection flow; **Switch to Sepolia** appears if MetaMask is on another chain.
- The app never sees your seed phrase or private key: every request must be approved in MetaMask.

#### Sepolia Step 2 — Get Sepolia ETH for gas

The app shows a funding notice if your wallet has no Sepolia ETH. Use the faucet links in that notice or in
the Trade banner — **Alchemy Sepolia faucet**, **Google Cloud Sepolia faucet** and **Aave testnet
faucet** — or the **Open faucet** button next to ETH in the balances table. (The banner also links
to **Etherscan Sepolia** for the block explorer.) Claim a small amount, then press **Refresh** in the
**Balances & testnet faucet** card. Gas on Sepolia costs a fraction of a cent in test ETH.

#### Sepolia Step 3 — Mint test tokens and wrap WETH

In **Balances & testnet faucet**, each asset row shows your live balance and an action in the **Faucet**
column: `Mint 1000` / `Mint 0.5` / `Mint 100` / `Mint 10` buttons for mintable Aave test tokens, `Open
faucet` for native ETH, and `Wrap below` for WETH.

| Asset | How to get it | Row action |
| --- | --- | --- |
| Sepolia ETH | External faucet — pays gas | `Open faucet` |
| WETH | Wrap test ETH in the **Wrap Sepolia ETH → WETH** box (WETH cannot be minted) | `Wrap below` |
| USDC | Aave faucet mint: 1,000 per mint transaction | `Mint 1000` |
| USDT | Aave faucet mint: 1,000 per mint transaction | `Mint 1000` |
| DAI | Aave faucet mint: 1,000 per mint transaction | `Mint 1000` |
| WBTC | Aave faucet mint: 0.5 per mint transaction | `Mint 0.5` |
| LINK | Aave faucet mint: 100 per mint transaction | `Mint 100` |
| AAVE | Aave faucet mint: 10 per mint transaction | `Mint 10` |

Every faucet mint and wrap is a real Sepolia transaction and needs a MetaMask confirmation plus a little
test ETH for gas. After each confirmation press **Refresh** until the balance updates. For the classic
first route (`WETH/USDC`), you need **WETH** and enough Sepolia ETH for gas; minting USDC is optional but
helpful for testing the other direction and other pairs. WBTC is not used by any configured Sepolia pair,
so you can skip it.

To wrap: enter an amount in **Amount (ETH)** (for example `0.05`) and click **Wrap ETH**. The box calls the
WETH deposit with that amount of test ETH as `value`.

#### Sepolia Step 4 — Deploy the executor contract

In the **FlashLoanArbitrage contract** card click **Deploy contract**:

- One MetaMask transaction creates the contract on Sepolia (the `to` field is empty — a contract
  creation). Approve it and wait for mining.
- The constructor receives the configured Aave **PoolAddressesProvider** and the whitelist of all enabled
  Sepolia routers (Uniswap V2, SushiSwap and Uniswap V3); the deployer becomes the contract **owner** —
  the only address allowed to call the execution functions, `sweep` and `sweepNative`.
- Before asking you to pay gas, the app checks `PoolAddressesProvider.getPool()` against the configured
  Sepolia Pool, checks that every enabled router has contract code, and refuses to deploy on a mismatch or
  if the wallet has no Sepolia ETH.
- After the receipt, the app verifies the deployment on-chain: the code exists and the contract's
  `owner()`, `POOL()`, `ADDRESSES_PROVIDER()` and `isRouterAllowed()` for every enabled router are read
  back and compared with your account and the Sepolia configuration. The badge changes from `Not deployed`
  to **Verified on-chain**, and **View on explorer** opens Etherscan Sepolia. A deployment that cannot be
  verified is not treated as successful.
- If your wallet has no Sepolia ETH, deployment fails before sending. If the Pool or router checks fail,
  the app refuses to send.

> If you later switch to a different MetaMask account, that account is not the owner of this contract.
> Deploy a new contract from the new account (or continue with the original owner account).

#### Sepolia Step 5 — Preview a route with `eth_call`

Scroll to the **Flash-loan arbitrage ticket — Sepolia** card. Fill in:

| Field | Meaning | Recommended for the first try |
| --- | --- | --- |
| **Pair** | Sepolia market to evaluate | `WETH/USDC` |
| **Borrow asset** | Which token to flash-borrow. `Both directions (auto)` evaluates both sides of the pair; the list also lets you pin a single token. | `Both directions (auto)` |
| **Borrow amount** (optional) | Fixed borrow size. Leave empty to let the optimizer choose the best size. | leave empty |
| **Max borrow** (optional) | Upper bound for the optimizer (also capped by the selected lender's live flash-loan capacity). | leave empty |
| **Min profit** (required, > 0) | Minimum profit in the borrowed token that the contract will accept **after** repaying the flash loan + premium. Enforced on-chain and included in the preview simulation. | a small positive number, e.g. `0.0001` for WETH or `0.01` for USDC — below the profit you expect |

> **Auto vs. fixed loan size — and what “maximum” means**
>
> - **Auto (default):** leave **Borrow amount** empty. The optimizer searches sizes up to the ceiling
>   and picks the one with the **highest expected net profit** after DEX fees and the flash premium —
>   not the maximum available loan.
> - **Fixed:** enter **Borrow amount** to evaluate that exact size. With **Borrow asset** left at
>   `Both directions (auto)`, the amount is in the pair's base token (for `WETH/USDC`, WETH). If no
>   available lender can supply it, or it exceeds **Max borrow**, the app reports no route; it never
>   shrinks the amount to fit.
> - **Max borrow** is only an upper bound. The effective ceiling is the smaller of your value and the
>   lender's live flash liquidity (Aave V3 aToken liquidity, or the Balancer V2 Vault balance when
>   Balancer is offered). Leave it empty to use the live liquidity.
> - **There is no “borrow the maximum” button.** To test the largest possible loan, pin the borrowed
>   token, leave **Max borrow** empty, and enter the live **Flash liquidity** shown in Live scan as
>   **Borrow amount**. Borrowing near that ceiling is usually unprofitable or reverts because of price
>   impact — and a reverted transaction still costs gas.

Press **Preview route (eth_call)**. The app re-reads the live pools, optimizes the borrow size across the
configured pools for that pair (Uniswap V2, SushiSwap and configured Uniswap V3 fee tiers), chooses the
flash-loan provider automatically (Aave V3, or Balancer V2 when its live fee and Vault liquidity give the
better route) and simulates the matching contract call (`executeArbitrage` for Aave-funded V2-only
routes, `executeArbitrageAdvanced` when a V3 leg is used, or `executeArbitrageBalancer` /
`executeArbitrageAdvancedBalancer` when Balancer funds the loan) against your deployed contract. Nothing
is sent; no MetaMask popup appears.

The result banner and grid show:

- the status banner — for example **Best route is profitable after gas**, **Best route does not cover
  gas**, **Route found — profit before gas (gas paid separately)**, **Best route loses money before gas**,
  **No profitable route right now**, or **On-chain simulation reverted** (with a revert reason);
- the route (DEX → DEX), borrow amount, expected net profit before gas, net after gas (or `—` when gas
  could not be priced in the borrowed token), flash premium and percentage, gas estimate, swap-leg
  outputs, the contract min-profit guard, network/block and the contract simulation result (simulated
  profit or failure reason).

Because the preview passes your **Min profit** into the simulated call, it also proves right now that the
route would clear your floor. If the route yields less than Min profit, the simulation reverts and the
banner says **On-chain simulation reverted** — lower the floor or wait for a different block. Any change
to the pair, borrow asset, amounts or Min profit invalidates the preview and requires a new one.

**When is `Execute via MetaMask` enabled?** Only when all of these hold:

- MetaMask is connected and on Sepolia (on live networks: on the selected trade chain);
- the deployed contract exists, is owned by the connected account, and its provider/pool match the chain
  (on live networks every enabled router must also report `isRouterAllowed = true`);
- the preview is a route (not "no opportunity") and its `eth_call` contract simulation succeeded with a
  positive simulated profit and positive expected net profit;
- Min profit is > 0, and net after gas is not known to be negative — **on live networks net after gas must
  be known and strictly positive**;
- the inputs have not changed since the preview.

If the contract is not deployed yet, the preview falls back to a local AMM estimate without contract
simulation, and execution stays disabled.

#### Sepolia Step 6 — Execute via MetaMask

Once a valid preview is on screen, press **Execute via MetaMask**. The app shows a confirmation summary
(pair, borrow, route, simulated profit, expected net profit, min-profit guard, gas estimate), then
re-checks the route, owner, simulation and gas balance at send time — if the opportunity disappeared or
the simulation fails, nothing is sent. Confirm in MetaMask. What happens inside the transaction:

1. The contract starts a flash loan for the borrowed asset and amount from the selected lender: Aave V3
   `flashLoanSimple` (premium 0.05% in this configuration) or a Balancer V2 Vault flash loan (fee read
   live).
2. The lender sends the funds and calls the contract's callback (`executeOperation` for Aave,
   `receiveFlashLoan` for Balancer). The contract verifies the caller is the expected lender (Aave Pool or
   the canonical Balancer Vault), that the callback belongs to its own in-flight request (only the owner
   can start it; for Aave the initiator must be the contract), and that the callback parameters match the
   request.
3. Swap 1 sends the borrowed asset through the first whitelisted router; Swap 2 swaps the other token
   back through the second router. Both paths enforce a swap deadline. Legacy V2-only routes have no
   per-leg minimum output (the final atomic `minProfit` check bounds the trade), while advanced routes
   with a V3 leg carry a slippage-protected `amountOutMin` on each leg.
4. The contract repays the lender `amount + premium` (approving Aave to pull it, or transferring it back
   to the Balancer Vault) and checks that the remaining profit is **≥ min profit**.
5. If the check fails, the whole transaction reverts atomically — swaps and flash loan are rolled back,
   no profit is forwarded, and you only lose gas. If it succeeds, the profit (in the borrowed token) is
   forwarded to the owner wallet and `ArbExecuted` is emitted. Any pre-existing contract balance is
   untouched and can only be recovered by the owner via `sweep(token)` / `sweepNative()`.

The app waits for the receipt, parses `ArbExecuted` from the confirmed transaction and updates the
dashboard. A rejected MetaMask request is recorded as failed (`Not sent` in the activity table); a mined
revert is recorded as reverted — both are tracked separately from confirmed trades.

#### Sepolia Step 7 — Read the P&L dashboard

- **Realised P&L** — cumulative realised profit in the primary profit token from confirmed `ArbExecuted`
  events only, never from simulated numbers. Pending, reverted and rejected transactions are shown
  separately.
- **Confirmed trades** — arbitrage transactions that have been mined (successful + reverted), with a
  sub-line for successful, reverted and pending counts.
- **Gas spent** — `gasUsed × effectiveGasPrice` summed from confirmed receipts of **all** app transactions
  (deploy, faucet mints, wraps and trades), in Sepolia ETH; the sub-label says how many confirmed
  transactions are included.
- **Wallet balance** — your Sepolia ETH balance (test ETH has no real value).
- **Cumulative realised P&L** chart — realised token profit after each confirmed arbitrage, with
  per-asset totals.
- **On-chain activity** table — every transaction the app asked MetaMask to sign (deploy, faucet mint,
  wrap, arbitrage) with when, type, details, status, realised P&L, gas fee and a transaction/explorer
  link.

There are no USD figures on Sepolia: test tokens are worthless. A confirmed positive P&L here proves you
understand the mechanics; it does **not** mean the same route is profitable on mainnet.

#### Sepolia Step 8 — Explore Activity and Wallet workspaces

- **Activity** (subtitle **Transaction history**) shows the recorded history of the selected trade network
  as a timeline (Sepolia while Sepolia is selected; Base, Ethereum or Arbitrum One after switching the
  trade network). Use **Search activity**, filter by **Status** (All statuses / Confirmed / Pending /
  Reverted / Failed) and click **Export CSV** to save the currently visible rows as
  `flashloan-arb-pro-activity.csv` (the button is disabled when no rows match).
- **Wallet** shows the **Account** card (connection badge, full address, **Copy address**, **Open Trade**,
  chain ID) and the **Balances** card from the latest snapshot of the selected trade network. When
  disconnected it says so, shows `No account connected.` and disables copying.

#### Beginner checklist for Sepolia testnet

- [ ] MetaMask connected, bridge tab open, network is Sepolia (`11155111`).
- [ ] Some Sepolia ETH for gas; WETH wrapped from test ETH.
- [ ] Contract deployed and verified as owned by the connected account.
- [ ] Min profit is a positive number; preview succeeded (the Contract row shows `eth_call simulation succeeded`)
      before clicking Execute.
- [ ] Inputs unchanged since the preview; transaction confirmed in MetaMask and shown as Confirmed in
      On-chain activity.

---

## 4. Live scan — read-only mainnet & L2 research

### 4.1 What it is

The **Live scan** workspace reads live pool reserves, Aave/Balancer flash liquidity and gas price from an
RPC, then estimates the best flash-loan route for each selected pair in **both borrow directions**
(unless you pin one), followed by a **multi-hop cycle pass** over every pair it fetched (for example
WETH → USDC → USDT → WETH). It is strictly **read-only**: no private key, no signing, no
broadcasting. If a contract address is configured via `CONTRACT_ADDRESS`, dry runs and gas estimates can
additionally simulate with `eth_call` / `eth_estimateGas`.

Configured Live scan networks and venues:

| Network | V2 venues (fee) | V3 venues (fee tiers) | Pairs |
| --- | --- | --- | --- |
| Ethereum | Uniswap V2 (0.30%), SushiSwap (0.30%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%), PancakeSwap V3 (0.01% / 0.05% / 0.25% / 1%) | WETH/USDC, WETH/USDT, WETH/DAI, WETH/WBTC, WETH/LINK, WETH/UNI, WETH/CRV, USDC/USDT |
| BNB Smart Chain | PancakeSwap V2 (0.25%), Biswap (0.20%), SushiSwap (0.30%), ApeSwap (0.20%) | PancakeSwap V3 (0.01% / 0.05% / 0.25% / 1%), Uniswap V3 (0.01% / 0.05% / 0.30% / 1%) | WBNB/USDT, WBNB/USDC, WBNB/BTCB, WBNB/ETH, WBNB/CAKE, USDC/USDT |
| Polygon | QuickSwap (0.30%), SushiSwap (0.30%), ApeSwap (0.20%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%) | WPOL/USDC, WPOL/USDT, WPOL/WETH, WPOL/WBTC, USDC/USDT |
| Arbitrum | SushiSwap (0.30%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%), PancakeSwap V3 (0.01% / 0.05% / 0.25% / 1%) | WETH/USDC, WETH/USDT, WETH/WBTC, WETH/DAI, WETH/ARB, WETH/LINK, USDC/USDT |
| Base (default) | Uniswap V2 (0.30%) | Uniswap V3 (0.01% / 0.05% / 0.30% / 1%), PancakeSwap V3 (0.01% / 0.05% / 0.25% / 1%) | WETH/USDC, WETH/CBBTC, USDC/CBBTC, WETH/CBETH, USDC/EURC |

- **Base is the default network** for the Live scan selector, the Trade workspace, the CLI and `CHAIN` when
  unset.
- **Sepolia** is configured too: Uniswap V2 (0.30%) and SushiSwap (0.30%), Uniswap V3 (0.01% / 0.05% /
  0.30% / 1%) and pairs `WETH/USDC`, `WETH/USDT`, `USDC/USDT`, `USDC/DAI`, `USDT/LINK`, `DAI/AAVE`. It can
  be selected in Live scan, is the testnet option in the Trade workspace, and is available from the CLI
  with `--network sepolia`.
- **BSC and Polygon** are scan-only: they remain in the Live scan network selector and CLI for read-only
  research, but are not listed as trade networks and are rejected by the desktop backend for deployment
  or execution.
- The **USDC/USDT** pairs (and `WETH/USDT` on Sepolia) are *bridge pairs*: they close a wrapped-native
  triangle such as WETH → USDC → USDT → WETH so the multi-hop cycle pass has a route to evaluate. On Base
  the cycle is WETH → USDC → CBBTC → WETH. On Base the flash-loan lenders are Aave V3 **and** Balancer V2
  (the canonical Vault is deployed on Base; 0% fee at verification). SushiSwap has no usable Base
  deployment, so its venue coverage is Uniswap V2 plus the two V3 factories.
- Mainnets apply a **$10,000 minimum pool liquidity** floor by default (`minPoolLiquidityUsd`). Pools
  below it are reported as filtered and excluded from route search, so a listed venue may contribute no
  pool on a thin pair. Sepolia sets the floor to `0` because testnet liquidity is thin.
- Disabled venues kept for auditability: ShibaSwap (Ethereum), BakerySwap (BSC), Camelot (Arbitrum,
  non-standard router). They stay listed with `enabled: false` and a `disabledReason`.
- Most mainnet pairs contain the wrapped native token (`WETH`/`WBNB`/`WPOL`), which lets the scanner price
  gas either 1:1 (when you borrow the wrapped native token) or through a live DEX quote (when you borrow
  the other token). The stablecoin bridge pairs do not, so pair profit there is reported **before gas**;
  multi-hop cycles always borrow the wrapped native token, so gas nets 1:1 for them.

### 4.2 Run your first scan

1. Click **Live scan** in the sidebar.
2. Select the **Network** (Base by default; Ethereum, Arbitrum, BSC, Polygon and Sepolia are also listed).
   Check the metadata below the selector: chain ID, gas token, DEX fees and fee tiers, and the active RPC
   (masked).
3. In the **Live scan — both borrow directions** card, pick **Pairs** by clicking the chips (or **All** /
   **None**). Only the first pair is selected by default; start with one liquid pair such as `WETH/USDC`
   so the first scan finishes quickly.
4. Optionally adjust:
   - **Borrow asset** — default `Both directions (auto)`; pinning a token restricts the scan to borrowing
     that token (only tokens of the selected pairs are listed).
   - **Max borrow** — cap the flash-loan size (human units of the borrowed asset, e.g. WETH). The scan
     still auto-optimizes the size; it never borrows the cap just because you set it. Live scan has no
     fixed-amount field — use **Dry run** or the Trade ticket (on Base, Ethereum, Arbitrum One or Sepolia)
     to test an exact size.
   - **Min pool TVL** — override the USD floor (network default when empty).
   - **Pair timeout** — seconds per pair, 1–600; default 120. A slow public RPC may need more time.
5. Press **Scan live pools**. Progress is shown with a live status line and a **Cancel scan** button.
6. When it finishes, read the KPI cards and the results table (below). You can press **Dry run** at the
   end of any row to simulate that pair separately.

### 4.3 Read the dashboard panels

- **Markets scanned** — number of pairs/markets evaluated, with the block number the snapshot was pinned
  to.
- **Pools evaluated** — number of pools loaded, with the count of pool read errors.
- **Routes after gas** — number of rows whose status is **Profitable after gas** (gas was priced in the
  borrowed asset and net profit after gas is positive), with **Candidates with a plan** counting rows
  that have any executable route plan (even if it is not profitable after gas).
- **Scan duration** — wall-clock duration, with main-process CPU time.
- **Market overview** — observed spot-price gaps across the latest scan (top rows by absolute gap). A
  spot gap is **not** an executable route: fees, price impact and gas can erase it.
- **Risk & resource controls** — block-pinned snapshot, V3 quotes capped at 8 concurrent requests, live
  execution unavailable in this workspace, plus Electron main-process RSS and heap change during the
  scan.

### 4.4 Read the results table correctly

Columns: **Pair**, **Borrow**, **Route**, **Status**, **Flash liquidity**, **Pool gap**, **Profit before
gas**, **Net after gas**, and a blank action column holding the **Dry run** button.

Key rules:

- **Both directions are evaluated by default.** Borrowing the base token and borrowing the quote token
  can produce different optimal sizes. The **Borrow asset** selector lists only tokens belonging to the
  selected pairs, with `Both directions (auto)` first.
- **Profit before gas** is the expected gain in the borrowed token after both swaps and after repaying
  the flash loan plus its premium, but **before gas**.
- **Net after gas** is computed whenever the scanner can price gas in the borrowed asset: 1:1 for the
  wrapped native coin (WETH, WBNB, WPOL), or via a live DEX quote on the pair's pools for the other token
  (e.g. USDC in WETH/USDC). When gas was priced, the status is green **Profitable after gas** or red
  **Loss after gas**. When gas could not be priced, the row shows amber **Profit before gas** (if
  swaps + premium were positive) or red **Loss before gas**, and the Net after gas cell shows `—` with
  "gas paid separately in ETH/BNB/POL".
- **Statuses** you may see: `Profitable after gas`, `Profit before gas`, `Loss before gas`,
  `Loss after gas`, `No edge` (pools agree after fees, or no size is profitable after the flash premium
  and DEX fees), `Scan incomplete` (a pair failed, or the pool set was partial), and
  `<status> · partial scan` when a row has a plan but some pools failed to load. Failed pairs are never
  counted as "No edge"; their failure reason is shown in the row.
- **Cycle rows.** When the multi-hop pass finds a cycle that beats the flash + DEX fees, an extra row is
  appended after the pair rows: the Pair column shows the full path (e.g. `WETH → USDC → USDT → WETH`),
  the row is marked as a multi-hop cycle with its hop count, and its **Dry run** simulates the whole leg
  list through the contract's advanced entry point. Cycles always borrow the wrapped native token, so gas
  nets 1:1 for them. When no cycle beats the fees, no cycle row appears and the scan summary reports how
  many candidate cycles were checked — the normal result on efficient markets.
- **A dusty or zero gap is normal** on major mainnet pools — arbitrage is competitive and large pools are
  usually aligned within fees and gas. On mainnet, `No edge` is the normal result.
- **Reading the fine print:** the static "How to read the numbers" card in the app describes the
  conservative wrapped-native rule. The row labels and the Dry run breakdown are authoritative: if
  **Net after gas** shows a number, gas was priced in the borrowed asset; if it shows `—`, it was not.

Below the table you can **Filter pairs**, **Sort by** (original order, pair, gap highest first, status)
and page through results in blocks of 250 rows (the table is virtualized for large scans).

### 4.5 Cancelling, partial results and history

- **Cancel scan** stops the run; completed pairs stay visible and the remaining work is cancelled.
  Cancellation is cooperative — a pair already in flight may still finish.
- **Historical analytics** lists recent scan summaries saved locally on this device (up to the latest 20;
  the badge shows how many are saved). These are estimates, not execution records, and they are stored in
  the desktop app's local profile, not in a database.
- Scan results are not financial advice and not a promise of execution.

### 4.6 Dry run (optimise one route)

The **Dry run — optimise a route** card at the bottom of Live scan:

1. Choose **Pair**, **Borrow asset** (`Both directions (auto)` or a specific token), optional **Borrow
   amount** (empty = optimizer chooses the size; a value is evaluated exactly and is not reduced to fit
   the cap) and optional **Max borrow**.
2. Press **Dry run** — or use the **Dry run** button on any scan row to prefill the pair.
3. The app finds the best size and estimates the route, showing a banner (profitable after gas, profit
   before gas / gas paid separately, does not cover gas, loses money before gas, or no profitable route
   right now) and a grid of route, borrow amount, expected net profit (before gas), net after gas,
   flash premium, gas estimate, swap-leg outputs, network/block and contract status. If a deployed
   contract address is configured via `CONTRACT_ADDRESS` in `.env` (with bytecode on that network), it
   also simulates the contract call via `eth_call` and reports the simulated profit or revert reason.
   Without it, you get the local AMM estimate only — nothing is ever signed or sent.

### 4.7 Network RPC settings (desktop)

Open **Settings** → **Network RPC settings**:

1. Pick the **Network** (all configured networks, including Sepolia).
2. Enter one or more RPC URLs, comma-separated for failover. Only `https://` URLs are accepted (plain
   `http://` only for `localhost`, `127.0.0.1` or `[::1]`).
3. Click **Test RPC** to validate the chain ID, measure latency and read the latest block (if the field
   is empty, the saved RPC for that network is tested).
4. Click **Save RPC**. The URL is stored per network in `rpc-settings.json` inside the app state folder
   (file mode `0600`) and is masked everywhere in the UI. Entering a new value replaces the saved one;
   the field is cleared after saving.
5. To return to the default RPC, close the app, open **Open state folder**, and remove that network's
   entry from `rpc-settings.json` (or delete the file to reset all networks).

The saved RPC is used by the desktop **Live scan** for that network and takes priority over `.env` and
the built-in default there. The CLI does not read `rpc-settings.json` (use `--rpc` or `RPC_URL_<NETWORK>`).
Desktop Trade reads and Dry run currently resolve their RPC from `.env` / built-in defaults rather than
from this per-network setting.

### 4.8 Swap watch (live event feed)

The **Swap watch — live DEX events** card streams decoded Swap events for the pools of the pairs you
selected (the same pair checkboxes as the scan):

1. Select at least one pair and press **Start watching**. The app discovers every enabled V2 and V3
   pool of those pairs (no liquidity floor — the feed reports what exists) and starts polling
   `eth_getLogs` over HTTP every 4 seconds.
2. Each swap appears as a row: time, pair, venue, direction (`WETH → USDC`), human amounts, block and
   transaction hash. The status row shows network, pools, swap count, last block and failures.
3. Press **Stop watching** to end the feed. The watcher also stops when you change network (its pools
   belong to the previous chain) or after consecutive RPC failures (circuit breaker).

Read-only by design: nothing is signed or sent, the feed does not estimate profit, and a swap on screen
is not an opportunity. Events can arrive late or be re-read across a short reorg; duplicates are removed
per transaction and log. The equivalent CLI command is `real watch` (see section 6.4).

### 4.9 Liquidation scan (read-only Aave V3)

The **Liquidation scan — Aave V3, read-only** card finds accounts that Aave would consider liquidatable
and estimates what a liquidation could yield. It never sends anything.

1. Optionally paste a single **Account** (`0x…`); leave it empty to discover candidates from Pool
   activity events (`Supply` / `Borrow` / `Withdraw` / `Repay` / `LiquidationCall`) over the block
   **Window**.
2. Set **Min health factor** (default `1.0`, i.e. only positions Aave itself would treat as
   liquidatable), the **Window** in blocks (default 3000) and **Max candidates** (default 100), then
   press **Run scan**.
3. Each row shows the account, health factor, collateral and debt in USD, the best repay → seize pair
   (debt token, collateral token, eMode badge and extra pairs in parentheses) and the estimated bonus
   before gas. Positions are sorted by health factor, the tightest first.

How the numbers are produced: account health factors are read at a block-pinned snapshot, per-reserve
close factors follow Aave V3 LiquidationLogic (50% of total debt while the health factor is above 0.95,
otherwise 100%), and each debt/collateral pair is priced with live oracle prices, the collateral
reserve's liquidation bonus and protocol fee — with the eMode bonus and eMode protocol-fee waiver when
the account's category matches the collateral reserve.

Read-only by design: nothing is signed, sent or approved. The figures are estimates at the scan block —
gas, MEV competition and price movement are not deducted, oracle prices can be stale, and isolation
mode, siloed borrowing and debt ceilings are not modeled. A failed or reverted liquidation still costs
gas; nothing here guarantees a position can be liquidated profitably. The equivalent CLI command is
`real liq` (see section 6.5).

### 4.10 Opportunity sniper (read-only detection loop)

The **Sniper** workspace turns the scanner into an always-on detector of net-positive opportunities. It
uses the same network selector and pair checkboxes as Live scan and starts on the network currently
selected in the sidebar (BSC and Polygon are fully supported for detection).

1. Choose the network and pairs, optionally set **Borrow asset**, **Max borrow**, **Min net after gas**
   (in borrowed-token units), **Min edge** (basis points after gas) and **Interval** (2–600 seconds,
   default 15), then press **Start sniper**.
2. Every cycle re-scans the market in the main process. A row is listed only when the estimated result
   stays positive **after gas** and clears your thresholds; each row shows pair, route, borrow size, edge
   in bps and net-after-gas profit, block number and a **Stage in Trade** button. The same edge is
   suppressed for 30 seconds so the feed does not repeat itself.
3. The status strip tracks cycles, scan pairs, opportunities, interval, last scan/cycle, pools, swaps,
   last block, failures and circuit-breaker state. Three consecutive failed scan cycles stop the loop
   automatically; changing the network also stops it and clears the feed.
4. On **Base, Ethereum, Arbitrum One and Sepolia**, **Stage in Trade** switches the Trade workspace to
   that network and prefills the ticket (pair, direction, borrow amount, minimum profit) without running
   a preview or sending anything. Review the ticket, press **Preview**, then confirm the transaction in
   MetaMask yourself. On **BSC and Polygon** the button is disabled and the card explains that those
   networks are scan-only in this build.

The sniper is read-only: it never signs, approves or sends, holds no key, and has no automatic execution
path. Its numbers are single-snapshot estimates — competition, private order flow and state changes
before inclusion are not modelled, public RPC latency limits freshness, and a failed or reverted
transaction still costs gas. Nothing in it guarantees profit. The equivalent CLI command is
`real sniper` (see section 6.10).

---

## 5. Routes 3D — visual analytics

Open **Routes 3D** after running at least one Live scan in the current app session. The scan snapshot is
held in memory (only summary rows go to Historical analytics), so after restarting the app you must run a
new scan before the 3D workspace has data. Three tabs sit at the top; use the mouse or keyboard arrows
(`←` / `→`, `Home`, `End`) when a tab is focused. In every view you can drag to orbit, scroll to zoom,
click a mark or node to select it and read the details panel, and press **Reset view** to reframe the
camera; a hint chip along the bottom edge of the canvas repeats the controls.

| Tab | What it shows | How to read it |
| --- | --- | --- |
| **Route graph** | A 3D stage for the first executable result in the latest scan (or the first complete pair or multi-hop cycle): the flash-loan source, tokens and DEX pools, connected by the scanned relationships | The faceted node at the top is the flash-loan source, gold coins are tokens, and hex-prism pools are sized by reported liquidity only when available (version and fee are stacked under the venue name). When a route plan exists, its path is drawn brighter with animated flow comets and the other edges stay dim. Hover highlights a node and clicking it shows exact scan details in **Route details**; **Reset view** restores the camera |
| **Price gaps** | A 3D bar board of spot-price gaps across venue pairs (X, column labels along the front) and markets (Z, row labels on the left), with a percentage height axis (Y), value pills, a **Details** panel and an **Accessible data table** | Height = spot-price gap. Colour shows the selected route's status only (green = profitable after gas, yellow = profit before gas); other venue pairs are grey and unrated ("Other / not evaluated"). Denser scans shrink cells and labels so they stay readable. Use the table for exact values |
| **Liquidity depth** | V2 constant-product price-impact samples for a selected **Pool**, drawn as two lane ribbons (one per swap direction) | X = input as a share of reserves (0.1% to 10%; close tick labels are thinned automatically), Y = price impact, Z = swap direction. Lane titles carry the direction and the legend repeats the two colours. V3 tick liquidity is unavailable in this snapshot |

- **3D quality** (Settings → Appearance → **3D quality**) controls rendering cost:
  - **Off**: no scene is drawn; the data tables remain available with a clear notice.
  - **Low**: static frames with no intro or flow animation, pixel ratio 1, no anti-aliasing and no environment
    map — intended for weak GPUs or software WebGL.
  - **Balanced** (default) and **High**: a short intro and a time-boxed route-flow burst animate at up to
    24 FPS (selecting a node replays a brief pulse, and hover/selection highlights tween for a moment); High
    raises the pixel-ratio cap (Balanced 1.5, High 2, Low 1). Every scene renders on demand: it redraws after
    interaction, resize, theme/language change or new data, and once the intro/burst finishes it stops
    scheduling frames completely, so an idle Routes 3D tab costs about 0% CPU even with software WebGL. It
    also stops drawing when the page is hidden or the canvas scrolls out of view. A system "reduce motion"
    preference forces static scenes even on Balanced or High.
- When WebGL is unavailable, or 3D is Off, the view says so and the accessible table remains available.
- The visuals are **scan estimates, not executed trades**. No historical prices or realised profits are
  inferred from them.
- If the latest scan has no loaded pools or incomplete pairs, the view says so and directs you back to the
  Live scan table for diagnostics.

---

## 6. Command line: from paper simulation to guarded execution

The CLI shares the same configuration (`src/config.js`), AMM math, scanner and contract artifact as the
desktop app. Show everything it can do:

```powershell
node scripts/cli.js help
```

### 6.1 Compile the contract artifact

```powershell
npm.cmd run compile
# or: node scripts/cli.js compile
```

Produces `artifacts/FlashLoanArbitrage.json` (ABI + bytecode) used by deploy, dry run and the desktop app.
Run it after any contract change.

### 6.2 Paper simulator (no network, no wallet)

```powershell
node scripts/cli.js simulate
node scripts/cli.js simulate --network bsc --rounds 5 --random --seed 7
node scripts/cli.js simulate --network polygon --reset
```

- Uses a built-in **synthetic** market with a price gap; state is saved in `state/paper-<network>.json`.
- Options: `--network base|ethereum|bsc|polygon|arbitrum|sepolia` (default `base`), `--scenario <file>`, `--rounds <n>` (1–10000),
  `--random`, `--shock-bps <n>` (max shock, default 200 = ±2%, up to 9000), `--seed <n>`, `--reset`,
  `--state-dir <dir>`.
- It is a deterministic teaching tool for the AMM math, optimizer and state persistence (with `--random
  --seed` it stays reproducible). It is **not** a historical backtest and says nothing about live
  profitability.

### 6.3 Live read-only scan from the CLI

```powershell
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC
node scripts/cli.js real scan --network bsc --pairs WBNB/USDT,WBNB/USDC
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC --scan-timeout 120000 --json
```

Useful options:

| Option | Meaning |
| --- | --- |
| `--network <name>` | `base` (default), `ethereum`, `bsc`, `polygon`, `arbitrum`, `sepolia` (or `CHAIN` env) |
| `--pairs <a/b,c/d>` | Comma-separated pairs; default = all configured pairs for the network |
| `--rpc <url>` | RPC endpoint override (comma-separated failover allowed) |
| `--asset <symbol>` | Pin the token to flash-borrow; when omitted both borrow directions are evaluated and the best candidate is reported |
| `--max-amount <n>` | Cap the flash-loan size in human units of the borrowed asset |
| `--min-liquidity <usd>` | Override the pool USD depth floor |
| `--scan-timeout <ms>` | Per-pair timeout, 1,000–600,000 ms (or `SCAN_TIMEOUT_MS`) |
| `--contract <addr>` | Deployed contract for `eth_estimateGas` (default: `CONTRACT_ADDRESS`; otherwise a conservative constant is used) |
| `--json` | Machine-readable output |

Example with failover endpoints:

```powershell
$env:RPC_URL_ETHEREUM = "https://rpc-one.example/API_KEY,https://rpc-two.example/API_KEY"
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC
```

A failed pair is reported as failed/incomplete, not as "No edge". Output masks RPC secrets. Like the
desktop scan, this command never signs or sends anything.

### 6.4 Live Swap watch from the CLI

```powershell
node scripts/cli.js real watch --network base --pairs WETH/USDC,USDC/CBBTC
node scripts/cli.js real watch --network ethereum --duration 60 --json
```

`real watch` streams decoded Swap events for the pools of the selected pairs (default: all configured
pairs) over plain HTTP `eth_getLogs` polling — the same transport as `real scan`, so any RPC that works
for scanning works here. Every log is decoded per pool (V2 and V3) into pair, venue, direction, human
amounts, block and transaction, deduplicated by transaction hash + log index, with a short re-read
window across recent blocks for reorgs.

| Option | Meaning |
| --- | --- |
| `--pairs <a/b,c/d>` | Comma-separated pairs whose pools are watched; default = all configured pairs |
| `--interval <ms>` | Poll interval, 250–600,000 ms (default 4000) |
| `--from-block <n>` | Start scanning at this block instead of the current head |
| `--duration <seconds>` | Stop automatically after this many seconds (default: run until Ctrl+C) |
| `--max-failures <n>` | Consecutive RPC failures before the circuit breaker stops the watcher (default 5) |
| `--ws <url>` | Optional WebSocket endpoint for a pending router-call feed: labels known swap selectors in transactions sent to the configured routers; does not decode amounts, see private transactions, or guarantee inclusion |
| `--json` | One JSON object per swap on stdout (status goes to stderr) |

The watch is read-only: it never signs or sends anything. A swap on screen is an observation, not an
opportunity or a profit; events can arrive late or be re-read across short reorgs.

### 6.5 Live liquidation scan from the CLI

```powershell
node scripts/cli.js real liq --network base --min-hf 1.05
node scripts/cli.js real liq --network ethereum --user 0xYourAccountHere --json
```

`real liq` is the read-only Aave V3 liquidation scanner (the same engine as the desktop card in
section 4.9). It discovers candidate accounts from `Supply` / `Borrow` / `Withdraw` / `Repay` /
`LiquidationCall` events over a block window — or takes one explicit account with `--user` — reads
each account's health factor at a block-pinned snapshot, and estimates repay → seize economics per
debt/collateral pair from live oracle prices, the collateral reserve's liquidation bonus and protocol
fee, and Aave's close-factor rules (50% of total debt while the health factor is above 0.95, otherwise
100%). Progress stages go to stderr; the caveats list is always printed.

| Option | Meaning |
| --- | --- |
| `--network <name>` | base (default), ethereum, bsc, polygon, arbitrum, sepolia |
| `--rpc <url>` | RPC override (else `RPC_URL` / `RPC_URL_<CHAIN>` env, else the public default) |
| `--user <addr>` | Scan one account instead of discovering candidates from Pool events |
| `--window-blocks <n>` | Block window for activity discovery (default 3000, 1–1,000,000) |
| `--from-block <n>` / `--to-block <n>` | Explicit window bounds (overrides `--window-blocks`; default end = current head) |
| `--min-hf <n>` | Report accounts below this health factor (default 1.0) |
| `--max-candidates <n>` | Max accounts checked per scan (default 100, 1–1000) |
| `--json` | Machine-readable JSON on stdout, caveats included (progress goes to stderr) |

The scan is read-only: it never signs, sends or approves anything. Estimates exclude gas, competition
and price movement, use oracle prices at the scan block, and do not model isolation mode, siloed
borrowing or debt ceilings. A failed or reverted liquidation still costs gas; nothing here guarantees a
liquidation is possible or profitable.

### 6.6 Contract dry run (`real run` without `--execute`)

```powershell
node scripts/cli.js real run --network ethereum --pair WETH/USDC --amount 0.01
```

- Default mode is a **dry run**: it reads chain state, optimizes/quotes the route and, if
  `CONTRACT_ADDRESS` (or `--contract`) has code, simulates the contract call with `eth_call`. It does not
  need `PRIVATE_KEY` and sends nothing.
- Options: `--pair <BASE/QUOTE>` (default: first configured pair), `--route <A,B,C,A>` (trade one fixed
  multi-hop cycle instead of a pair; separators: comma, `/`, or a quoted `>`), `--asset <symbol>` (pin the borrowed
  token), `--first <dex>` / `--second <dex>` (both required together to force a venue order; default
  auto-selects the best route), `--amount <n>` (fixed borrow size in the borrowed asset; without
  `--asset`, a fixed amount uses the pair's base token), `--max-amount <n>`, `--min-profit <n>`,
  `--min-liquidity <usd>`, `--deadline <seconds>` (10–3600, default 180), `--contract <addr>`, `--json`,
  `--execute`.
- Without a contract address, you get the local AMM estimate only. With a contract address, the simulated
  profit and revert reason come from the real contract call.
- In a dry run, the min-profit floor passed to the simulation is `0`, so the simulation shows what the
  contract would actually realise. With `--execute`, an omitted `--min-profit` defaults to the estimated
  gas cost converted into the borrowed asset (and becomes mandatory if gas cannot be converted).

### 6.7 Deploy the executor from the CLI

```powershell
node scripts/cli.js deploy --network ethereum            # dry run, sends nothing
node scripts/cli.js deploy --network ethereum --execute  # real deployment
```

- Dry run checks the Aave `PoolAddressesProvider.getPool()` against the configured pool, checks that
  every enabled router has bytecode, shows the constructor arguments and the initial router whitelist
  (all enabled venues, including V3 routers), and skips the deployer/gas estimate when `PRIVATE_KEY` is
  absent. It also accepts `--rpc <url>`.
- `--execute` requires `CONFIRM_REAL=yes` and `PRIVATE_KEY` in `.env` (loaded by `scripts/cli.js` from the
  project root), plus enough native coin for gas. The constructor receives the PoolAddressesProvider and
  the initial router whitelist; the deploying wallet becomes the owner. After deployment, put the address
  in `.env` as `CONTRACT_ADDRESS` for dry runs and `real run`.
- Run deployments through `node scripts/cli.js deploy ...` rather than `node scripts/deploy.js` or
  `npm run deploy`: the latter entry points do not load `.env` automatically.
- Use a dedicated low-balance owner wallet. The owner is the only address allowed to call the execution
  and sweep functions.

### 6.8 Guarded real broadcasting (advanced)

```powershell
node scripts/cli.js real run --network ethereum --pair WETH/USDC --execute
```

`real run --execute` is a **separately guarded** path. It requires ALL of the following:

1. `CONFIRM_REAL=yes` in `.env` (nothing is signed or sent otherwise).
2. `PRIVATE_KEY` for the contract **owner** wallet. The derived signer address must equal the contract's
   on-chain `owner()` — the execution functions are owner-only — and the wallet needs enough native coin
   for gas. The CLI checks the balance against a gas budget before sending.
3. `CONTRACT_ADDRESS` (or `--contract`) pointing to a deployed contract with code on the selected chain.
4. A successful `eth_call` preflight using the real contract call, using a positive min-profit floor. The
   local estimate must show profit after the flash-loan premium; when gas was priced in the borrowed asset
   (wrapped native 1:1 or a live DEX quote), both the local estimate and the simulated profit must cover
   estimated gas. Gas units are estimated with `eth_estimateGas`.
5. A valid positive `--min-profit`. When omitted with `--execute`, the default is the estimated gas cost
   converted into the borrowed asset (or `1` raw unit if gas cost is zero). If gas cannot be converted
   into the borrowed asset, `--min-profit` is mandatory and is used as the on-chain floor.

**Where the transaction is submitted.** On Ethereum mainnet, `--execute` submits privately through
**Flashbots Protect** by default (or through `PRIVATE_RPC_URL_ETHEREUM` / `PRIVATE_RPC_URL_1` if set in
`.env`). If private submission fails, the CLI reports the failure and does **not** silently fall back to
the public mempool. On the other chains, the transaction is broadcast through the configured RPC.

> Note: the dry-run footer text mentions `--public`, but the current `scripts/cli.js real run` parser does
> not expose `--public` / `--private`; treat Ethereum mainnet submission as private by default and
> configure `PRIVATE_RPC_URL_ETHEREUM` if you need a different private endpoint.

Even when every guard passes, the transaction can revert on-chain if the price moved, and you lose gas.
The contract enforces `profit >= minProfit` atomically, so a failed attempt cannot steal principal, but it
cannot protect you from normal market competition. **This project does not recommend mainnet execution
based on a scan result.** See the safety notes in Section 7 before considering it.

### 6.9 Headless observer (experimental, telemetry only)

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

- Subscribes to blocks and configured V2 `Sync` / V3 `Swap` events over WebSocket and appends them to
  `state/bot/events.jsonl` (or `BOT_STATE_DIR`).
- Has a filesystem kill switch (`KILL` file in the observer state folder) and a consecutive-failure
  circuit breaker; `bot status` / `bot report` read the local log and report paper-mode counters.
- It records **telemetry only**: it does not rebuild pool state, calculate P&L, identify opportunities, or
  submit transactions. It is not a production bot.

### 6.10 Opportunity sniper from the CLI (`real sniper`)

```powershell
node scripts/cli.js real sniper --network base --once
node scripts/cli.js real sniper --network bsc --pairs WBNB/USDT --interval 20000 --min-net-bps 10 --seconds 300
node scripts/cli.js real sniper --network base --cycles 5 --min-net 0.01 --json
```

`real sniper` is the CLI form of the desktop Sniper loop (section 4.10). It runs the live scanner
repeatedly on the selected pairs and reports only rows whose estimated net result is positive **after
gas** and clears the thresholds. It never signs, approves or sends anything, holds no private key, and
deliberately has **no `--execute` flag**: to act on a pair opportunity, stage it from the desktop Sniper
tab and confirm in MetaMask, or run `real run --execute` yourself with every guard in section 6.8.

| Option | Meaning |
| --- | --- |
| `--network <name>` | base (default), ethereum, bsc, polygon, arbitrum, sepolia |
| `--pairs <a/b,c/d>` | Comma-separated pairs to watch (default: all configured pairs) |
| `--interval <ms>` | Delay between scan cycles, 2,000–600,000 ms (default 15000) |
| `--min-net-bps <n>` | Only report edges of at least this many basis points after gas (default 0) |
| `--min-net <amount>` | Only report net-after-gas profit of at least this many borrowed-token units |
| `--dedupe <ms>` | Suppress the same edge for this long after reporting it (default 30000) |
| `--max-failures <n>` | Consecutive failed scan cycles before the circuit breaker stops the loop (default 3) |
| `--scan-timeout <ms>` | Per-pair scan timeout in milliseconds (default 120000) |
| `--seconds <n>` / `--cycles <n>` / `--once` | Stop limits — mutually exclusive; with none the loop runs until Ctrl+C |
| `--contract <addr>` | Deployed contract for `eth_estimateGas` (default: `CONTRACT_ADDRESS`) |
| `--json` | One JSON object per opportunity, then one `sniper-summary` line on stdout (status goes to stderr) |

A pair opportunity includes a ready-to-stage suggestion (pair, direction, borrow amount and minimum
profit). The command exits with status 1 when the circuit breaker trips or no scan cycle succeeded. As
with every scanner estimate, the output is one snapshot per cycle, excludes competition and
pre-inclusion state changes, and is not a guarantee of profit; a failed or reverted transaction still
costs gas.

---

## 7. Professional level: think, extend, verify

### 7.1 How the scanner reaches a number

1. Pin a block and load reserves/liquidity for every configured pool of the selected pairs (Multicall3
   with individual-call fallback; each pair has an independent timeout and can fail independently).
2. Filter pools below the USD liquidity floor. Read the Aave V3 flash premium and liquidity; read the
   Balancer V2 Vault fee and asset balance, and offer Balancer only when the fee is readable and the Vault
   holds the asset. Read the gas price.
3. For each pair, each **borrow direction** and each available lender, optimize the flash-loan size over
   the exact-integer AMM maths (V2 constant product with fee; V3 quotes via QuoterV2, capped at 8
   concurrent requests). Pick the candidate with the highest expected profit converted to quote-token
   units (ties keep Aave first).
4. Compute gross profit after DEX fees, subtract the flash premium, then subtract estimated gas when it
   can be priced in the borrowed asset (wrapped native 1:1, otherwise a live DEX quote on the pair). If
   gas cannot be converted, profit is reported before gas only. Gas units come from `eth_estimateGas`
   against `CONTRACT_ADDRESS` when available, otherwise a conservative constant is used.
5. Report the route, status, liquidity, pool gap, profit before gas, net after gas and per-pair failures.

What the scanner **does not** do: cross-chain arbitrage, locally rebuilt V3
tick state, historical backtesting, private mempool bundles, or multi-builder bidding. The simulator is
synthetic, the observer only logs events, and the Swap watch only reports observed events — it does not
rebuild pool state, estimate profit, or signal execution. The liquidation scan only reads Aave state
and estimates economics; it never sends transactions and does not model gas, competition, isolation
mode, siloed borrowing, or debt ceilings. The opportunity sniper (`real sniper` and the desktop Sniper
tab) repeats the read-only scan loop and filters to edges positive after estimated gas; it does not
sign, send, front-run or privately submit anything, and its estimates are not guarantees.

### 7.2 Why “No edge” is the normal result

On liquid mainnet pairs, hundreds of bots watch the same pools. Fees (two DEX swaps plus the flash
premium for a pair — three DEX swaps for a cycle) usually exceed the spot gap. A good professional
workflow is therefore:

- Treat `No edge` as a healthy scan, not a failure.
- Treat **Profit before gas** on rows where gas was not priced as a gross metric; do not confuse it with
  net profit. Check the Dry run breakdown for the exact gas conversion or its failure reason.
- Watch the block number and RPC latency; a slow RPC gives you a stale snapshot that others have already
  arbitraged.
- Use private/reliable RPC endpoints with failover and realistic per-pair timeouts; the public defaults
  are fine for learning but rate-limit quickly.
- Dry-run with a real contract configured, and still assume the state will move before inclusion.

### 7.3 Safety and security architecture

| Layer | Protection |
| --- | --- |
| Electron renderer | No direct network (`connect-src 'none'`), no private keys, narrow preload API |
| Wallet bridge | Loopback `127.0.0.1` only, random port, per-session random token and expected `chain` in the URL fragment; asks MetaMask to switch to (or add) Base, Ethereum, Arbitrum One or Sepolia; every request approved in MetaMask |
| Desktop trading | Trade backend allows deploy/execute only on Base, Ethereum, Arbitrum One and Sepolia and rejects BSC/Polygon; live sends require matching chain, verified owner/Pool/provider/router whitelist, successful `eth_call`, `minProfit > 0` and positive estimated net profit after gas; one MetaMask confirmation per transaction, no autonomous loop; no private key ever enters Electron, the renderer or local storage |
| Opportunity sniper | Read-only detection loop in the main process and `real sniper` in the CLI; keeps only rows positive after estimated gas, deduplicates edges for 30 s, trips a circuit breaker after 3 failed cycles; staging only switches Trade network and prefills the ticket (trade-enabled networks only); no `--execute` flag, no key handling, no automatic broadcast |
| CLI broadcasting | Dry run by default; `--execute` requires `CONFIRM_REAL=yes`, `PRIVATE_KEY`, `CONTRACT_ADDRESS`, a signer that matches the on-chain owner, a funded gas budget, profitable preflight and gas estimation |
| Broadcast privacy | Ethereum mainnet `--execute` submits via Flashbots Protect (or `PRIVATE_RPC_URL_<CHAIN>`); a private-submission failure is reported with no silent public fallback; other chains use the configured RPC |
| Contract access | `onlyOwner` on execution/sweep/router admin; `nonReentrant`; router allowlist requiring bytecode |
| Flash-loan callbacks | Verify `msg.sender` is the Aave Pool / Balancer Vault, initiator is the contract (Aave), in-flight flag, single callback per call, and a hash of `(asset, amount, params)` |
| Swap safety | Deadline on all swap paths; per-leg minimum output (`amountOutMin`) on the advanced Aave/Balancer path; legacy path bounded by the final atomic `profit >= minProfit` check; Balancer fee recomputed and matched |
| Profit safety | `profit >= minProfit` enforced atomically after repaying loan + premium; excess is forwarded to owner; pre-existing balances only recoverable by owner |
| Deployment checks | Desktop verifies code, `owner()`, `POOL()`, `ADDRESSES_PROVIDER()` and `isRouterAllowed(router)` for every enabled router on-chain before saving a deployment; CLI deploy checks Aave `getPool()` and router bytecode before sending |
| Reporting | Realised P&L only from confirmed `ArbExecuted` events; gas from receipts; pending/reverted/failed tracked separately |

Limits you must remember: the contract has **not been independently audited**, the project is not a
production bot, and no profitability is promised. Keep `PRIVATE_KEY` only in a local `.env` for CLI use;
never paste it into chats, issues, screenshots or logs. Use a fresh low-balance wallet for any
experiments.

### 7.4 Extend the scanner (for contributors)

`src/config.js` is the single source of truth for networks, tokens, pairs, venues, fee tiers, faucets and
explorers. The desktop app derives its networks, pairs, tokens and per-tier DEX lists from it
automatically.

**Adding a V2 venue — compatibility rules:**

- Router exposes the standard `swapExactTokensForTokens(uint256,uint256,address[],address,uint256)`.
- `router.factory()` and `router.WETH()` exist and match the configured factory / wrapped native token.
- `factory.getPair(tokenA, tokenB)` yields the pool; verify reserves exist.
- The venue fee is uniform and verifiable through `getAmountsOut()`; store it as `feeBps`.

**Adding a V3 venue — compatibility rules:**

- Router is SwapRouter02 with the 7-field
  `exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))` (no deadline field — routers
  such as SushiSwap V3 that expose the 8-field variant with a deadline cannot be used by the contract's
  call).
- The factory matches config and `factory.feeAmountTickSpacing(fee) > 0` for every fee tier used.
- A QuoterV2 at the configured address answers
  `quoteExactInputSingle((address,address,uint256,uint24,uint160))`.
- Fee tiers must come from the verified set `[100, 500, 2500, 3000, 10000]` and exist on the venue.

**Checklist after editing config:**

1. Add tokens (address, decimals), pairs, venues/fee tiers and `minPoolLiquidityUsd` as needed. Venues
   that fail compatibility should remain listed with `enabled: false` and a `disabledReason` rather than
   being silently deleted (auditability).
2. If you add a new router, **redeploy** the executor or, with the owner wallet, call
   `setRouterAllowed(router, true)` on the existing contract — swaps through non-whitelisted routers
   revert.
3. Run `npm.cmd run compile`, `npm.cmd test`, `npm.cmd run smoke`, `npm.cmd run renderer:typecheck`.
4. Run fork verification against real RPCs: set `FORK_RPC_URL_1` (Ethereum), `FORK_RPC_URL_56` (BSC),
   `FORK_RPC_URL_137` (Polygon), `FORK_RPC_URL_42161` (Arbitrum), `FORK_RPC_URL_11155111` (Sepolia) — or
   `FORK_RPC_URL_<NETWORKID>` — and run `npm.cmd run test:fork`. Without those variables the fork tests
   skip cleanly. Each network test forks the latest block through Hardhat, checks every configured
   address and Aave reserve flag, verifies tick spacing and active V3 pools, performs real swaps on every
   enabled V2 venue and compares the output with `src/amm.js` within 1 wei, verifies V3 quotes against
   QuoterV2, and checks disabled venues' metadata (including Camelot's missing standard selector).
5. Re-run the live scan on the affected network and compare the output; only then rebuild/package the
   desktop app (`npm.cmd run package`).

### 7.5 Testing and quality commands

| Command | What it checks |
| --- | --- |
| `npm.cmd run compile` | Compiles the Solidity artifact |
| `npm.cmd test` | Unit, app/backend, wallet bridge, local EVM contract, simulator and UI adapter tests |
| `npm.cmd run test:unit` | Faster unit/backend subset (AMM, simulator, config, app, testnet, wallet bridge, bot) |
| `npm.cmd run test:evm` | Contract tests on the local EVM |
| `npm.cmd run test:ui` | Presentation/workspace data tests (`ui-workspaces` and `routes-data`) |
| `npm.cmd run smoke` | Headless Electron UI flows with deterministic mock fixtures (no public RPC needed); also asserts visual/contrast checks |
| `npm.cmd run renderer:typecheck` | TypeScript checks for renderer visual/shared modules |
| `npm.cmd run test:fork` | Mainnet-fork verification (skips without fork RPC env vars; slow) |
| `npm.cmd run benchmark:scan` | Scanner benchmark |
| `npm.cmd run benchmark:ui` | Opt-in mocked UI benchmark (timings, memory, frame submissions) |
| `npm.cmd run package` | Builds renderer + Windows package under `dist/` |

Screenshot capture during smoke runs (visual QA):

```powershell
$env:FLASHLOAN_ARB_SHOTS_DIR = "C:\temp\shots"
$env:FLASHLOAN_ARB_SHOT_NAMES = "scan-top.png,settings-dialog-light-fa.png"
$env:FLASHLOAN_ARB_SCREENSHOT_SIZE = "1366x768"
npm.cmd run smoke
```

> Smoke mode is a source-tree developer harness. Do not run the packaged `.exe` with
> `FLASHLOAN_ARB_SMOKE_MOCK=1` — the development mock module is intentionally not included in the
> package.

### 7.6 Operating checklist before any real action

- [ ] You are on the intended network (chain ID visible in the sidebar/Settings).
- [ ] RPC tested in Settings (or `--rpc`), responsive, chain ID correct; private/failover endpoints for
      real work.
- [ ] You ran a fresh scan and understand it is block-pinned and stale within seconds.
- [ ] For dry run, `CONTRACT_ADDRESS` is the right deployed/verified contract on that chain.
- [ ] Min profit is realistic and > 0; you accept that a revert costs gas.
- [ ] The owner wallet is dedicated and holds only the native coin you are willing to spend on gas.
- [ ] `PRIVATE_KEY` and `CONFIRM_REAL` are in a local `.env` that is never committed or shared.
- [ ] In the desktop Trade workspace: the **Trade network** selector matches the chain MetaMask is on, the
      bridge tab is open, the contract is deployed and verified on that chain, and the preview shows a
      positive net after gas (required on live networks).
- [ ] On Sepolia: enough test ETH and WETH wrapped from test ETH; the contract is verified as yours.
- [ ] On live networks (Base, Ethereum, Arbitrum One): real ETH for gas, real tokens for the route, a
      dedicated low-balance wallet, a realistic Min profit and a confirmed positive net-after-gas preview.
      You accept that a failed or reverted transaction loses real gas and that nothing guarantees profit.
- [ ] You have read the limitations: unaudited contract, route-scope limits, no guarantee, not a production
      bot.

### 7.7 Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `npm.ps1 cannot be loaded` in PowerShell | Use `npm.cmd` instead of `npm` |
| Old UI after updating source | Run `npm.cmd run app` (rebuilds renderer) or `npm.cmd run renderer:build`; for the packaged app run `npm.cmd run package` |
| Connect MetaMask does nothing | Install MetaMask in the default browser, allow the bridge tab, keep it open; reopen it with **Bridge tab** / **Open bridge tab** |
| Wallet connected but no balances | Press **Refresh**; make sure MetaMask is on the chain shown in the Trade network selector (Base `8453`, Ethereum `1`, Arbitrum One `42161` or Sepolia `11155111`) |
| Wallet box says `Chain <n> · switch to <network>` | MetaMask is on another chain. Click the switch button (or **Connect MetaMask** again) and approve the chain switch in MetaMask; deploy and execute stay disabled until the chain matches |
| “Your wallet has no … for gas.” | On Sepolia use a faucet link in the notice/banner; on Base, Ethereum or Arbitrum One send real native ETH to the account — every transaction, including reverted ones, costs real gas |
| Deploy contract fails | On live networks the wallet needs real native ETH; on Sepolia, Sepolia ETH. The configured Pool/routers must also pass on-chain checks; check the toast reason |
| Execute via MetaMask is disabled | Connect MetaMask on the selected trade chain, deploy the contract (owner, Pool/provider and router whitelist must match), enter a Min profit > 0, and run **Preview route (eth_call)** with the current inputs. The preview must show a successful contract simulation with positive simulated and expected profit and non-negative net after gas — and **strictly positive net after gas on Base, Ethereum and Arbitrum One**. Re-preview after any input change |
| Trade network selector does not list BSC or Polygon | Intentional: those networks are scan-only. In-app deploy and execute are limited to Base, Ethereum, Arbitrum One and Sepolia; the backend rejects the others |
| Preview banner says **On-chain simulation reverted** | Your Min profit is above what the route yields right now, or the pools moved. Lower the floor or wait for another block; nothing was sent |
| Transaction reverted | Price moved or min profit was too high; only gas was spent. Refresh the preview and use a realistic floor |
| Scan shows `No edge` | Normal: fees absorb the gap. Try other pairs/networks or treat it as a healthy result |
| Scan shows `Scan incomplete` or `· partial scan` | One or more pairs or pool reads failed (timeout/RPC); raise the pair timeout, test another RPC, or scan fewer pairs. The failure reason is in the row |
| RPC rate limits / chain ID errors | Desktop Live scan: Settings → Network RPC settings, add private/failover URLs, **Test RPC**, **Save RPC**. CLI: `--rpc` or `RPC_URL_<NETWORK>` in `.env` |
| “CONTRACT_ADDRESS is not set” during dry run | Expected without a contract: local AMM estimate only. Set `CONTRACT_ADDRESS` in `.env` for `eth_call` simulation |
| `real run --execute` refuses to send | Check each guard: `CONFIRM_REAL=yes`, `PRIVATE_KEY` present and matching the contract owner, funded gas balance, `CONTRACT_ADDRESS` with code, successful simulation and a positive `--min-profit` (required if gas cannot be converted into the borrowed asset) |
| Dry-run footer mentions `--public` but CLI rejects it | Current `scripts/cli.js real run` does not expose `--public` / `--private`; Ethereum mainnet submission is private (Flashbots Protect or `PRIVATE_RPC_URL_ETHEREUM`) |
| 3D view is blank / says unavailable | Settings → 3D quality not `Off`; WebGL available; run a fresh Live scan in this session. The accessible data table always remains |
| Settings RPC won't clear | There is no clear button: enter a new URL to replace it, or close the app and edit/delete `rpc-settings.json` in the state folder |
| Some messages remain English in Persian mode | Known limitation: common labels are translated, some dynamic messages are not yet |

### 7.8 Glossary

| Term | Meaning |
| --- | --- |
| **Flash loan** | Uncollateralized loan that must be repaid in the same transaction |
| **Premium** | Lender fee; Aave V3 here is 5 bps (0.05%); Balancer V2 fee is read at runtime |
| **Flash provider** | The lender selected for a route: Aave V3, or Balancer V2 when configured and its fee/liquidity are readable |
| **AMM** | Automated market maker (Uniswap/SushiSwap-style pools) |
| **V2 / V3** | Constant-product pools with one fee vs concentrated-liquidity pools quoted via QuoterV2 with fee tiers |
| **Fee tier** | V3 pool fee level in hundredths of a basis point (100 = 0.01%, 500 = 0.05%, 2500 = 0.25%, 3000 = 0.30%, 10000 = 1%) |
| **Price impact** | Price movement caused by your own trade size relative to pool reserves |
| **Route** | One borrowed asset: two swaps across two pools for a pair, or a multi-hop cycle (3–4 hops, up to 8 legs in the contract) that starts and ends on the borrowed asset |
| **Borrow direction** | Whether the borrowed token is the pair's base or quote token |
| **Pool gap** | Difference between reported spot prices across venues; not net profit |
| **Profit before gas** | Expected gain in borrowed token after swaps and premium, before gas |
| **Net after gas** | Profit after gas, shown when gas is priced in the borrowed asset (wrapped native 1:1 or a live DEX quote); otherwise shown as `—` |
| **Partial scan** | A row with a plan where some pool reads failed; the row shows `<status> · partial scan` |
| **Dry run** | Read-only simulation (optionally `eth_call` against a deployed contract); nothing is signed |
| **Min profit** | On-chain floor: the transaction reverts unless post-repayment profit ≥ this value |
| **`ArbExecuted`** | Event emitted on a successful arbitrage with asset, amount, premium and profit |
| **Owner** | Deployer wallet allowed to execute, sweep and manage routers |
| **Base** | Coinbase L2 and the default network (chain ID 8453); live mainnet with real funds |
| **Trade network** | The chain selected in the Trade workspace (Base, Ethereum, Arbitrum One or Sepolia). Each has its own deployment, balances, history and state file |
| **Live network** | In-app trading allowed only on Base, Ethereum and Arbitrum One; BSC and Polygon stay read-only in Live scan and are rejected by the desktop backend for deploy/execute |
| **Sepolia** | Ethereum testnet (chain ID 11155111); test ETH/tokens have no real value |
| **Wallet bridge** | Local `127.0.0.1` page that forwards requests to MetaMask; keys stay in MetaMask |
| **RPC** | Node endpoint used to read chain state (and send transactions in CLI) |
| **`eth_call`** | Simulates a contract call locally/remotely without creating a transaction |
| **Swap watch** | Live read-only feed of decoded DEX Swap events (`real watch` / desktop card) over `eth_getLogs` polling |
| **Liquidation scan** | Read-only Aave V3 scan (`real liq` / desktop card) that finds accounts below a health factor and estimates repay → seize economics from oracle prices |
| **Flashbots Protect** | Default private submission endpoint for Ethereum mainnet `real run --execute` |
| **`CONFIRM_REAL`** | Must equal `yes` to allow any CLI broadcast (`--execute`) |
| **`CONTRACT_ADDRESS`** | Deployed executor address used for simulation and `real run` |
| **bps** | Basis point = 0.01% |

---

## 8. Quick reference

### 8.1 Commands

```powershell
# Install, compile, run UI, run tests
npm.cmd install
npm.cmd run compile
npm.cmd run app
npm.cmd test
npm.cmd run smoke
npm.cmd run renderer:typecheck
npm.cmd run package

# CLI
node scripts/cli.js help
node scripts/cli.js simulate --network bsc --rounds 5 --random --seed 7
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC
node scripts/cli.js real scan --network ethereum --pairs WETH/USDC --json --scan-timeout 120000
node scripts/cli.js real watch --network base --pairs WETH/USDC --duration 60
node scripts/cli.js real sniper --network base --once
node scripts/cli.js real sniper --network bsc --pairs WBNB/USDT --interval 20000 --min-net-bps 10 --seconds 300
node scripts/cli.js real liq --network base --min-hf 1.05
node scripts/cli.js real liq --network ethereum --user 0xYourAccountHere --json
node scripts/cli.js real run --network ethereum --pair WETH/USDC --amount 0.01
node scripts/cli.js deploy --network ethereum
node scripts/cli.js deploy --network ethereum --execute              # needs CONFIRM_REAL=yes + PRIVATE_KEY
node scripts/cli.js real run --network ethereum --pair WETH/USDC --execute  # all guards required
node scripts/cli.js real run --network ethereum --route WETH,USDC,CBBTC,WETH  # fixed multi-hop cycle
node scripts/cli.js bot observe                                     # needs BOT_WS_URL
node scripts/cli.js bot status
```

### 8.2 Units and defaults

- Default network: **Base** (chain ID 8453) for the desktop Trade workspace, the Live scan selector, the
  CLI and `CHAIN` when unset. Live in-app trading is enabled on Base, Ethereum and Arbitrum One; Sepolia
  is the testnet; BSC and Polygon are scan-only.
- Flash loans: **Aave V3 premium 5 bps (0.05%)**; **Balancer V2** offered when its live fee and Vault
  liquidity are available, including the canonical Balancer V2 Vault on Base (0% fee at verification).
  Route scope: **one borrowed asset, two swaps per pair, plus multi-hop cycles of 3–4 hops** over the pairs
  scanned.
- Default per-pair scan timeout: **120 seconds** (1–600 s in the UI; 1,000–600,000 ms in CLI/env).
- Swap watch poll interval: **4 seconds** default (250–600,000 ms via `--interval`); the watcher stops
  after **5** consecutive RPC failures (`--max-failures`) and holds at most the last 200 feed rows in
  the desktop UI.
- Liquidation scan: discovery window **3,000 blocks** (`--window-blocks`), **100** max candidates per
  scan (`--max-candidates`), health-factor threshold **1.0** (`--min-hf`); estimates exclude gas and
  competition and are computed from oracle prices at the scan block.
- Opportunity sniper: cycle interval **15 seconds** default (2–600 s in the UI, 2,000–600,000 ms in CLI),
  edge dedupe window **30 seconds**, circuit breaker after **3** consecutive failed scan cycles; only
  rows positive after estimated gas are reported, and staging is limited to Base, Ethereum, Arbitrum One
  and Sepolia. `real sniper` accepts no `--execute` flag.
- Mainnet pool liquidity floor: **$10,000** (override in the scan form or `--min-liquidity`); Sepolia floor
  is disabled (`0`) because testnet liquidity is thin.
- V3 quote concurrency cap: **8**; allowed V3 fee tiers: **0.01% / 0.05% / 0.25% / 0.30% / 1%**
  depending on venue.
- Default swap deadline for `real run`: **180 seconds** (allowed range 10–3600 s).
- Gas netting: 1:1 for wrapped native, otherwise a live DEX quote when the pair contains wrapped native;
  if neither works, profit is reported before gas. On live networks (Base, Ethereum, Arbitrum One) the
  Trade workspace requires a positive net-after-gas estimate before execution; Sepolia keeps the legacy
  non-negative rule.
- Desktop trade safety: one MetaMask confirmation per transaction; `minProfit > 0` enforced on-chain;
  contract must be owner-verified with matching Aave Pool/provider and whitelisted routers.
- `real run --execute` min-profit default: estimated gas cost converted into the borrowed asset (required
  explicitly if gas cannot be converted). Ethereum mainnet broadcast defaults to **private via Flashbots
  Protect** (`PRIVATE_RPC_URL_ETHEREUM` overrides).
- Local wallet bridge: `127.0.0.1`, random port, per-session token; keep the tab open.

### 8.3 Where your data lives

- Desktop state folder: `state/` in the project folder when running from source; Electron's user-data
  directory (for example `%APPDATA%\…\state`) in the packaged Windows app — use **Open state folder** to
  find it.
- Desktop RPC settings: `rpc-settings.json` in that state folder (masked in the UI; used by desktop Live
  scan and Swap watch for the selected network; the CLI ignores it).
- Desktop preferences and recent scan summaries: Electron's local storage profile (theme, language, 3D
  quality, last workspace, scan network and trade network, last 20 scan summary rows).
- Desktop trade state: one file per network in the state folder — `live-base.json`,
  `live-ethereum.json`, `live-arbitrum.json` and `testnet-sepolia.json` — holding that network's deployed
  contract address, transaction history and P&L aggregates. State is never shared between networks.
- Desktop wallet bridge: no key material is stored; the bridge URL carries only the one-time token and
  the expected chain ID.
- Simulator state: `state/paper-<network>.json`.
- Observer telemetry: `state/bot/events.jsonl` (or `BOT_STATE_DIR`).
- `.env` (never commit): CLI/desktop RPC overrides, `CONTRACT_ADDRESS`, optional private submission RPC
  (`PRIVATE_RPC_URL_<CHAIN>`), and — only for explicit CLI broadcasting — `PRIVATE_KEY` and
  `CONFIRM_REAL=yes`.

### 8.4 Where to go next

- Re-read Section 7.1 and check the scanner pipeline against a real scan you run.
- Run a fork test for the networks you care about and read `test/fork/fork.test.js` to see what is
  verified.
- Study `contracts/FlashLoanArbitrage.sol` and `test/contract.test.js` before even thinking about mainnet
  execution.
- If you want to extend coverage, follow Section 7.4 strictly: verify live, keep failing venues disabled
  for auditability, and update the router whitelist on-chain.

> **Final reminder:** this tool is for research and education. It can teach you how flash loans, AMM
> pricing, gas netting and guarded execution work, but it cannot promise profit. Trade only with money
> you can afford to lose, and never share your private key.
